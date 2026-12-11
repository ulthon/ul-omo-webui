// 会话摘要按字节增量（2026-12-11，计划 webui-session-list-summary）：侧栏会话列表的
// 摘要（消息数、首条消息、会话名、创建/修改时间）原先取自引擎 SDK 的 SessionManager.list。
// SDK 只在文件大小与修改时间都没变时复用缓存，否则把整个会话文件流式重读一遍逐行解析——
// 225MB 的会话追加一条小记录后，下一次列表整读 225MB、约 1.8 秒占满主线程；而列表在每个
// 回合开始、结束、排队送达、打开会话时都会刷新。本模块让网页版自己维护摘要：首见整解析
// （分块读取，每 1MB 让出一次事件循环，不卡其他请求），之后只解析新增的字节；摘要连同跟随
// 状态落一份盘，服务重启后经身份校验复用，不必重新整读。
//
// 等价口径（与 SDK 逐字段对拍为准，任何偏差都是静默的数据错）：
// - 逐行折叠同 SDK accumulateLine：空行与解析失败的行跳过；首条有效行必须是 type=session
//   且 id 为字符串，否则整个文件弃列；session_info 条目取 name.trim()，空名清掉已有会话名；
//   所有 message 条目都计入消息数（不看角色）；可见消息（角色 user/assistant 且带 content）
//   取最后活动时间，首条有文字的 user 消息为首条消息。
// - 行字段同 SDK buildSessionInfo：created 取文件头时间戳；modified 依次取最后活动时间、
//   文件头时间戳、文件修改时间；首条消息为空时是字面量 "(no messages)"；cwd 非字符串为空串；
//   name、parentSessionPath 缺省时不出现在返回里；按修改时间降序。
// - 末尾无换行的残行：SDK 整读时也会处理它。这里「响应时试探计入、已提交状态不含、换行后
//   幂等重放」（与 background-tasks 的 runningWithTail 同模式）。
// - 显式 sessionDir 时 SDK 只保留文件头 cwd 属于本项目的会话（含它的搬家路径映射）。路径
//   归一后相等直接放行；不等的交给 SDK 的 findById 判定，不自己猜它的映射规则。
// - 读取失败、文件缺失不缓存（下次列表重试，同 SDK）；首行不是会话头、内容畸形（SDK 会抛错
//   丢掉该会话）按当前文件指纹记为不可用，文件变了自然重读——SDK 对这类文件每次列表都重读
//   一遍，这里只是省掉这部分浪费。
import { existsSync } from "node:fs";
import type { Stats } from "node:fs";
import { open, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { SessionManager } from "@code-yeongyu/senpi";
import { followSessionLines, parseTailLine, type SessionFollowState } from "../api/session-follow";
import { DATA_DIR } from "../config";
import { log } from "../obs/logger";
import { logWholeSessionRead } from "../obs/session-io";

/** 首见整解析的分块大小与让出事件循环的节拍 */
const CHUNK_BYTES = 1024 * 1024;
/** 文件头指纹与锚点字节数：与 session-follow 的整读基线同值（该处未导出） */
const HEAD_BYTES = 256;
const ANCHOR_BYTES = 64;
/** 内存缓存条数上限（折叠结果每条只有几个字段，按条数限即可；逐出后下次按跟随状态或重建恢复） */
const CACHE_CAPACITY = 2048;
/** 同时解析的文件数上限（每个文件最多占 1MB 读缓冲） */
const CONCURRENCY = 4;
/** 落盘合并写延迟 */
const SAVE_DEBOUNCE_MS = 1000;
const STORE_VERSION = 1;

/** 会话文件头里列表用得到的字段（原样保留取值，口径同 SDK buildSessionInfo） */
interface HeaderFacts {
  id: string;
  cwd: unknown;
  timestamp: unknown;
  parentSession: unknown;
}

/** 摘要折叠器：已提交状态只含完整行，残行由 withTail 试探 */
export class SessionSummaryFold {
  header: HeaderFacts | null = null;
  name: string | undefined = undefined;
  firstUserMessage: string | undefined = undefined;
  messageCount = 0;
  lastActivityTime: number | undefined = undefined;

  /** 喂一行完整文本；返回 false = 首条有效行不是会话头，整个文件弃列 */
  pushLine(line: string): boolean {
    if (line.trim() === "") return true;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      return true;
    }
    return this.pushEntry(entry);
  }

  /** 喂一个已解析的条目；口径同 SDK accumulateLine（畸形内容照样抛错，调用方按不可用处理） */
  pushEntry(entry: unknown): boolean {
    if (!entry) return true;
    const record = entry as Record<string, unknown>;
    if (!this.header) {
      if (record.type !== "session" || typeof record.id !== "string") return false;
      this.header = { id: record.id, cwd: record.cwd, timestamp: record.timestamp, parentSession: record.parentSession };
      return true;
    }
    if (record.type === "session_info") {
      const rawName = record.name as { trim?: () => string } | null | undefined;
      // SDK：entry.name?.trim() || undefined——没给名字（含 null）即清掉已有会话名；
      // 名字不是字符串则抛错（调用方按不可用处理）
      if (rawName == null) {
        this.name = undefined;
        return true;
      }
      if (typeof rawName.trim !== "function") throw new TypeError("session_info.name 不是字符串");
      this.name = rawName.trim() || undefined;
      return true;
    }
    if (record.type !== "message") return true;
    this.messageCount++;
    const visible = visibleMessage(record);
    if (!visible) return true;
    if (typeof visible.time === "number") this.lastActivityTime = Math.max(this.lastActivityTime ?? 0, visible.time);
    if (!visible.text) return true;
    if (this.firstUserMessage === undefined && visible.role === "user") this.firstUserMessage = visible.text;
    return true;
  }

  /** 含残行试探的快照（不改已提交状态；SDK 整读把无换行末行一并处理） */
  withTail(tail: Buffer): SessionSummaryFold {
    if (tail.length === 0) return this;
    const parsed = parseTailLine(tail);
    if (parsed === undefined) return this;
    const probe = new SessionSummaryFold();
    probe.header = this.header;
    probe.name = this.name;
    probe.firstUserMessage = this.firstUserMessage;
    probe.messageCount = this.messageCount;
    probe.lastActivityTime = this.lastActivityTime;
    probe.pushEntry(parsed);
    return probe;
  }
}

/** SDK visibleMessage 同口径：角色 user/assistant 且带 content 的消息；文本取字符串或 text 块拼接 */
function visibleMessage(entry: Record<string, unknown>): { text: string; role: string; time: number | undefined } | null {
  const message = entry.message as { role?: unknown; content?: unknown; timestamp?: unknown } | undefined;
  if (typeof message !== "object" || message === null || typeof message.role !== "string" || !("content" in message)) {
    return null;
  }
  if (message.role !== "user" && message.role !== "assistant") return null;
  const content = message.content as { type?: string; text?: string }[] | string;
  const text = typeof content === "string" ? content : content.filter((block) => block.type === "text").map((block) => block.text).join(" ");
  const entryTime = Date.parse(entry.timestamp as string);
  const time = typeof message.timestamp === "number" ? message.timestamp : Number.isNaN(entryTime) ? undefined : entryTime;
  return { text, role: message.role, time };
}

/** 列表行（与 SDK SessionInfo 的列表相关字段同形；mapSessionSummary 直接消费） */
export interface SessionSummaryRow {
  path: string;
  id: string;
  cwd: string;
  name?: string;
  parentSessionPath?: unknown;
  created: Date;
  modified: Date;
  messageCount: number;
  firstMessage: string;
}

/** SDK resolveModified 同口径：最后活动时间 > 文件头时间戳 > 文件修改时间 */
function resolveModified(activityTime: number | undefined, headerTimestamp: unknown, mtime: Date): Date {
  if (typeof activityTime === "number" && activityTime > 0) return new Date(activityTime);
  const headerTime = typeof headerTimestamp === "string" ? Date.parse(headerTimestamp) : Number.NaN;
  return Number.isNaN(headerTime) ? mtime : new Date(headerTime);
}

interface Follow {
  state: SessionFollowState;
  fold: SessionSummaryFold;
}

interface Entry {
  size: number;
  mtimeMs: number;
  /** 当前指纹下拿不到摘要（首行不是会话头、内容畸形、空文件） */
  invalid?: true;
  follow?: Follow;
}

const cache = new Map<string, Entry>();
const inflight = new Map<string, Promise<Entry>>();

/** 命中与读取计数（测试断言与排查用） */
const stats = { hits: 0, follows: 0, rebuilds: 0, persistedHits: 0, baselineBytes: 0 };

export function sessionSummaryStats(): { hits: number; follows: number; rebuilds: number; persistedHits: number; baselineBytes: number } {
  return { ...stats };
}

/** 首见整解析：分块读到文件末尾，完整行即时喂给 onLine。文件头与锚点直接从已读字节里切
 *  （不回头再读，避免两段读取之间文件被原地改写）。返回跟随状态与打开时的文件指纹。
 *  读失败 → null。 */
async function readBaseline(
  path: string,
  onLine: (line: string) => void,
): Promise<{ state: SessionFollowState; size: number; mtimeMs: number } | null> {
  let handle: Awaited<ReturnType<typeof open>>;
  const startedAt = Date.now();
  try {
    handle = await open(path, "r");
  } catch {
    return null;
  }
  try {
    const st = await handle.stat();
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    let pending = Buffer.alloc(0);
    let head = Buffer.alloc(0);
    let anchor = Buffer.alloc(0);
    let pos = 0;
    let sinceYield = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, CHUNK_BYTES, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      sinceYield += bytesRead;
      stats.baselineBytes += bytesRead;
      const chunk = Buffer.from(buf.subarray(0, bytesRead));
      if (head.length < HEAD_BYTES) head = Buffer.concat([head, chunk]).subarray(0, HEAD_BYTES);
      anchor = Buffer.concat([anchor, chunk]).subarray(-ANCHOR_BYTES);
      const seen = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      let start = 0;
      for (;;) {
        const nl = seen.indexOf(0x0a, start);
        if (nl === -1) break;
        onLine(seen.toString("utf8", start, nl));
        start = nl + 1;
      }
      pending = Buffer.from(seen.subarray(start));
      if (sinceYield >= CHUNK_BYTES) {
        sinceYield = 0;
        await new Promise<void>((resolveYield) => setImmediate(resolveYield));
      }
    }
    logWholeSessionRead("summary", path, pos, Date.now() - startedAt);
    return {
      state: { dev: st.dev, ino: st.ino, offset: pos - pending.length, head: Buffer.from(head), anchor: Buffer.from(anchor), tail: pending },
      size: st.size,
      mtimeMs: st.mtimeMs,
    };
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

// ---------- 落盘：<DATA_DIR>/session-summaries.json，一个会话文件一项 ----------

interface StoredState {
  dev: number;
  ino: number;
  offset: number;
  head: string;
  anchor: string;
  tail: string;
}

interface StoredFold {
  id: string;
  cwd: unknown;
  timestamp: unknown;
  parentSession: unknown;
  name?: string;
  firstUserMessage?: string;
  messageCount: number;
  lastActivityTime?: number;
}

interface StoredEntry {
  size: number;
  mtimeMs: number;
  invalid?: true;
  follow?: { state: StoredState; fold: StoredFold };
}

/** 落盘文件路径；null = 不落盘。缺省在网页版数据目录（不写引擎的会话目录） */
let storePath: string | null = join(DATA_DIR, "session-summaries.json");
/** 上次落盘的快照；null = 尚未加载 */
let persisted: Map<string, StoredEntry> | null = null;
let storeLoaded = false;
let storeBroken = false;
let saveTimer: NodeJS.Timeout | null = null;
let dirty = false;
let saveInFlight: Promise<void> | null = null;

/** 测试隔离用：改写或关闭落盘位置（生产不调用） */
export function overrideSessionSummaryStorePath(path: string | null): void {
  storePath = path;
}

function serialize(entry: Entry): StoredEntry {
  const stored: StoredEntry = { size: entry.size, mtimeMs: entry.mtimeMs };
  if (entry.invalid) stored.invalid = true;
  if (entry.follow) {
    const { state, fold } = entry.follow;
    const storedFold: StoredFold = {
      id: fold.header!.id,
      cwd: fold.header!.cwd,
      timestamp: fold.header!.timestamp,
      parentSession: fold.header!.parentSession,
      messageCount: fold.messageCount,
    };
    if (fold.name !== undefined) storedFold.name = fold.name;
    if (fold.firstUserMessage !== undefined) storedFold.firstUserMessage = fold.firstUserMessage;
    if (fold.lastActivityTime !== undefined) storedFold.lastActivityTime = fold.lastActivityTime;
    stored.follow = {
      state: {
        dev: state.dev,
        ino: state.ino,
        offset: state.offset,
        head: state.head.toString("base64"),
        anchor: state.anchor.toString("base64"),
        tail: state.tail.toString("base64"),
      },
      fold: storedFold,
    };
  }
  return stored;
}

function deserialize(stored: StoredEntry): Entry | null {
  const entry: Entry = { size: stored.size, mtimeMs: stored.mtimeMs };
  if (stored.invalid) entry.invalid = true;
  if (stored.follow) {
    const { state, fold } = stored.follow;
    const summary = new SessionSummaryFold();
    summary.header = { id: fold.id, cwd: fold.cwd, timestamp: fold.timestamp, parentSession: fold.parentSession };
    summary.name = fold.name;
    summary.firstUserMessage = fold.firstUserMessage;
    summary.messageCount = fold.messageCount;
    summary.lastActivityTime = fold.lastActivityTime;
    entry.follow = {
      state: {
        dev: state.dev,
        ino: state.ino,
        offset: state.offset,
        head: Buffer.from(state.head, "base64"),
        anchor: Buffer.from(state.anchor, "base64"),
        tail: Buffer.from(state.tail, "base64"),
      },
      fold: summary,
    };
  }
  return entry;
}

async function loadStore(): Promise<void> {
  if (storeLoaded) return;
  storeLoaded = true;
  if (!storePath) return;
  try {
    const parsed = JSON.parse(await readFile(storePath, "utf8")) as { version?: unknown; entries?: unknown };
    persisted = parsed && parsed.version === STORE_VERSION && typeof parsed.entries === "object" && parsed.entries !== null
      ? new Map(Object.entries(parsed.entries as Record<string, StoredEntry>))
      : new Map();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn("adapter", "会话摘要缓存文件读取失败，按空缓存重建", { path: storePath, err: String(err) });
    }
    persisted = new Map();
  }
}

/** 合并写：进行中的写未收工时后到的脏数据由它收尾时接着写，调用方等到的承诺覆盖这次脏数据 */
function saveStore(): Promise<void> {
  if (saveInFlight) return saveInFlight;
  if (!storePath || storeBroken || !dirty) return Promise.resolve();
  dirty = false;
  saveInFlight = (async () => {
    try {
      const entries: Record<string, StoredEntry> = {};
      // 上次快照打底、内存缓存覆盖；文件已不存在的条目顺手丢弃
      for (const [path, stored] of persisted ?? []) entries[path] = stored;
      for (const [path, entry] of cache) entries[path] = serialize(entry);
      for (const path of Object.keys(entries)) {
        if (!existsSync(path)) delete entries[path];
      }
      const tmp = `${storePath}.tmp-${process.pid}`;
      await writeFile(tmp, JSON.stringify({ version: STORE_VERSION, entries }));
      await rename(tmp, storePath);
      persisted = new Map(Object.entries(entries));
    } catch (err) {
      // 落盘只是省掉重启后的首见解析，写不进去就不写（下次启动照常重建）
      storeBroken = true;
      log.warn("adapter", "会话摘要缓存文件写入失败，本次运行不再落盘", { path: storePath, err: String(err) });
    } finally {
      saveInFlight = null;
    }
    if (dirty) await saveStore();
  })();
  return saveInFlight;
}

function scheduleSave(): void {
  if (saveTimer || storeBroken || !storePath) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void saveStore();
  }, SAVE_DEBOUNCE_MS);
  saveTimer.unref?.();
}

function remember(path: string, entry: Entry): void {
  cache.delete(path);
  cache.set(path, entry);
  while (cache.size > CACHE_CAPACITY) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  dirty = true;
  scheduleSave();
}

/** 落盘快照里的跟随状态（未经校验，交给 followSessionLines 验身份）；条目形状损坏 → null（按无落盘条目重建） */
function persistedFollow(path: string): Follow | null {
  const stored = persisted?.get(path);
  if (!stored?.follow) return null;
  try {
    return deserialize(stored)?.follow ?? null;
  } catch {
    return null;
  }
}

// ---------- 单文件摘要 ----------

async function buildEntry(path: string, st: Stats): Promise<Entry> {
  const fromMemory = cache.get(path)?.follow;
  const prior = fromMemory ?? persistedFollow(path);
  if (prior) {
    try {
      const grown = followSessionLines(path, st, prior.state);
      if (grown) {
        for (const line of grown.lines) {
          // 已提交折叠里没有会话头时，新来的首个完整行不是会话头 = 整个文件弃列（仅首写撕裂的会话头会走到这里）
          if (!prior.fold.pushLine(line)) return invalidEntry(path, st);
        }
        stats.follows++;
        if (!fromMemory) stats.persistedHits++;
        const entry: Entry = { size: st.size, mtimeMs: st.mtimeMs, follow: { state: grown.state, fold: prior.fold } };
        remember(path, entry);
        return entry;
      }
    } catch {
      // 新增内容畸形（SDK 同样抛错丢掉该会话）：按当前指纹记为不可用
      return invalidEntry(path, st);
    }
  }
  stats.rebuilds++;
  const fold = new SessionSummaryFold();
  let invalid = false;
  try {
    const base = await readBaseline(path, (line) => {
      if (invalid) return;
      if (!fold.pushLine(line)) invalid = true;
    });
    if (!base) {
      // 读失败（缺失、权限、占用）：不缓存，下次列表重试（同 SDK）
      return { size: st.size, mtimeMs: st.mtimeMs, invalid: true };
    }
    // 没有完整行里的会话头：末尾残行若是合法会话头（首写撕裂），SDK 同样入列，交给 withTail 试探
    if (invalid || (!fold.header && parseTailLine(base.state.tail) === undefined)) {
      return rememberEntry(path, { size: base.size, mtimeMs: base.mtimeMs, invalid: true });
    }
    return rememberEntry(path, { size: base.size, mtimeMs: base.mtimeMs, follow: { state: base.state, fold } });
  } catch {
    // 内容畸形（SDK 同样抛错丢掉该会话）：按当前指纹记为不可用
    return invalidEntry(path, st);
  }
}

function rememberEntry(path: string, entry: Entry): Entry {
  remember(path, entry);
  return entry;
}

function invalidEntry(path: string, st: Stats): Entry {
  return rememberEntry(path, { size: st.size, mtimeMs: st.mtimeMs, invalid: true });
}

/** 折叠结果 → 列表行；不可用、无文件头、残行试探抛错 → null（该会话不进列表） */
function rowOf(path: string, entry: Entry, mtime: Date): SessionSummaryRow | null {
  if (entry.invalid || !entry.follow) return null;
  try {
    const fold = entry.follow.fold.withTail(entry.follow.state.tail);
    if (!fold.header) return null;
    return rowFromFold(path, fold, mtime);
  } catch {
    return null;
  }
}

function rowFromFold(path: string, fold: SessionSummaryFold, mtime: Date): SessionSummaryRow {
  const header = fold.header!;
  const row: SessionSummaryRow = {
    path,
    id: header.id,
    cwd: typeof header.cwd === "string" ? header.cwd : "",
    created: new Date(header.timestamp as string),
    modified: resolveModified(fold.lastActivityTime, header.timestamp, mtime),
    messageCount: fold.messageCount,
    firstMessage: fold.firstUserMessage || "(no messages)",
  };
  if (fold.name !== undefined) row.name = fold.name;
  if (header.parentSession !== undefined) row.parentSessionPath = header.parentSession;
  return row;
}

async function summarizeFile(path: string): Promise<SessionSummaryRow | null> {
  let st: Stats;
  try {
    st = await stat(path);
  } catch {
    cache.delete(path);
    return null;
  }
  const hit = cache.get(path);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
    cache.delete(path);
    cache.set(path, hit);
    stats.hits++;
    return rowOf(path, hit, st.mtime);
  }
  let building = inflight.get(path);
  if (!building) {
    building = buildEntry(path, st).finally(() => {
      inflight.delete(path);
    });
    inflight.set(path, building);
  }
  return rowOf(path, await building, st.mtime);
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** 项目会话清单（替代 SDK SessionManager.list 的显式 sessionDir 分支）：目录下全部 *.jsonl，
 *  保留文件头 cwd 属于本项目的会话，按修改时间降序。目录不存在或读不了 → 空数组（同 SDK）。 */
export async function listSessionSummaries(projectDir: string, sessionsDir: string): Promise<SessionSummaryRow[]> {
  if (!existsSync(sessionsDir)) return [];
  let names: string[];
  try {
    names = await readdir(sessionsDir);
  } catch {
    return [];
  }
  await loadStore();
  const files = names.filter((name) => name.endsWith(".jsonl")).map((name) => join(sessionsDir, name));
  const listed = await mapLimit(files, CONCURRENCY, summarizeFile);
  const resolvedProject = resolve(projectDir);
  const rows = listed.filter((row): row is SessionSummaryRow => {
    if (row === null) return false;
    if (row.cwd !== "" && resolve(row.cwd) === resolvedProject) return true;
    // 文件头 cwd 与项目路径不一致：交 SDK 判定（含它的搬家路径映射），与替换前一致
    return row.cwd !== "" && SessionManager.findById(projectDir, row.id, sessionsDir) !== undefined;
  });
  return rows.sort((a, b) => b.modified.getTime() - a.modified.getTime());
}

/** 清空内存缓存与落盘快照（服务重启模拟、单测隔离用）；进行中的解析不受影响 */
export function resetSessionSummaryCache(): void {
  cache.clear();
  inflight.clear();
  persisted = null;
  storeLoaded = false;
  storeBroken = false;
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  dirty = false;
  stats.hits = 0;
  stats.follows = 0;
  stats.rebuilds = 0;
  stats.persistedHits = 0;
  stats.baselineBytes = 0;
}

/** 测试与排查用：立即落盘（生产走合并写） */
export async function flushSessionSummaryStore(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  dirty = true;
  await saveStore();
}
