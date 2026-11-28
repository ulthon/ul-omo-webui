// 提问记录数据助手：从会话落盘条目重建 ask_user_question 的只读回看卡数据面（2026-11-28）。
// 背景：提问卡（question-card）是 SSE 驱动的内存态，question_resolved 帧只带 {id, outcome}，
// 落定后原卡被替换为一行 40 字摘要且刷新即无——答完就看不到题目、选项与所选。
// 引擎其实把提问与回答都写进了会话条目（senpi ask-user 扩展 tool.js/format.js，真实会话
// JSONL 核对），本模块据此派生持久数据面：
// - toolCall.arguments：{questions:[{id,header,question,options,multiSelect}], waitForAnswer, ...}
// - 阻塞型（waitForAnswer=true）toolResult.details：{status, questions, answers, unanswered,
//   freeText?, userWords?}——answers 以题干文本为键（题干缺失时退回题目 id），值为所选 label
//   以 ", " 拼接；自定义文本不内联，值形如 "(see [LABEL] below)"，原文在 details.userWords
//   的 {label,text} 里（user-words.js separatedWords 口径）；补充说明在 freeText；
// - 非阻塞型（waitForAnswer=false）toolResult.details 仅 {accepted:true, requestId, status:
//   "pending"}，答案之后以用户消息送达：首个文本块 "[Answer to question <id>]\n<回答行>"
//   （无自定义文本时整条消息就是这个字符串），其后成对的 "[LABEL]"/原文块承载自定义文本
//   （readUserWordBlocks 口径）；回答行形如 "<header>: <所选或引用>"，终态见
//   customType:"ask-user:settlement" 条目的 data.status。
import type { WireEntry, WireMessage, WirePart } from "@/lib/api";
import { findToolResultMessage } from "./todo-list-data";

/** 提问工具名（senpi ask-user 扩展 claude 变体；codex 变体 request_user_input 的 args 形态不同，走通用工具卡） */
export const ASK_USER_TOOL_NAME = "ask_user_question";
/** 非阻塞型提问终态自定义条目类型（notify.js ASK_USER_SETTLEMENT_ENTRY） */
const SETTLEMENT_TYPE = "ask-user:settlement";
/** 稍后回答用户消息帧前缀（format.js formatUserMessage） */
const ANSWER_FRAME_PREFIX = "[Answer to question ";

export interface QuestionHistoryOption {
  label: string;
  description?: string;
}

export interface QuestionHistoryItem {
  id: string;
  header: string;
  question: string;
  options: QuestionHistoryOption[];
  multiSelect: boolean;
  /** 所选选项 label（answers 文本按 ", " 拆分匹配 option.label；整值等于 label 亦命中） */
  selected: string[];
  /** 自定义文本答案（引用已解析为原文；未解析时保留引用原文兜底） */
  text: string;
}

/** answered 已回答 / timed_out 超时 / cancelled 取消 / pending 非阻塞型尚无答案 / none 无回答记录 */
export type QuestionHistoryStatus = "answered" | "timed_out" | "cancelled" | "pending" | "none";

export interface QuestionHistory {
  status: QuestionHistoryStatus;
  questions: QuestionHistoryItem[];
  /** 补充说明原文 */
  comment: string;
  /** 非阻塞型提问（答案以用户消息送达而非工具结果） */
  later: boolean;
  /** 已有工具结果条目（无则卡尚未落定或引擎中途死亡） */
  hasResult: boolean;
}

interface UserWord {
  label: string;
  text: string;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** 解析 toolCall.arguments.questions（字段逐个窄化，缺 label 的选项剔除，题干缺失的题目剔除） */
export function askUserQuestions(args: unknown): QuestionHistoryItem[] {
  const raw = recordOf(args).questions;
  if (!Array.isArray(raw)) return [];
  const out: QuestionHistoryItem[] = [];
  raw.forEach((q, i) => {
    const r = recordOf(q);
    const question = str(r.question);
    if (!question) return;
    const options: QuestionHistoryOption[] = [];
    if (Array.isArray(r.options)) {
      for (const o of r.options) {
        const ro = recordOf(o);
        const label = str(ro.label);
        if (label) options.push(ro.description === undefined ? { label } : { label, description: str(ro.description) });
      }
    }
    out.push({
      id: str(r.id) || `q${i + 1}`,
      header: str(r.header),
      question,
      options,
      multiSelect: r.multiSelect === true,
      selected: [],
      text: "",
    });
  });
  return out;
}

/** toolCall part 是否为提问工具且参数可解析出题目（否则 parts.tsx 回落通用工具卡） */
export function isAskUserToolCall(part: WirePart): boolean {
  return part.type === "toolCall" && part.name === ASK_USER_TOOL_NAME && askUserQuestions(part.arguments).length > 0;
}

/** 把引用 "(see [LABEL] below)" 原位替换为 userWords 原文（user-words.js resolveUserWordReferences 同构） */
export function resolveWordReferences(text: string, words: UserWord[]): string {
  return words.reduce((resolved, w) => resolved.split(`(see [${w.label}] below)`).join(w.text), text);
}

/** details.userWords 窄化（tool-result-user-words.js isUserWord 口径） */
function userWordsOf(details: unknown): UserWord[] {
  const raw = recordOf(details).userWords;
  if (!Array.isArray(raw)) return [];
  const out: UserWord[] = [];
  for (const w of raw) {
    const r = recordOf(w);
    if (str(r.label) && str(r.text)) out.push({ label: str(r.label), text: str(r.text) });
  }
  return out;
}

/** 稍后回答帧首个文本块之后的成对 "[LABEL]"/原文块（user-words.js readUserWordBlocks 同构） */
function readUserWordBlocks(blocks: WirePart[]): UserWord[] | null {
  const texts = blocks.flatMap((b) => (b.type === "text" ? [str(b.text)] : []));
  if (texts.length % 2 !== 0) return null;
  const words: UserWord[] = [];
  for (let i = 0; i < texts.length; i += 2) {
    const label = /^\[(.+)\]$/s.exec(texts[i] ?? "")?.[1];
    const text = texts[i + 1];
    if (label === undefined || text === undefined) return null;
    words.push({ label, text });
  }
  return words;
}

interface LaterAnswer {
  /** 帧首行之后的回答正文 */
  body: string;
  words: UserWord[];
}

/** 在条目里找非阻塞型提问的稍后回答用户消息（帧前缀按 requestId 精确匹配） */
export function findLaterAnswer(entries: readonly WireEntry[], requestId: string): LaterAnswer | null {
  const prefix = `${ANSWER_FRAME_PREFIX}${requestId}]`;
  for (const e of entries) {
    if (e.type !== "message") continue;
    const msg = e.message as WireMessage | undefined;
    if (!msg || msg.role !== "user") continue;
    // 无自定义文本时整条消息就是帧字符串（WireMessage.content 类型面只有数组，wire 实有字符串）
    const content = msg.content as unknown;
    if (typeof content === "string") {
      if (content.startsWith(prefix)) return { body: content.slice(prefix.length).replace(/^\r?\n/, ""), words: [] };
      continue;
    }
    if (!Array.isArray(content)) continue;
    const first = content[0] as WirePart | undefined;
    if (!first || first.type !== "text") continue;
    const text = str(first.text);
    if (!text.startsWith(prefix)) continue;
    return {
      body: text.slice(prefix.length).replace(/^\r?\n/, ""),
      words: readUserWordBlocks((content as WirePart[]).slice(1)) ?? [],
    };
  }
  return null;
}

/** 非阻塞型提问终态（ask-user:settlement 条目 data.status）；无条目返回 null */
export function findSettlementStatus(entries: readonly WireEntry[], requestId: string): string | null {
  for (const e of entries) {
    if (e.type !== "custom" || e.customType !== SETTLEMENT_TYPE) continue;
    const data = recordOf(e.data);
    if (data.requestId === requestId) return str(data.status) || null;
  }
  return null;
}

/** wire status → 卡状态（comment-submitted 归已回答；pending 由调用方按稍后回答帧改写） */
function statusOf(wire: string): QuestionHistoryStatus {
  switch (wire) {
    case "answered":
    case "comment-submitted":
      return "answered";
    case "timed_out":
      return "timed_out";
    case "cancelled":
      return "cancelled";
    default:
      return "none";
  }
}

/** 把一段回答文本落到题目上：引用则解出自定义文本；否则按 ", " 拆分匹配选项 label；
 *  都不中视为自定义文本 */
function applyAnswer(q: QuestionHistoryItem, body: string, words: UserWord[]): void {
  const resolved = resolveWordReferences(body, words).trim();
  if (!resolved) return;
  // 整值等于某个 label（label 自身可含 ", "）只命中该 label；否则按 ", " 拆分逐个匹配
  const exact = q.options.filter((o) => o.label === resolved).map((o) => o.label);
  if (exact.length > 0) {
    q.selected = exact;
    return;
  }
  const picked = resolved.split(", ");
  const selected = q.options.filter((o) => picked.includes(o.label)).map((o) => o.label);
  if (selected.length > 0) q.selected = selected;
  else q.text = resolved;
}

/** 阻塞型：details.answers 映射到题目（键为题干文本，退回题目 id） */
function applyDetails(questions: QuestionHistoryItem[], details: Record<string, unknown>): string {
  const answers = recordOf(details.answers);
  const words = userWordsOf(details);
  for (const q of questions) {
    const body = answers[q.question] ?? answers[q.id];
    if (typeof body === "string") applyAnswer(q, body, words);
  }
  return str(details.freeText).trim();
}

/** 非阻塞型：稍后回答帧正文按 "header: body" 行映射（"The user responded: x" 为补充说明） */
function applyLater(questions: QuestionHistoryItem[], later: LaterAnswer): string {
  let comment = "";
  for (const line of later.body.split("\n")) {
    const m = /^(.+?): (.*)$/.exec(line);
    if (!m) continue;
    const [, key, raw] = m;
    if (key === "The user responded") {
      comment = resolveWordReferences(raw, later.words).trim();
      continue;
    }
    const q = questions.find((it) => it.header === key);
    if (q) applyAnswer(q, raw, later.words);
  }
  return comment;
}

/** entries 里已有工具结果的提问 toolCallId 集合：这些提问由回看卡承载，questions store 的
 *  瞬态摘要行（resolvedSummaries）对同 id 不再插入，避免流内"提问已回答：…"与卡重复 */
export function settledAskUserIds(entries: readonly WireEntry[]): Set<string> {
  const ids = new Set<string>();
  for (const e of entries) {
    if (e.type !== "message" && e.type !== "message_start" && e.type !== "message_end") continue;
    const msg = e.message as WireMessage | undefined;
    if (msg?.role === "toolResult" && msg.toolName === ASK_USER_TOOL_NAME && typeof msg.toolCallId === "string") {
      ids.add(msg.toolCallId);
    }
  }
  return ids;
}

/** 派生回看卡数据面：args 出题目与选项，toolResult.details（阻塞型）或稍后回答帧（非阻塞型）出答案 */
export function deriveQuestionHistory(args: unknown, entries: readonly WireEntry[] | undefined, toolCallId: string): QuestionHistory {
  const questions = askUserQuestions(args);
  const later = recordOf(args).waitForAnswer === false;
  const result = entries ? findToolResultMessage(entries, toolCallId) : null;
  const details = recordOf(result?.details);
  let status: QuestionHistoryStatus = "none";
  let comment = "";
  if (result) {
    if (later) {
      // 非阻塞型：工具结果只表示已接受，答案与终态另寻
      const frame = entries ? findLaterAnswer(entries, toolCallId) : null;
      if (frame) comment = applyLater(questions, frame);
      const settled = entries ? findSettlementStatus(entries, toolCallId) : null;
      const settledStatus = settled === null ? null : statusOf(settled);
      // 终态已知取终态；否则有回答帧即已回答；仍开着（无终态条目）才是稍后送达；其余无记录
      status =
        settledStatus !== null && settledStatus !== "none"
          ? settledStatus
          : frame
            ? "answered"
            : settledStatus === null
              ? "pending"
              : "none";
    } else {
      status = statusOf(str(details.status));
      comment = applyDetails(questions, details);
    }
  }
  return { status, questions, comment, later, hasResult: result !== null };
}
