// 会话 jsonl 的行级原语：单行解析、分块常量与压缩扫描用的 token 取值。
// 从 session-file.ts 拆出（2026-12-06 会话索引）：索引模块（session-index.ts）与读取器
// （session-file.ts）都要用，拆成无依赖的底层模块避免两者互相引用。
import type { EngineEntry } from "./engine-adapter";

/** 尾窗对话条目数（计划钦定 200） */
export const TAIL_WINDOW = 200;
/** 拼缝重叠对话条目数（计划钦定 16，覆盖 toolCall/Result 跨界） */
export const OVERLAP = 16;
/** 单次读取上限 = 窗口 + 重叠（按对话条目计，见 countsTowardWindow；任务 5 起仅为条数
 *  上限，另有字节上限） */
export const PAGE_LIMIT = TAIL_WINDOW + OVERLAP;
/** 单窗字节上限（任务 5 / plan engine-open-read-batch A-2）：窗口累计行字节数达
 *  8MiB 即停（与引擎侧分页 maxBytes 同源对齐），至少保 1 条——单条超限条目完整交付 */
export const WINDOW_BYTE_CAP = 8 * 1024 * 1024;
/** 反向/正向分块步长 */
export const CHUNK_BYTES = 64 * 1024;

/** 占窗口名额的「对话条目」（2026-12-07）：message 条目里除失败的 assistant 回复外都算
 *  （user / assistant / toolResult …）；custom、model_change 等非 message 条目与失败回复的
 *  自动重试不占名额——落在窗口范围内照样下发，只是不再把真实对话挤出首载窗口。
 *  背景：引擎 429 自动重试每失败一次落 1 条失败回复 + 约 3 条 custom 簿记，连败 54 次
 *  即把 216 条的尾窗占满，首载只剩一张折叠报错卡、列表矮于视口滚不动，触顶翻页永远
 *  触发不了。只看条目自身的结构字段，不认识任何 customType。 */
export function countsTowardWindow(entry: { type: string; message?: unknown }): boolean {
  if (entry.type !== "message") return false;
  const message = entry.message as { role?: unknown; stopReason?: unknown } | null | undefined;
  return !(message?.role === "assistant" && message?.stopReason === "error");
}

/** 单行解析；header 行（type==="session"）与不可解析行返回 null（跳过不计条目） */
export function parseEntryLine(line: string): EngineEntry | null {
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

/** assistant 回复的请求上下文 token（引擎 calculateContextTokens 同口径）；非 assistant、
 *  中止/出错回复、无用量回 0 */
export function contextTokensOf(message: unknown): number {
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
export function reasoningTokensOf(entry: EngineEntry | null): number {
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

/** 树节点预览上限（字符）：树投影与索引建表共用同一口径，索引里存的预览即最终下发预览 */
export const TREE_PREVIEW_CHARS = 160;

/** 翻页/增量锚点不在会话文件中（compaction 重写/换代），路由转 409 */
export class CursorInvalidError extends Error {
  readonly code = "cursor_invalid";
  constructor() {
    super("before 游标在会话文件中不存在");
  }
}

/** 压缩记录行（GET /api/sessions/:id/compactions）：tokensBefore 为引擎落库的压缩前水位，
 *  tokensAfter 为压缩后首条有效 assistant 回复的请求上下文 token（尚无回复回 null）；
 *  turn = 压缩时已发出的用户消息数，modelCalls = 压缩前的 assistant 消息数；*SincePrev 为
 *  距上一次压缩的差值（首次压缩即累计值） */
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

/** 压缩记录扫描结果：items 文件序（旧→新）；reasoningTokens 为会话文件内思考 token 累计 */
export interface CompactionScan {
  items: CompactionSummaryRow[];
  reasoningTokens: number;
}

/** 消息条目角色（树节点 role；非 message 条目回条目类型） */
export function entryRoleOf(entry: { type: string; message?: unknown }): string {
  if (entry.type === "message") {
    const message = entry.message;
    if (typeof message === "object" && message !== null) {
      const role = (message as { role?: unknown }).role;
      if (typeof role === "string" && role) return role;
    }
  }
  return entry.type;
}

/** 消息条目文本预览：content 的 text 片段按空格拼接后截到 TREE_PREVIEW_CHARS */
export function entryPreviewOf(entry: unknown): string {
  const message = (entry as { message?: unknown } | null | undefined)?.message;
  if (typeof message !== "object" || message === null) return "";
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  const text = content
    .map((part) => {
      if (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "text") {
        const t = (part as { text?: unknown }).text;
        if (typeof t === "string" && t) return t;
      }
      return "";
    })
    .filter((s) => s.length > 0)
    .join(" ");
  return text.length > TREE_PREVIEW_CHARS ? text.slice(0, TREE_PREVIEW_CHARS) : text;
}
