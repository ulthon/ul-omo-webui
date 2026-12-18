// /compact 执行与刷新协调（docs08-r5 任务 8）。composer 与斜杠命令下拉共用：
// 直调压缩端点 → 游标增量刷新消息 → 广播 usage 刷新（水位环/状态条重拉权威快照）。
// 错误仅留痕后原样上抛（ApiError），由调用方行内/toast 明示——失败保留输入语义在
// 调用方落地。
import { fmtInt, t, type MessageKey } from "@/i18n/i18n";
import { ApiError, api } from "@/lib/api";
import { diag } from "@/lib/diag";
import { COMPACTING_FALLBACK_MS, useMessagesStore } from "@/stores/messages";
import type { CompactReceipt } from "@/lib/api";

/** usage 刷新订阅（模块级轻量事件：压缩等非回合路径改变水位时广播） */
type UsageRefreshListener = () => void;
const usageListeners = new Set<UsageRefreshListener>();

export function onUsageRefresh(listener: UsageRefreshListener): () => void {
  usageListeners.add(listener);
  return () => {
    usageListeners.delete(listener);
  };
}

/** 广播 usage 刷新（docs08-r6 任务 18 ②）：手动压缩回执之外的第二发射点——
 *  compaction_end SSE 事件驱动（504 超时路径引擎侧仍在后台压缩，事件到达即重拉
 *  权威快照，水位环/状态条自动更新）；与 runCompact 成功路径共用同一订阅面。 */
export function broadcastUsageRefresh(): void {
  for (const listener of usageListeners) listener();
}

/** 压缩进行中文案键（2026-12 压缩界面）：按 compaction_start 的 reason 区分，与命令行版
 *  CompactionStatusIndicator 的分工一致——overflow / pre_prompt / threshold 各有说法，
 *  manual 与 extension 共用通用说法；未知或缺席回落通用文案。列表尾部的进行行与自动压缩
 *  轻提示共用，同屏不会出现两种说法。 */
export function compactingTextKey(reason: string | null): MessageKey {
  switch (reason) {
    case "overflow":
      return "chat.compact.ongoingOverflow";
    case "threshold":
      return "chat.compact.ongoingThreshold";
    case "pre_prompt":
      return "chat.compact.ongoingPrePrompt";
    default:
      return "chat.compact.ongoing";
  }
}

/** 等结束帧的上限：与状态仓进行态兜底同宽再加余量——到期进行行自行撤下，这里必须
 *  跟着放开输入框的锁，不能无限期等一帧不会来的结束 */
export const COMPACT_END_WAIT_MS = COMPACTING_FALLBACK_MS + 5_000;

/** 压缩起止帧登记（2026-12-14 手动压缩交互）：event-dispatch 在 compaction_start/end
 *  帧处各记一笔，runCompact 在接口到期后靠它等自己那次压缩的结束帧。结束帧不带前后
 *  水位。引擎的会话事件以 result 对象表示压完、以 errorMessage 带失败原因；另一形态的
 *  事件用 status=completed/declined/failed 与 error，两种都认。 */
export interface CompactionNote {
  phase: "start" | "end";
  at: number;
  reason: string | null;
  completed: boolean;
  error: string | null;
  entryId: string | null;
}

const compactionNotes = new Map<string, CompactionNote[]>();
type CompactionNoteListener = (note: CompactionNote) => void;
const compactionNoteListeners = new Map<string, Set<CompactionNoteListener>>();

export function noteCompactionFrame(
  sessionId: string,
  phase: CompactionNote["phase"],
  frame: object,
): void {
  const { reason, status, error, errorMessage, result, entryId } = frame as {
    reason?: unknown;
    status?: unknown;
    error?: unknown;
    errorMessage?: unknown;
    result?: unknown;
    entryId?: unknown;
  };
  const text = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
  const errObj = error as { message?: unknown } | undefined;
  const note: CompactionNote = {
    phase,
    at: Date.now(),
    reason: text(reason),
    completed: (result !== null && typeof result === "object") || status === "completed",
    error:
      text(errorMessage) ??
      text(error) ??
      (errObj !== null && typeof errObj === "object" ? text(errObj.message) : null),
    entryId: text(entryId),
  };
  const log = compactionNotes.get(sessionId) ?? [];
  log.push(note);
  if (log.length > 16) log.splice(0, log.length - 16);
  compactionNotes.set(sessionId, log);
  const listeners = compactionNoteListeners.get(sessionId);
  if (listeners) for (const listener of [...listeners]) listener(note);
}

/** 请求之后自己那次压缩的结束帧：先见到 reason=manual 的开始帧，其后的第一帧结束才算；
 *  期间别的压缩（自动触发）的起止不计入。结束帧先于接口到期到达（压得比 10 秒略快）
 *  时登记已在此处，直接命中。 */
function manualEndSince(notes: CompactionNote[] | undefined, since: number): CompactionNote | null {
  if (!notes) return null;
  let armed = false;
  for (const note of notes) {
    if (note.at < since) continue;
    if (note.phase === "start") armed = note.reason === "manual";
    else if (armed) return note;
  }
  return null;
}

function waitManualCompactionEnd(sessionId: string, since: number): Promise<CompactionNote | null> {
  const hit = manualEndSince(compactionNotes.get(sessionId), since);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve) => {
    const listeners = compactionNoteListeners.get(sessionId) ?? new Set<CompactionNoteListener>();
    compactionNoteListeners.set(sessionId, listeners);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (note: CompactionNote | null) => {
      if (timer !== undefined) clearTimeout(timer);
      listeners.delete(onNote);
      if (listeners.size === 0) compactionNoteListeners.delete(sessionId);
      resolve(note);
    };
    const onNote: CompactionNoteListener = (note) => {
      if (note.phase !== "end") return;
      const found = manualEndSince(compactionNotes.get(sessionId), since);
      if (found) settle(found);
    };
    listeners.add(onNote);
    timer = setTimeout(() => settle(null), COMPACT_END_WAIT_MS);
    // bun 单测环境不挂住进程退出（同状态仓兜底定时器模式）
    (timer as unknown as { unref?: () => void }).unref?.();
  });
}

/** 压缩结果里完成提示要用的数：前后水位。接口回执带全；结束帧路径现取，压缩前水位
 *  依赖会话里的压缩记录条目，可能缺。 */
export type CompactOutcome = Partial<Pick<CompactReceipt, "tokensBefore" | "tokensAfter" | "usage">>;

/** 结束帧路径取数：压缩前水位取会话里的压缩记录条目（结束帧 entryId 指向，条目还没
 *  到时取最近一条压缩记录），压缩后取用量快照。取不到只少一个数，不算失败 */
async function outcomeFromEnd(sessionId: string, end: CompactionNote): Promise<CompactOutcome> {
  const entries = useMessagesStore.getState().bySession[sessionId]?.entries ?? [];
  const records = entries.filter((entry) => entry.type === "compaction");
  const record =
    (end.entryId !== null ? records.find((entry) => entry.id === end.entryId) : undefined) ?? records.at(-1);
  const tokensBefore =
    record !== undefined && typeof record.tokensBefore === "number" ? record.tokensBefore : undefined;
  try {
    const { usage } = await api.getUsage(sessionId);
    return { tokensBefore, tokensAfter: usage.contextUsage?.tokens, usage };
  } catch {
    return { tokensBefore };
  }
}

/** 结束帧路径的失败文案：引擎的 errorMessage 是一段英文（「… Cause: Nothing to compact
 *  (session too small)」），原因对得上已有词条的走词条——与接口在 10 秒内返回 409 时的提示
 *  一致；其余原样带出，没给原因用兜底文案 */
function compactFailureMessage(error: string | null): string {
  if (error === null) return t("chat.compact.notCompleted");
  if (/Nothing to compact/i.test(error)) return t("errors.nothingToCompact");
  if (/Already compacted/i.test(error)) return t("errors.alreadyCompacted");
  return t("chat.compact.failed", { error });
}

/**
 * 执行压缩并刷新消息/usage，压完才返回（null=结束帧等到上限也没来，不提示）。
 * 接口 10 秒到期（504 compact_timeout）不算失败：引擎仍在压缩，改等结束帧，期间界面
 * 锁着、列表尾部有进行行。结束帧状态不是 completed（失败或被拒）才按失败上抛。
 * 消息刷新走游标增量（compaction 条目非 message 形态，渲染层只出标记块；条目集与
 * 引擎状态保持一致）；usage 广播给订阅面（context-ring / status-bar）重拉权威快照。
 */
export async function runCompact(sessionId: string): Promise<CompactOutcome | null> {
  // 手动压缩链路留痕（2026-11-28）：request 记用户动作时刻；result 记结果——成功带前后
  // 水位与耗时，失败带 HTTP 状态与业务码（409 already_processing=回合进行中被拒等）。
  // 与服务端 [compact] settled 及 fe.run 的 compaction 帧对照，即「前台操作 → 后台结果
  // → 界面是否收到帧」全链。
  const startedAt = Date.now();
  diag.info("compact", "request", { session: sessionId.slice(0, 8) });
  let outcome: CompactOutcome | null = null;
  let end: CompactionNote | null = null;
  try {
    const receipt = await api.compactSession(sessionId);
    outcome = { tokensBefore: receipt.tokensBefore, tokensAfter: receipt.tokensAfter, usage: receipt.usage };
  } catch (err) {
    if (!(err instanceof ApiError && err.code === "compact_timeout")) {
      diag.warn("compact", "result", {
        session: sessionId.slice(0, 8),
        ok: false,
        ms: Date.now() - startedAt,
        ...(err instanceof ApiError ? { status: err.status, code: err.code } : {}),
      });
      throw err;
    }
    diag.info("compact", "wait", { session: sessionId.slice(0, 8) });
    end = await waitManualCompactionEnd(sessionId, startedAt);
    if (end === null) {
      diag.warn("compact", "result", {
        session: sessionId.slice(0, 8),
        ok: false,
        code: "end_frame_missing",
        ms: Date.now() - startedAt,
      });
      return null;
    }
    if (!end.completed) {
      diag.warn("compact", "result", {
        session: sessionId.slice(0, 8),
        ok: false,
        code: "compact_not_completed",
        error: end.error ?? undefined,
        ms: Date.now() - startedAt,
      });
      throw new ApiError(502, "compact_not_completed", compactFailureMessage(end.error));
    }
  }
  const cur = useMessagesStore.getState().bySession[sessionId];
  const cursor = cur?.loaded ? (cur.cursor ?? undefined) : undefined;
  try {
    // B2（2026-12-17）：无游标时的整替走路径模式，压缩改写文件后仍按叶取段
    const page = await api.listMessages(sessionId, cursor ? { cursor } : { path: true });
    const store = useMessagesStore.getState();
    if (cursor) {
      store.appendEntries(sessionId, page.entries);
      store.setCursor(sessionId, page.cursor);
    } else {
      store.setEntries(sessionId, page.entries, page.cursor, page.leafId, {
        hasMore: page.hasMore ?? false,
        siblings: page.siblings,
        oldestId: page.oldestId ?? null,
      });
    }
  } catch {
    // 消息刷新失败不阻塞压缩成功反馈（下次打开会话/触顶增量自然对齐）
  }
  // 结束帧路径的数等上面的增量落地后再取（压缩记录条目多数已随 entry_appended 到位，
  // 帧丢失时靠这次增量补上）
  if (end !== null) outcome = await outcomeFromEnd(sessionId, end);
  diag.info("compact", "result", {
    session: sessionId.slice(0, 8),
    ok: true,
    ms: Date.now() - startedAt,
    before: outcome?.tokensBefore,
    after: outcome?.tokensAfter ?? outcome?.usage?.contextUsage?.tokens,
  });
  broadcastUsageRefresh();
  return outcome;
}

/** 压缩结果 toast 词条（{key, vars} 纯数据，由组件侧 t() 渲染，任务10同模式） */
export interface CompactToast {
  key: MessageKey;
  vars: Record<string, unknown>;
}

/** 压缩结果 toast 词条：压缩前后水位对比（tokensAfter 缺省时用压缩后 usage 快照；
 *  压缩前水位也缺时只报结果） */
export function compactToastText(outcome: CompactOutcome): CompactToast {
  if (outcome.tokensBefore === undefined) return { key: "chat.compact.donePlain", vars: {} };
  // fmtInt 显式按当前 locale 千分位（任务12）：不用无参 toLocaleString() 依赖宿主环境
  const before = fmtInt(outcome.tokensBefore);
  const after = outcome.tokensAfter ?? outcome.usage?.contextUsage?.tokens;
  return after !== undefined
    ? { key: "chat.compact.done", vars: { before, after: fmtInt(after) } }
    : { key: "chat.compact.doneBefore", vars: { before } };
}
