// 会话索引（2026-12-06，会话切换慢根因修复第一阶段）：服务端按会话文件维护一份行级索引，
// 让历史读取的耗时只与「返回多少」相关，而不是与文件多大相关。
//
// 背景：读路径 11-06 起全部磁盘直读（纯看免拉起引擎），但 jsonl 没有索引，于是
// 「游标之后有什么」要从第 0 字节解析到游标、「哪些行是模型切换」要解析整个文件——
// UA7 实测 144MB 会话切回增量 8s、模型归因回读 11.7s、分支树 9.5s，全在主线程串行，
// 期间其他请求与 SSE 心跳排队（用户感受：空闲切换也慢、流量却不大）。
//
// 设计：
// - 每条完整行记 id/parentId/type/字节偏移与长度，message 条目顺手记 role、时间戳、
//   文本预览（树节点口径 TREE_PREVIEW_CHARS）与压缩扫描要用的思考/上下文 token 数——
//   这些都是建索引时解析那一行本来就能拿到的事实，之后尾窗、翻页、增量、模型切换、
//   分支树、压缩记录全部按偏移直接读或纯索引计算，不再扫文件。
// - 只索引「确认以 \n 结尾」的完整行；文件末尾写入中的残行等换行到了再入索引，与
//   reverseScan/readAllEntries 丢弃残行同一约定。行偏移按原始字节扫 0x0A 得到，不经
//   解码后的字符串反推，损坏字节不会让偏移漂移。
// - 身份校验：文件变小、首行变了（moveSessionFile/rebind 换了文件）→ 重建；文件变大 →
//   从上次位置增量补索引。原地改写（引擎不做，防御）：按偏移读回的行解析出的 id 与索引
//   不符 → 重建一次再读。
// - 注册表 LRU：会话数与估算字节双上限，淘汰后下次访问重建（150MB 约 1–2 秒）。
// - 构建分块让出事件循环（每 1MB setImmediate 一次），不阻塞其他请求。
//
// 语义对齐：尾窗/翻页/增量的条数上限（按对话条目计，见 session-line.ts countsTowardWindow：
// 失败回复的重试与 custom 簿记不占名额）、字节上限、hasMore/oldestId/leafId/cursor 口径与
// reverseScan/readEntriesAfter 逐条一致（server/test/session-index.test.ts 以参考实现对拍）；
// 字节截停时的 hasMore 按索引精确判定（旧实现跨块只能多报，多报只多一次空窗请求）。
import { open, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type { EngineEntry } from "./engine-adapter";
import {
  CHUNK_BYTES,
  CursorInvalidError,
  PAGE_LIMIT,
  WINDOW_BYTE_CAP,
  countsTowardWindow,
  contextTokensOf,
  entryPreviewOf,
  entryRoleOf,
  parseEntryLine,
  reasoningTokensOf,
} from "./session-line";
import type { CompactionScan, CompactionSummaryRow } from "./session-line";
import { logWholeSessionRead } from "../obs/session-io";

/** 索引里的一行：条目身份与字节区间，外加树投影/压缩扫描要用的派生字段 */
export interface IndexedEntry {
  id: string;
  parentId: string | null;
  type: string;
  /** 行首字节偏移 */
  offset: number;
  /** 行字节数（不含 \n） */
  length: number;
  /** message 条目的角色；非 message 为 null */
  role: string | null;
  /** 占窗口名额的对话条目（countsTowardWindow）：失败回复的重试与 custom 等非 message 条目为 false */
  counts: boolean;
  timestamp: string;
  /** message 文本预览（≤ TREE_PREVIEW_CHARS）；非 message 为 "" */
  preview: string;
  /** 本条思考 token（压缩记录扫描口径） */
  reasoningTokens: number;
  /** assistant 回复的请求上下文 token（压缩后水位口径） */
  contextTokens: number;
  /** compaction 条目落库的压缩前水位；其余为 0 */
  tokensBefore: number;
}

export interface SessionIndex {
  path: string;
  /** 文件首行原文（会话头），身份校验用 */
  headerLine: string;
  /** 已索引到的字节偏移：最后一个完整行（含 \n）之后；其后的残行待补 */
  size: number;
  entries: IndexedEntry[];
  byId: Map<string, number>;
  /** model_change 条目下标（文件序） */
  modelChanges: number[];
  /** 估算占用字节（注册表上限判定用，建表/增量时累加） */
  estimatedBytes: number;
  builtAt: number;
  lastAccess: number;
}

/** 尾窗形态（与 session-file.ts TailWindowPage 同形） */
export interface IndexedWindow {
  entries: EngineEntry[];
  oldestId: string | null;
  leafId: string | null;
  hasMore: boolean;
}

/** 索引与文件不符（原地改写）：调用方重建一次再读 */
export class IndexStaleError extends Error {
  constructor(path: string) {
    super(`session index stale: ${path}`);
  }
}

/** 按偏移读回时的单次读取跨度 */
const READ_SPAN = 1024 * 1024;
/** 注册表上限：同时在内存里的会话数 */
const MAX_SESSIONS = 64;
/** 注册表上限：估算总字节 */
const MAX_BYTES = 64 * 1024 * 1024;
/** 构建时每处理这么多字节让出一次事件循环 */
const YIELD_BYTES = 1024 * 1024;
/** 每条索引行的固定开销估算（对象头 + 数字字段） */
const PER_ENTRY_OVERHEAD = 96;

const registry = new Map<string, SessionIndex>();
const inflight = new Map<string, Promise<SessionIndex>>();
const stats = { builds: 0, updates: 0, rebuilds: 0, evictions: 0, staleRetries: 0 };

export interface SessionIndexStats {
  sessions: number;
  estimatedBytes: number;
  builds: number;
  updates: number;
  rebuilds: number;
  evictions: number;
  staleRetries: number;
}

/** 注册表现状：会话数、估算占用、构建/增量/重建/淘汰/原地改写重试计数（诊断包用） */
export function sessionIndexStats(): SessionIndexStats {
  let estimatedBytes = 0;
  for (const idx of registry.values()) estimatedBytes += idx.estimatedBytes;
  return { ...stats, sessions: registry.size, estimatedBytes };
}

/** 测试用：清空注册表与计数 */
export function resetSessionIndexRegistry(): void {
  registry.clear();
  inflight.clear();
  stats.builds = 0;
  stats.updates = 0;
  stats.rebuilds = 0;
  stats.evictions = 0;
  stats.staleRetries = 0;
}

function estimateEntryBytes(e: IndexedEntry): number {
  return (
    PER_ENTRY_OVERHEAD +
    2 * (e.id.length + (e.parentId?.length ?? 0) + e.type.length + (e.role?.length ?? 0) + e.timestamp.length + e.preview.length)
  );
}

function newIndex(path: string): SessionIndex {
  return {
    path,
    headerLine: "",
    size: 0,
    entries: [],
    byId: new Map(),
    modelChanges: [],
    estimatedBytes: 256,
    builtAt: Date.now(),
    lastAccess: Date.now(),
  };
}

function indexLine(idx: SessionIndex, offset: number, lineBuf: Buffer): void {
  const text = lineBuf.toString("utf8");
  if (offset === 0) idx.headerLine = text;
  const entry = parseEntryLine(text);
  if (!entry) return;
  const id = typeof entry.id === "string" ? entry.id : "";
  const parentId = typeof entry.parentId === "string" && entry.parentId ? entry.parentId : null;
  const isMessage = entry.type === "message";
  const indexed: IndexedEntry = {
    id,
    parentId,
    type: String(entry.type),
    offset,
    length: lineBuf.length,
    role: isMessage ? entryRoleOf(entry) : null,
    counts: countsTowardWindow(entry),
    timestamp: typeof entry.timestamp === "string" ? entry.timestamp : "",
    preview: isMessage ? entryPreviewOf(entry) : "",
    reasoningTokens: reasoningTokensOf(entry),
    contextTokens: isMessage ? contextTokensOf(entry.message) : 0,
    tokensBefore: entry.type === "compaction" && typeof entry.tokensBefore === "number" ? entry.tokensBefore : 0,
  };
  idx.entries.push(indexed);
  idx.estimatedBytes += estimateEntryBytes(indexed);
  const at = idx.entries.length - 1;
  if (id && !idx.byId.has(id)) idx.byId.set(id, at);
  if (entry.type === "model_change") idx.modelChanges.push(at);
}

/**
 * 从 from 读到 size，把完整行补进索引。返回「未完成行」的起始偏移（文件以 \n 结尾时即
 * size）——下次增量从这里开始，残行等换行到了整体入索引。按原始字节找 0x0A 切行，跨块
 * 的行用 Buffer 拼接；每 YIELD_BYTES 让出一次事件循环。
 */
async function indexRange(fh: FileHandle, idx: SessionIndex, from: number, size: number): Promise<number> {
  let pos = from;
  let pendingStart = from;
  let pending: Buffer = Buffer.alloc(0);
  let sinceYield = 0;
  while (pos < size) {
    const step = Math.min(CHUNK_BYTES, size - pos);
    const buf = Buffer.alloc(step);
    const { bytesRead: read } = await fh.read(buf, 0, step, pos);
    if (read <= 0) break;
    const chunkStart = pos;
    pos += read;
    sinceYield += read;
    const chunk = read === step ? buf : buf.subarray(0, read);
    let searchFrom = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, searchFrom);
      if (nl === -1) break;
      let lineBuf: Buffer;
      if (pending.length > 0) {
        lineBuf = Buffer.concat([pending, chunk.subarray(searchFrom, nl)]);
        pending = Buffer.alloc(0);
      } else {
        lineBuf = chunk.subarray(searchFrom, nl);
      }
      indexLine(idx, pendingStart, lineBuf);
      searchFrom = nl + 1;
      pendingStart = chunkStart + searchFrom;
    }
    if (searchFrom < chunk.length) pending = Buffer.concat([pending, chunk.subarray(searchFrom)]);
    if (sinceYield >= YIELD_BYTES) {
      sinceYield = 0;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return pendingStart;
}

/** 首行身份校验：文件首行与索引记的首行一致（空文件建的索引跳过；换文件必换首行） */
async function headerUnchanged(fh: FileHandle, idx: SessionIndex, size: number): Promise<boolean> {
  if (!idx.headerLine) return true;
  const want = Buffer.byteLength(idx.headerLine) + 1;
  const buf = Buffer.alloc(Math.min(size, want));
  if (buf.length === 0) return idx.headerLine === "";
  const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
  const nl = buf.subarray(0, bytesRead).indexOf(0x0a);
  const first = (nl === -1 ? buf.subarray(0, bytesRead) : buf.subarray(0, nl)).toString("utf8");
  return first === idx.headerLine;
}

/** 取最新索引：构建/增量/重建后返回；同一路径并发请求共享一次构建 */
export async function getIndexedSession(path: string): Promise<SessionIndex> {
  const running = inflight.get(path);
  if (running) return running;
  const task = loadIndex(path).finally(() => inflight.delete(path));
  inflight.set(path, task);
  return task;
}

async function loadIndex(path: string): Promise<SessionIndex> {
  const st = await stat(path);
  let idx = registry.get(path);
  const fh = await open(path, "r");
  try {
    if (idx) {
      const valid = st.size >= idx.size && (await headerUnchanged(fh, idx, st.size));
      if (!valid) {
        idx = undefined;
        stats.rebuilds++;
      }
    }
    if (!idx) {
      const startedAt = Date.now();
      idx = newIndex(path);
      idx.size = await indexRange(fh, idx, 0, st.size);
      idx.builtAt = Date.now();
      stats.builds++;
      logWholeSessionRead("index", path, st.size, Date.now() - startedAt);
    } else if (st.size > idx.size) {
      idx.size = await indexRange(fh, idx, idx.size, st.size);
      stats.updates++;
    }
    idx.lastAccess = Date.now();
    registry.set(path, idx);
    evict();
    return idx;
  } finally {
    await fh.close();
  }
}

function evict(): void {
  let total = 0;
  for (const idx of registry.values()) total += idx.estimatedBytes;
  while (registry.size > MAX_SESSIONS || (total > MAX_BYTES && registry.size > 1)) {
    let oldest: string | undefined;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [p, idx] of registry) {
      if (idx.lastAccess < oldestAt) {
        oldestAt = idx.lastAccess;
        oldest = p;
      }
    }
    if (oldest === undefined) break;
    const removed = registry.get(oldest)!;
    total -= removed.estimatedBytes;
    registry.delete(oldest);
    stats.evictions++;
  }
}

/** 以索引读文件：读到与索引不符（原地改写）就重建一次再读 */
async function withIndex<T>(path: string, fn: (fh: FileHandle, idx: SessionIndex) => Promise<T>): Promise<T> {
  let idx = await getIndexedSession(path);
  for (let attempt = 0; ; attempt++) {
    const fh = await open(path, "r");
    try {
      return await fn(fh, idx);
    } catch (err) {
      if (!(err instanceof IndexStaleError) || attempt >= 1) throw err;
      stats.staleRetries++;
      registry.delete(path);
      idx = await getIndexedSession(path);
    } finally {
      await fh.close();
    }
  }
}

/** 读回 [from, to] 闭区间的索引行：按 ≤READ_SPAN 跨度分块读、按偏移切行、逐行解析并
 *  校验 id 与索引一致 */
async function readRange(fh: FileHandle, idx: SessionIndex, from: number, to: number): Promise<EngineEntry[]> {
  const out: EngineEntry[] = [];
  let i = from;
  while (i <= to) {
    const start = idx.entries[i]!.offset;
    let end = start;
    let j = i;
    while (j <= to) {
      const e = idx.entries[j]!;
      const eEnd = e.offset + e.length;
      if (eEnd - start > READ_SPAN && j > i) break;
      end = eEnd;
      j++;
    }
    const buf = Buffer.alloc(end - start);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    for (let k = i; k < j; k++) {
      const e = idx.entries[k]!;
      const rel = e.offset - start;
      if (rel + e.length > bytesRead) throw new IndexStaleError(idx.path);
      const line = buf.subarray(rel, rel + e.length).toString("utf8");
      const parsed = parseEntryLine(line);
      if (!parsed || parsed.id !== e.id) throw new IndexStaleError(idx.path);
      out.push(parsed);
    }
    i = j;
  }
  return out;
}

/** 以 endIdx 为窗尾（含）向前收一窗：收满 PAGE_LIMIT 条对话条目即停（失败回复的重试与
 *  custom 簿记不占名额、随窗下发，所以窗内条目数可超过 PAGE_LIMIT），累计 ≥WINDOW_BYTE_CAP
 *  截停（至少 1 条）；hasMore = 窗口之前还有条目。口径与 reverseScan 一致 */
function windowRange(idx: SessionIndex, endIdx: number): { start: number; hasMore: boolean } {
  let bytes = 0;
  let conversation = 0;
  for (let i = endIdx; i >= 0; i--) {
    const entry = idx.entries[i]!;
    bytes += entry.length;
    if (entry.counts) conversation++;
    if (conversation >= PAGE_LIMIT) return { start: i, hasMore: i > 0 };
    if (bytes >= WINDOW_BYTE_CAP) return { start: i, hasMore: i > 0 };
  }
  return { start: 0, hasMore: false };
}

/** 尾窗直读：最新一窗（文件序）；空会话（仅 header）返回空窗 */
export async function readTailWindow(path: string): Promise<IndexedWindow> {
  return withIndex(path, async (fh, idx) => {
    const last = idx.entries.length - 1;
    if (last < 0) return { entries: [], oldestId: null, leafId: null, hasMore: false };
    const { start, hasMore } = windowRange(idx, last);
    const entries = await readRange(fh, idx, start, last);
    return { entries, oldestId: entries[0]?.id ?? null, leafId: idx.entries[last]!.id, hasMore };
  });
}

/** 上一窗：以 beforeId 为窗尾（含，重叠锚）向更早收一窗；锚不在索引 → CursorInvalidError */
export async function readWindowBefore(path: string, beforeId: string): Promise<IndexedWindow> {
  return withIndex(path, async (fh, idx) => {
    const at = idx.byId.get(beforeId);
    if (at === undefined) throw new CursorInvalidError();
    const { start, hasMore } = windowRange(idx, at);
    const entries = await readRange(fh, idx, start, at);
    return { entries, oldestId: entries[0]?.id ?? null, leafId: idx.entries[at]!.id, hasMore };
  });
}

/** 路径模式窗口（B1，2026-12-17 分支切换第一批）：从叶沿 parentId 链向上收一窗。
 *  叶解析由调用方负责（显式 leaf 不在索引 → CursorInvalidError）；带 beforeId 时该锚必须
 *  在叶的祖先链上（含叶自身），窗口从锚的父代起收（严格早于锚）。收集按 PAGE_LIMIT 条
 *  对话条目（counts）或 WINDOW_BYTE_CAP 字节封顶，到根或断链（parentId 指向不在索引的
 *  条目，典型压缩改写）即停；断链时 pathTruncated=true、hasMore=false。读取按相邻连续
 *  段切分 readRange（路径条目在文件里通常连续，深分叉时不连续），输出升序（根→叶 =
 *  文件序，与尾窗/before 窗同向）。leafId=所用叶；fileTailId=文件末条（调用方作 cursor）。
 *  siblings（B4）：路径上多兄弟分叉点的兄弟摘要——按路径取段后兄弟不在窗内，‹n/m› 切换器
 *  没有数据；服务端用全量索引按生效父归一分组（与前端 deriveSiblingPositions 同口径）
 *  把路径上条目所在组的成员摘要随窗下发，不读文件。 */
export interface SiblingMember {
  id: string;
  parentId: string | null;
  role: string | null;
  preview: string;
  timestamp: string;
  /** 文件序下标（组内排序用） */
  index: number;
}
export interface SiblingGroup {
  key: string;
  members: SiblingMember[];
}
export interface PathWindow extends IndexedWindow {
  pathTruncated: boolean;
  fileTailId: string | null;
  siblings: SiblingGroup[];
}

/** 生效父归一（与前端 branch-path-data effectiveParentId 同口径）：气泡级条目（message 且
 *  有 role）沿 parentId 上溯穿过非气泡条目到最近的气泡级祖先；祖先不在索引以该悬空 id
 *  为组键；无父 → ""。 */
function effectiveParentKey(idx: SessionIndex, at: number): string {
  const visited = new Set<number>();
  let cur = idx.entries[at]!.parentId;
  while (cur !== null) {
    const p = idx.byId.get(cur);
    if (p === undefined) return cur;
    if (visited.has(p)) break;
    visited.add(p);
    const e = idx.entries[p]!;
    if (e.type === "message" && e.role !== null) return cur;
    cur = e.parentId;
  }
  return "";
}

function isBubbleIndexed(e: IndexedEntry): boolean {
  return e.type === "message" && e.role !== null;
}

/** 路径上条目所在的兄弟组（组内 ≥2 条气泡级条目才成组），成员按文件序；全量索引一次遍历 */
export function siblingGroupsOf(idx: SessionIndex, pathIds: Set<string>): SiblingGroup[] {
  const groups = new Map<string, IndexedEntry[]>();
  for (let i = 0; i < idx.entries.length; i++) {
    const e = idx.entries[i]!;
    if (!isBubbleIndexed(e)) continue;
    const key = effectiveParentKey(idx, i);
    const arr = groups.get(key);
    if (arr) arr.push(e);
    else groups.set(key, [e]);
  }
  const out: SiblingGroup[] = [];
  for (const [key, members] of groups) {
    if (members.length < 2) continue;
    if (!members.some((m) => pathIds.has(m.id))) continue;
    out.push({
      key,
      members: members.map((m) => ({
        id: m.id,
        parentId: m.parentId,
        role: m.role,
        preview: m.preview,
        timestamp: m.timestamp,
        index: idx.byId.get(m.id) ?? 0,
      })),
    });
  }
  return out;
}

export async function readPathWindow(
  path: string,
  opts: { leafId?: string | null; beforeId?: string | null },
): Promise<PathWindow> {
  return withIndex(path, async (fh, idx) => {
    const last = idx.entries.length - 1;
    const fileTailId = last >= 0 ? idx.entries[last]!.id : null;
    const empty = { entries: [] as EngineEntry[], oldestId: null, leafId: fileTailId, hasMore: false, pathTruncated: false, fileTailId, siblings: [] as SiblingGroup[] };
    if (last < 0) return empty;
    let leafIdx = last;
    if (opts.leafId) {
      const at = idx.byId.get(opts.leafId);
      if (at === undefined) throw new CursorInvalidError();
      leafIdx = at;
    }
    const leafId = idx.entries[leafIdx]!.id;
    let startIdx = leafIdx;
    if (opts.beforeId) {
      const at = idx.byId.get(opts.beforeId);
      if (at === undefined) throw new CursorInvalidError();
      // 锚须在叶的祖先链上：从叶上溯（visited 防环）
      let cur = leafIdx;
      const seen = new Set<number>();
      let onChain = false;
      while (!seen.has(cur)) {
        if (cur === at) {
          onChain = true;
          break;
        }
        seen.add(cur);
        const pid = idx.entries[cur]!.parentId;
        const p = pid ? idx.byId.get(pid) : undefined;
        if (p === undefined) break;
        cur = p;
      }
      if (!onChain) throw new CursorInvalidError();
      const pid = idx.entries[at]!.parentId;
      const p = pid ? idx.byId.get(pid) : undefined;
      if (pid === null) return { ...empty, leafId };
      if (p === undefined) return { ...empty, leafId, pathTruncated: true };
      startIdx = p;
    }
    const chain: number[] = [];
    const visited = new Set<number>();
    let bytes = 0;
    let conversation = 0;
    let hasMore = false;
    let pathTruncated = false;
    let cur = startIdx;
    while (!visited.has(cur)) {
      visited.add(cur);
      const entry = idx.entries[cur]!;
      chain.push(cur);
      bytes += entry.length;
      if (entry.counts) conversation++;
      const pid = entry.parentId;
      const parent = pid ? idx.byId.get(pid) : undefined;
      if (conversation >= PAGE_LIMIT || bytes >= WINDOW_BYTE_CAP) {
        hasMore = parent !== undefined;
        pathTruncated = pid !== null && parent === undefined;
        break;
      }
      if (pid === null) break; // 到根
      if (parent === undefined) {
        pathTruncated = true;
        break;
      }
      cur = parent;
    }
    chain.sort((a, b) => a - b);
    const byIndex = new Map<number, EngineEntry>();
    let i = 0;
    while (i < chain.length) {
      let j = i;
      while (j + 1 < chain.length && chain[j + 1] === chain[j] + 1) j++;
      const part = await readRange(fh, idx, chain[i]!, chain[j]!);
      for (let k = 0; k < part.length; k++) byIndex.set(chain[i]! + k, part[k]!);
      i = j + 1;
    }
    const entries = chain.map((ix) => byIndex.get(ix)!);
    const pathIds = new Set(entries.map((e) => e.id));
    return {
      entries,
      oldestId: entries[0]?.id ?? null,
      leafId,
      hasMore,
      pathTruncated,
      fileTailId,
      siblings: siblingGroupsOf(idx, pathIds),
    };
  });
}

/** 前向增量：afterId 之后（文件序）的条目，累计 ≥WINDOW_BYTE_CAP 截停（至少 1 条）；
 *  cursor 为最后交付条目 id，无新条目时即 afterId。口径与 readEntriesAfter 一致 */
export async function readAfter(path: string, afterId: string): Promise<{ entries: EngineEntry[]; cursor: string }> {
  return withIndex(path, async (fh, idx) => {
    const at = idx.byId.get(afterId);
    if (at === undefined) throw new CursorInvalidError();
    const entries: EngineEntry[] = [];
    let bytes = 0;
    let i = at + 1;
    while (i < idx.entries.length) {
      const batchEnd = Math.min(idx.entries.length - 1, i + 255);
      const batch = await readRange(fh, idx, i, batchEnd);
      for (const entry of batch) {
        entries.push(entry);
        bytes += idx.entries[i]!.length;
        i++;
        if (bytes >= WINDOW_BYTE_CAP) return { entries, cursor: entries[entries.length - 1]!.id };
      }
    }
    return { entries, cursor: entries[entries.length - 1]?.id ?? afterId };
  });
}

/** 模型切换条目（文件序）：只读那几行 */
export async function readModelChanges(path: string): Promise<EngineEntry[]> {
  return withIndex(path, async (fh, idx) => {
    const out: EngineEntry[] = [];
    for (const at of idx.modelChanges) out.push(...(await readRange(fh, idx, at, at)));
    return out;
  });
}

/** 分支树投影用的轻量条目：全部条目的 id/parentId/type/timestamp 都在（投影沿父链上溯要
 *  穿过非 message 条目），message 条目带 role 与预览文本（entryRole/entryPreview 同口径），
 *  不读文件 */
export function treeEntriesOf(idx: SessionIndex): EngineEntry[] {
  return idx.entries.map((e) =>
    e.type === "message"
      ? ({
          type: "message",
          id: e.id,
          parentId: e.parentId,
          timestamp: e.timestamp,
          message: { role: e.role ?? "", content: e.preview ? [{ type: "text", text: e.preview }] : [] },
        } as EngineEntry)
      : ({ type: e.type, id: e.id, parentId: e.parentId, timestamp: e.timestamp } as EngineEntry),
  );
}

export async function readTreeEntries(path: string): Promise<EngineEntry[]> {
  return treeEntriesOf(await getIndexedSession(path));
}

/** 压缩记录扫描（readCompactionSummaries 同口径）：轮数按 message 角色计数、思考 token
 *  累计、压缩前水位与压缩后回复水位取索引里建表时记好的值，不读文件 */
export async function scanCompactions(path: string): Promise<CompactionScan> {
  const idx = await getIndexedSession(path);
  const items: CompactionSummaryRow[] = [];
  let awaitingReply = false;
  let users = 0;
  let calls = 0;
  let prevUsers = 0;
  let prevCalls = 0;
  let reasoningTokens = 0;
  for (const e of idx.entries) {
    if (e.role === "user") users++;
    else if (e.role === "assistant") calls++;
    reasoningTokens += e.reasoningTokens;
    if (e.type === "compaction") {
      items.push({
        id: e.id,
        timestamp: e.timestamp,
        tokensBefore: e.tokensBefore,
        tokensAfter: null,
        turn: users,
        modelCalls: calls,
        turnsSincePrev: users - prevUsers,
        modelCallsSincePrev: calls - prevCalls,
      });
      prevUsers = users;
      prevCalls = calls;
      awaitingReply = true;
      continue;
    }
    if (awaitingReply && e.role === "assistant" && e.contextTokens > 0) {
      items[items.length - 1]!.tokensAfter = e.contextTokens;
      awaitingReply = false;
    }
  }
  return { items, reasoningTokens };
}
