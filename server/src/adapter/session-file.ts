// 会话 jsonl 尾窗直读（docs08-2026-10-22-batch 任务 16 / GAP-6 修复）：
// 首载不再经引擎全量 getEntries（冷 spawn + 全量传输是切换耗时主因，任务 1 归因），
// 改为服务端直接反向分块读会话文件尾窗。title-gen.ts 直读先例：直读不抢占
// 活跃会话、不进 runExclusive、不触发 switchTo。
//
// 分页契约：
//   readTailEntries(path)      尾窗（最新 PAGE_LIMIT 条或累计 ≥8MB，文件序）
//   readEntriesBefore(path, beforeId)  上一窗：从 beforeId 起再向更早收一窗
//                              （含 beforeId 本身作重叠锚——客户端按 id 去重后恰补
//                              新条目，拼缝零重复零丢失；重叠覆盖 toolCall/Result 跨界）
//   readAllEntries(path)       正向流式全量（full=1 磁盘主读路径；逐块读禁整读）
//   读到文件头（session header 行不计条目）时 hasMore=false——比窗口短的会话不报
//   hasMore，前端不再翻页。
//   beforeId 不在文件中 → 抛 cursor_invalid（路由转 409）。
//
// 反向读实现：fs.open + 64KB 步进从文件尾向前，行边界按 \n 切；文件末尾无换行的
// 不完整行（写入进行中）丢弃——与引擎侧"读到即完整条目"语义一致。
import { open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import type { EngineEntry } from "./engine-adapter";

/** 尾窗条目数（计划钦定 200） */
export const TAIL_WINDOW = 200;
/** 拼缝重叠条目数（计划钦定 16，覆盖 toolCall/Result 跨界） */
export const OVERLAP = 16;
/** 单次读取上限 = 窗口 + 重叠（任务 5 起仅为条数上限；另有字节上限） */
export const PAGE_LIMIT = TAIL_WINDOW + OVERLAP;
/** 单窗字节上限（任务 5 / plan engine-open-read-batch A-2）：窗口累计行字节数达
 *  8MiB 即停（与引擎侧分页 maxBytes 同源对齐），至少保 1 条——单条超限条目完整交付 */
export const WINDOW_BYTE_CAP = 8 * 1024 * 1024;
/** 反向/正向分块步长 */
const CHUNK_BYTES = 64 * 1024;

/** 尾窗读结果：entries 恒为文件序（旧→新） */
export interface TailWindowPage {
  entries: EngineEntry[];
  /** 本窗最旧条目 id（前端 ?before= 游标）；空窗为 null */
  oldestId: string | null;
  /** 文件最新条目 id（前向增量 cursor 同源） */
  leafId: string | null;
  /** 文件头方向是否还有更多条目 */
  hasMore: boolean;
}

/** cursor_invalid 错误（路由层转 409） */
export class CursorInvalidError extends Error {
  readonly code = "cursor_invalid";
  constructor() {
    super("before 游标在会话文件中不存在");
  }
}

/** 正向全量读结果：entries 文件序（旧→新），leafId 为最后一条条目 id（空文件 null） */
export interface FullReadResult {
  entries: EngineEntry[];
  leafId: string | null;
}

/** 单行解析；header 行（type==="session"）与不可解析行返回 null（跳过不计条目） */
function parseEntryLine(line: string): EngineEntry | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as EngineEntry;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.type === "session") return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 反向扫描会话 jsonl：从文件尾按 CHUNK_BYTES 步进向前读，收集至多 `wanted` 条
 * 条目行（文件序返回）。`anchorId` 给定时只统计严格早于该条的条目（含 anchor 本身
 * 作为重叠锚——见 readEntriesBefore）。返回条目（文件序）与 hasMore（文件头方向
 * 是否还有未收集的条目行）；anchor 未命中抛 CursorInvalidError。
 *
 * 完整性：只把「确认以 \n 结尾」的行当完整行；文件最末无换行的残行丢弃。
 */
async function reverseScan(
  sessionPath: string,
  wanted: number,
  anchorId?: string,
): Promise<TailWindowPage> {
  const fh = await open(sessionPath, "r");
  try {
    const size = (await fh.stat()).size;
    let pos = size;
    let remainder = ""; // 窗口前缘的未完成行片段（拼接更早 chunk 后再切）
    // 反向收集的完整条目行（原文）；entries[0] 最旧
    const collected: EngineEntry[] = [];
    // 窗口累计行字节数（任务 5 字节上限；只计已收集条目行，跳过行不计）
    let collectedBytes = 0;
    let leafId: string | null = null;
    let hasMore = false;
    let anchorSeen = anchorId === undefined;
    let firstChunk = true;

    while (pos > 0) {
      const step = Math.min(CHUNK_BYTES, pos);
      const start = pos - step;
      const buf = Buffer.alloc(step);
      await fh.read(buf, 0, step, start);
      let text = buf.toString("utf8") + remainder;
      pos = start;
      remainder = "";

      let parts = text.split("\n");
      if (firstChunk) {
        // 末尾无换行 = 写入中的残行，丢弃
        if (size > 0 && !text.endsWith("\n")) {
          parts.pop();
        }
        firstChunk = false;
      }
      if (pos > 0) {
        // 头部片段可能是半行，留待与更早 chunk 拼接
        remainder = parts.shift() ?? "";
      } else {
        // 文件首行（完整）入切分序列
        if (parts[0] === "") parts.shift();
      }
      text = "";

      // 反向逐行消化
      for (let i = parts.length - 1; i >= 0; i--) {
        const entry = parseEntryLine(parts[i]);
        if (!entry) continue;
        if (!anchorSeen) {
          if (entry.id === anchorId) anchorSeen = true;
          else continue;
        }
        if (leafId === null) leafId = entry.id;
        collected.push(entry);
        collectedBytes += Buffer.byteLength(parts[i]);
        if (collected.length > wanted) {
          // 多收出一条 = 文件头方向还有条目
          hasMore = true;
          collected.length = wanted;
          return { entries: collected.reverse(), oldestId: collected[0]?.id ?? null, leafId, hasMore };
        }
        // 字节截停（任务 5）：窗口累计 ≥8MiB 即停，至少已保本条（检查在 push 后）。
        // hasMore 判定：跨 chunk（pos>0）只能多报（余下可能全是 header/损坏行），多报
        // 只多一次空窗请求且 oldestId 恒随窗推进，不产生同锚循环；终端 chunk（pos===0）
        // 精确判定——余下行中存在可解析条目行才算，单条超限的末窗不误报翻页。
        if (collectedBytes >= WINDOW_BYTE_CAP) {
          hasMore = pos > 0 || parts.slice(0, i).some((l) => parseEntryLine(l) !== null);
          return { entries: collected.reverse(), oldestId: collected[0]?.id ?? null, leafId, hasMore };
        }
      }
      parts = [];
    }
    if (!anchorSeen) throw new CursorInvalidError();
    // 扫到文件头：hasMore=false；剩余半行是文件首行残缺（损坏），忽略
    return { entries: collected.reverse(), oldestId: collected[0]?.id ?? null, leafId, hasMore: false };
  } finally {
    await fh.close();
  }
}

/** 尾窗直读：最新 PAGE_LIMIT 条或累计 8MiB（文件序）；空会话（仅 header）返回空窗 */
export async function readTailEntries(sessionPath: string): Promise<TailWindowPage> {
  return reverseScan(sessionPath, PAGE_LIMIT);
}

/** 上一窗直读：从 beforeId 起向更早收一窗（含 beforeId 重叠锚，文件序） */
export async function readEntriesBefore(sessionPath: string, beforeId: string): Promise<TailWindowPage> {
  return reverseScan(sessionPath, PAGE_LIMIT, beforeId);
}

/**
 * 正向流式全量读（任务 5 / full=1 磁盘主读路径）：fs.open + CHUNK_BYTES 顺序分块
 * 读，行边界按 \n 切，禁止 readFileSync 整文件读入。header 行与不可解析行跳过
 * （与 reverseScan 同约定：损坏行不崩、不计条目）；文件末尾无换行的残行（写入
 * 进行中）丢弃。文件头方向即读尽，hasMore 恒 false（全量语义无翻页）。
 */
export async function readAllEntries(sessionPath: string): Promise<FullReadResult> {
  const fh = await open(sessionPath, "r");
  try {
    const size = (await fh.stat()).size;
    const entries: EngineEntry[] = [];
    let pos = 0;
    let carry = ""; // 上块尾部的不完整行片段（与下块头部拼接）
    while (pos < size) {
      const step = Math.min(CHUNK_BYTES, size - pos);
      const buf = Buffer.alloc(step);
      // read 返回实际读取字节数（常规文件等于 step，防御性推进防死循环）
      const { bytesRead: read } = await fh.read(buf, 0, step, pos);
      if (read <= 0) break;
      pos += read;
      const text = carry + buf.toString("utf8", 0, read);
      const parts = text.split("\n");
      // 尾部片段留待与下块拼接；末块残留即文件尾残行（写入中），循环外丢弃
      carry = parts.pop() ?? "";
      for (const part of parts) {
        const entry = parseEntryLine(part);
        if (entry) entries.push(entry);
      }
    }
    // 尾块残留：文件末尾无换行的残行（写入中）丢弃——与 reverseScan 同语义
    return { entries, leafId: entries[entries.length - 1]?.id ?? null };
  } finally {
    await fh.close();
  }
}

/**
 * 正向流式精筛读（首屏流量直做批）：只收集 type === "model_change" 的条目，供
 * GET /api/sessions/:id/model-changes 轻量回读——前端模型归因 backfill 原以
 * full=1 全量拉会话只为提取窗口外变更点（实测长会话单开 95% 流量来自该回读，
 * 见台账 2026-11-08 #35）。流式约定与 readAllEntries 同源：分块顺序读、header 与
 * 损坏行跳过、末尾无换行残行丢弃；区别仅在解析后按 type 过滤，内存只驻留命中
 * 条目（变更点数量级几十条，KB 级）。
 */
export async function readModelChangeEntries(sessionPath: string): Promise<EngineEntry[]> {
  const fh = await open(sessionPath, "r");
  try {
    const size = (await fh.stat()).size;
    const entries: EngineEntry[] = [];
    let pos = 0;
    let carry = "";
    while (pos < size) {
      const step = Math.min(CHUNK_BYTES, size - pos);
      const buf = Buffer.alloc(step);
      const { bytesRead: read } = await fh.read(buf, 0, step, pos);
      if (read <= 0) break;
      pos += read;
      const text = carry + buf.toString("utf8", 0, read);
      const parts = text.split("\n");
      carry = parts.pop() ?? "";
      for (const part of parts) {
        const entry = parseEntryLine(part);
        if (entry && entry.type === "model_change") entries.push(entry);
      }
    }
    return entries;
  } finally {
    await fh.close();
  }
}

/** 压缩记录行（GET /api/sessions/:id/compactions）：tokensBefore 为引擎落库的压缩前
 *  上下文水位（CompactionEntry.tokensBefore，真实值）；tokensAfter 为压缩后首条有效
 *  assistant 回复的请求上下文 token（引擎 calculateContextTokens 同口径：provider 报的
 *  contextUsage 优先，否则 totalTokens 或四项之和；中止/出错回复跳过——引擎
 *  _measureContextTokens 同款判定），压缩后尚无回复回 null。轮数按整个会话文件数
 *  （2026-11-26 用户定）：turn = 压缩时已发出的用户消息数（第几回合）、modelCalls =
 *  压缩前的 assistant 消息数（已调用模型次数）；*SincePrev = 距上一次压缩（首次压缩
 *  即累计值，前端只在第二次起展示）。 */
export interface CompactionSummaryRow {
  id: string;
  timestamp: string;
  tokensBefore: number;
  tokensAfter: number | null;
  turn: number;
  modelCalls: number;
  turnsSincePrev: number;
  modelCallsSincePrev: number;
}

/** 压缩记录扫描结果：items 文件序（旧→新）；reasoningTokens 为会话文件内思考 token
 *  累计（assistant/toolResult 消息与 usage/compaction 条目的 usage.reasoning 之和，引擎
 *  getSessionStats 累加范围同款——该接口不合计思考，统计页签「其中思考」行由本值供数） */
export interface CompactionScan {
  items: CompactionSummaryRow[];
  reasoningTokens: number;
}

/** 流式逐行扫描助手：分块顺序读 + StringDecoder 拼接（多字节字符跨块不坏）+ 行边界
 *  切分；header/损坏行由 visit 自行经 parseEntryLine 处理；末尾无换行残行丢弃。 */
async function scanEntryLines(sessionPath: string, visit: (line: string) => void): Promise<void> {
  const fh = await open(sessionPath, "r");
  try {
    const size = (await fh.stat()).size;
    const decoder = new StringDecoder("utf8");
    let pos = 0;
    let carry = "";
    while (pos < size) {
      const step = Math.min(CHUNK_BYTES, size - pos);
      const buf = Buffer.alloc(step);
      const { bytesRead: read } = await fh.read(buf, 0, step, pos);
      if (read <= 0) break;
      pos += read;
      const text = carry + decoder.write(buf.subarray(0, read));
      const parts = text.split("\n");
      carry = parts.pop() ?? "";
      for (const part of parts) visit(part);
    }
  } finally {
    await fh.close();
  }
}

/** assistant 回复的请求上下文 token（引擎 calculateContextTokens 同口径）；非 assistant、
 *  中止/出错回复、无用量回 0 */
function contextTokensOf(message: unknown): number {
  const msg = message as
    | { role?: string; stopReason?: string; usage?: Record<string, unknown> }
    | null
    | undefined;
  if (!msg || msg.role !== "assistant" || msg.stopReason === "aborted" || msg.stopReason === "error") return 0;
  const usage = msg.usage;
  if (!usage || typeof usage !== "object") return 0;
  const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  if (usage.contextUsage !== undefined) {
    const ctx = usage.contextUsage as { input?: unknown; output?: unknown } | null;
    return ctx === null ? 0 : num(ctx.input) + num(ctx.output);
  }
  const total = num(usage.totalTokens);
  return total || num(usage.input) + num(usage.output) + num(usage.cacheRead) + num(usage.cacheWrite);
}

/** 条目的思考 token（引擎 getSessionStats 累加范围同款：assistant/toolResult 消息、usage 与
 *  compaction/branch_summary 条目的 usage.reasoning；中止/出错回复的用量照计）；无用量回 0 */
function reasoningTokensOf(entry: EngineEntry | null): number {
  if (!entry) return 0;
  let usage: unknown;
  if (entry.type === "message") {
    const message = entry.message as { role?: string; usage?: unknown } | undefined;
    if (message?.role !== "assistant" && message?.role !== "toolResult") return 0;
    usage = message?.usage;
  } else if (entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary") {
    usage = entry.usage;
  } else {
    return 0;
  }
  const reasoning = (usage as { reasoning?: unknown } | null | undefined)?.reasoning;
  return typeof reasoning === "number" && Number.isFinite(reasoning) ? reasoning : 0;
}

/**
 * 压缩记录精筛读（2026-11-25 统计页签「上下文压缩」分区）：收集 compaction 条目、
 * 其后首条有效 assistant 回复的上下文用量与每次压缩时的轮数，并累计会话内思考 token，
 * 供 GET /api/sessions/:id/compactions 磁盘直读——会话统计 RPC（get_session_stats）不带
 * 压缩计数也不合计思考，这些事实只落在会话文件上。行先按引擎紧凑序列化子串预筛再
 * 解析：轮数只数 message 起始子串不解析大行（本机 7 份真实会话与逐行解析计数逐一
 * 相同），思考累计只解析带 reasoning 键的行，压缩后水位只解析待回复时的 assistant 行；
 * header/损坏行跳过、末尾残行丢弃，与 readModelChangeEntries 同约定。按整个会话文件
 * 计数（不按当前分支过滤，2026-11-25 用户定口径）。
 */
export async function readCompactionSummaries(sessionPath: string): Promise<CompactionScan> {
  const items: CompactionSummaryRow[] = [];
  let awaitingReply = false;
  let users = 0;
  let calls = 0;
  let prevUsers = 0;
  let prevCalls = 0;
  let reasoningTokens = 0;
  await scanEntryLines(sessionPath, (line) => {
    if (line.includes('"message":{"role":"user"')) users++;
    else if (line.includes('"message":{"role":"assistant"')) calls++;

    const isCompaction = line.includes('"type":"compaction"');
    const needsReplyContext = awaitingReply && line.includes('"role":"assistant"');
    if (!isCompaction && !needsReplyContext && !line.includes('"reasoning":')) return;
    const entry = parseEntryLine(line);
    reasoningTokens += reasoningTokensOf(entry);
    if (isCompaction) {
      if (!entry || entry.type !== "compaction") return;
      items.push({
        id: entry.id,
        timestamp: entry.timestamp,
        tokensBefore: typeof entry.tokensBefore === "number" ? entry.tokensBefore : 0,
        tokensAfter: null,
        turn: users,
        modelCalls: calls,
        turnsSincePrev: users - prevUsers,
        modelCallsSincePrev: calls - prevCalls,
      });
      prevUsers = users;
      prevCalls = calls;
      awaitingReply = true;
      return;
    }
    if (!needsReplyContext) return;
    const tokens = contextTokensOf(entry?.message);
    if (tokens <= 0) return;
    items[items.length - 1]!.tokensAfter = tokens;
    awaitingReply = false;
  });
  return { items, reasoningTokens };
}

/** 前向增量读结果（任务 13 / F4 IS-2 切回校准磁盘优先）：entries 为 afterId 之后
 *  的条目（文件序）；cursor 为响应游标——读尽时即文件末条目 id（afterId 之后无新
 *  条目时即 afterId 本身，对齐引擎 getEntries(since) 增量 0 条回 leafId 的语义），
 *  字节截停时为最后交付条目 id。 */
export interface AfterReadResult {
  entries: EngineEntry[];
  cursor: string;
}

/**
 * 前向增量直读（任务 13 / F4 IS-2）：?cursor= 前向增量不再经引擎冷 spawn，改服务
 * 端正向分块扫描会话文件，收集 afterId 之后的全部条目。语义对齐引擎 getEntries(since)。
 * afterId 不在文件中（compaction 重写/换代）抛 CursorInvalidError（路由转 409，客户端
 * 升级 full=1）；字节上限 WINDOW_BYTE_CAP 与尾窗同源：累计 ≥8MiB 截停（至少保 1 条），
 * cursor 回退最后交付条目 id（senpi-adapter 分页预算截停同语义——前端 setCursor 后
 * 下次校准续读，不丢数据）。header 行与损坏行跳过、末尾无换行残行丢弃，均与
 * readAllEntries 同约定。
 */
export async function readEntriesAfter(sessionPath: string, afterId: string): Promise<AfterReadResult> {
  const fh = await open(sessionPath, "r");
  try {
    const size = (await fh.stat()).size;
    const entries: EngineEntry[] = [];
    let pos = 0;
    let carry = "";
    let anchorSeen = false;
    let collectedBytes = 0;
    while (pos < size) {
      const step = Math.min(CHUNK_BYTES, size - pos);
      const buf = Buffer.alloc(step);
      const { bytesRead: read } = await fh.read(buf, 0, step, pos);
      if (read <= 0) break;
      pos += read;
      const text = carry + buf.toString("utf8", 0, read);
      const parts = text.split("\n");
      carry = parts.pop() ?? "";
      for (const part of parts) {
        const entry = parseEntryLine(part);
        if (!entry) continue;
        if (!anchorSeen) {
          if (entry.id !== afterId) continue;
          anchorSeen = true;
          continue;
        }
        entries.push(entry);
        collectedBytes += Buffer.byteLength(part);
        if (collectedBytes >= WINDOW_BYTE_CAP) {
          // 字节截停（检查在 push 后，至少保 1 条）：cursor 回退最后交付条目
          return { entries, cursor: entries[entries.length - 1]!.id };
        }
      }
    }
    if (!anchorSeen) throw new CursorInvalidError();
    // 读尽：cursor 为文件末条目 id（增量 0 条时即 afterId，对齐引擎 since=leafId 语义）
    return { entries, cursor: entries[entries.length - 1]?.id ?? afterId };
  } finally {
    await fh.close();
  }
}
