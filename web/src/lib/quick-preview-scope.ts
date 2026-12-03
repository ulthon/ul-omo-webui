// 跨消息切换的会话范围收集（2026-12-04）：从消息 store 里按聊天列表同一套可见管线（当前分支路径上的
// message 条目 + 流式中的助手消息）扫每条助手回复的文本，识别出的可预览路径按“消息顺序、文内顺序”排成
// 一张表。只看助手回复：用户消息在界面上本来就不做链接，进组也点不到。
// 与 DOM 收集的“本消息”组的差异：markdown 链接 [文字](路径) 的路径在原始文本里被括号切开识别不到，
// 所以本消息组仍以 DOM 为准，会话组只负责跨消息的导航。
// 会话只加载了尾窗（TAIL_WINDOW=200 条，工具调用多的会话只覆盖一两个回合）：切到会话范围时按
// “向上翻页”同一条路径（?before= 头插）把更早的消息自动翻完，每落一页刷新一次会话组，计数随之增长。
import { filterEntriesToPath } from "@/components/chat/branch-path-data";
import { splitFilePaths } from "@/components/chat/path-detect";
import { resolveFileTarget, type QuickPreviewItem } from "@/lib/file-target";
import { api, ApiError, type WireEntry, type WireMessage, type WirePart } from "@/lib/api";
import { diag } from "@/lib/diag";
import { useMessagesStore } from "@/stores/messages";

const STREAMING_ENTRY_ID = "__streaming";
/** 自动翻页上限：25 页 × 200 条，再长的会话到此为止（计数不再增长，但已加载的照常切） */
const MAX_EXPAND_PAGES = 25;
const expanding = new Set<string>();

/** 与 message-bubble.isRenderableEntry 同判：带 id 的 message 条目且 role 为字符串 */
function isRenderableEntry(entry: WireEntry): entry is WireEntry & { id: string } {
  if (typeof entry.id !== "string") return false;
  if (entry.type !== "message") return false;
  const msg = entry.message as WireMessage | undefined;
  return Boolean(msg && typeof msg.role === "string");
}

function partsOf(message: WireMessage | null | undefined): WirePart[] {
  const content = message?.content;
  return Array.isArray(content) ? content : [];
}

function pushPaths(parts: WirePart[], entryId: string, project: string | null, out: QuickPreviewItem[]): void {
  for (const part of parts) {
    if (part.type !== "text" || typeof part.text !== "string") continue;
    for (const seg of splitFilePaths(part.text)) {
      if (seg.type !== "path" || seg.info.preview === null) continue;
      const target = resolveFileTarget(seg.value, seg.info.kind, project);
      if (target === null) continue;
      out.push({ target, display: seg.value, preview: seg.info.preview, entryId });
    }
  }
}

/**
 * 会话范围的可预览路径表（当前已加载的消息）。返回 null = 会话数据未就绪（store 里没有该会话）。
 */
export function collectSessionPreviewItems(sessionId: string, project: string | null): QuickPreviewItem[] | null {
  const state = useMessagesStore.getState().bySession[sessionId];
  if (state === undefined) return null;
  const { windowEntries } = filterEntriesToPath(state.entries, state.viewLeafId ?? null, state.leafId ?? null, isRenderableEntry);
  const out: QuickPreviewItem[] = [];
  for (const entry of windowEntries) {
    if (entry.type !== "message" || typeof entry.id !== "string") continue;
    const msg = entry.message as WireMessage | undefined;
    if (msg?.role !== "assistant") continue;
    pushPaths(partsOf(msg), entry.id, project, out);
  }
  pushPaths(partsOf(state.streamingMessage), STREAMING_ENTRY_ID, project, out);
  return out;
}

/** 会话是否还有更早条目没加载（尾窗之外）；未就绪视为没有 */
export function sessionHasOlder(sessionId: string): boolean {
  const st = useMessagesStore.getState().bySession[sessionId];
  return st !== undefined && st.hasMore && st.oldestId !== null;
}

/**
 * 把更早的消息自动翻进 store（与触顶向上翻页同一条路径：?before= 头插、id 去重），每落一页调一次 onPage
 * （调用方借此刷新打开中的会话组）。同一会话同时只跑一轮；失败（含 409 锚失效）就停在已加载的部分。
 */
export async function expandSessionWindow(sessionId: string, onPage: () => void): Promise<void> {
  if (expanding.has(sessionId)) return;
  expanding.add(sessionId);
  try {
    for (let i = 0; i < MAX_EXPAND_PAGES; i++) {
      const st = useMessagesStore.getState().bySession[sessionId];
      if (st === undefined || !st.hasMore || st.oldestId === null) break;
      const page = await api.listMessages(sessionId, { before: st.oldestId });
      useMessagesStore.getState().prependEntries(sessionId, page.entries, {
        hasMore: page.hasMore ?? false,
        oldestId: page.oldestId ?? null,
      });
      onPage();
      if (!(page.hasMore ?? false)) break;
    }
  } catch (err) {
    diag.warn("filePath", "session_expand_failed", {
      sessionId: sessionId.slice(0, 8),
      code: err instanceof ApiError ? err.code : null,
      message: err instanceof Error ? err.message : String(err),
    });
  } finally {
    expanding.delete(sessionId);
  }
}
