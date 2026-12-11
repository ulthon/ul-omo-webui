// /compact 执行与刷新协调（docs08-r5 任务 8）。composer 与斜杠命令下拉共用：
// 直调压缩端点 → 游标增量刷新消息 → 广播 usage 刷新（水位环/状态条重拉权威快照）。
// 错误仅留痕后原样上抛（ApiError），由调用方行内/toast 明示——失败保留输入语义在
// 调用方落地。
import { fmtInt, type MessageKey } from "@/i18n/i18n";
import { ApiError, api } from "@/lib/api";
import { diag } from "@/lib/diag";
import { useMessagesStore } from "@/stores/messages";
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

/**
 * 执行压缩并刷新消息/usage。消息刷新走游标增量（compaction 条目非 message 形态，
 * 渲染层过滤后列表视觉零变化；条目集与引擎状态保持一致）；usage 广播给订阅面
 * （context-ring / status-bar）重拉权威快照，水位环即时反映压缩效果。
 */
export async function runCompact(sessionId: string): Promise<CompactReceipt> {
  // 手动压缩链路留痕（2026-11-28）：request 记用户动作时刻；result 记服务端回执——成功
  // 带前后水位与耗时，失败带 HTTP 状态与业务码（409 already_processing=回合进行中被拒、
  // 504 compact_timeout=HTTP 期限先到、后台仍在压缩）。与服务端 [compact] settled 及
  // fe.run 的 compaction 帧对照，即「前台操作 → 后台结果 → 界面是否收到帧」全链。
  const startedAt = Date.now();
  diag.info("compact", "request", { session: sessionId.slice(0, 8) });
  let receipt: CompactReceipt;
  try {
    receipt = await api.compactSession(sessionId);
  } catch (err) {
    diag.warn("compact", "result", {
      session: sessionId.slice(0, 8),
      ok: false,
      ms: Date.now() - startedAt,
      ...(err instanceof ApiError ? { status: err.status, code: err.code } : {}),
    });
    throw err;
  }
  diag.info("compact", "result", {
    session: sessionId.slice(0, 8),
    ok: true,
    ms: Date.now() - startedAt,
    before: receipt.tokensBefore,
    after: receipt.tokensAfter ?? receipt.usage.contextUsage?.tokens,
  });
  const cur = useMessagesStore.getState().bySession[sessionId];
  const cursor = cur?.loaded ? (cur.cursor ?? undefined) : undefined;
  try {
    const page = await api.listMessages(sessionId, cursor ? { cursor } : undefined);
    const store = useMessagesStore.getState();
    if (cursor) {
      store.appendEntries(sessionId, page.entries);
      store.setCursor(sessionId, page.cursor);
    } else {
      store.setEntries(sessionId, page.entries, page.cursor, page.leafId, {
        hasMore: page.hasMore ?? false,
        oldestId: page.oldestId ?? null,
      });
    }
  } catch {
    // 消息刷新失败不阻塞压缩成功反馈（下次打开会话/触顶增量自然对齐）
  }
  broadcastUsageRefresh();
  return receipt;
}

/** 压缩结果 toast 词条（{key, vars} 纯数据，由组件侧 t() 渲染，任务10同模式） */
export interface CompactToast {
  key: MessageKey;
  vars: Record<string, unknown>;
}

/** 压缩结果 toast 词条：压缩前后水位对比（tokensAfter 缺省时用压缩后 usage 快照） */
export function compactToastText(receipt: CompactReceipt): CompactToast {
  const after = receipt.tokensAfter ?? receipt.usage.contextUsage?.tokens;
  // fmtInt 显式按当前 locale 千分位（任务12）：不用无参 toLocaleString() 依赖宿主环境
  const before = fmtInt(receipt.tokensBefore);
  return after !== undefined
    ? { key: "chat.compact.done", vars: { before, after: fmtInt(after) } }
    : { key: "chat.compact.doneBefore", vars: { before } };
}
