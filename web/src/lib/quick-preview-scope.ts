// 跨消息切换的会话范围收集（2026-12-04）：从消息 store 里按聊天列表同一套可见管线（当前分支路径上的
// message 条目 + 流式中的助手消息）扫每条助手回复的文本，识别出的可预览路径按“消息顺序、文内顺序”排成
// 一张表。只看助手回复：用户消息在界面上本来就不做链接，进组也点不到。
// 与 DOM 收集的“本消息”组的差异：markdown 链接 [文字](路径) 的路径在原始文本里被括号切开识别不到，
// 所以本消息组仍以 DOM 为准，会话组只负责跨消息的导航。
// 2026-12-11 起只收已加载的消息，不再为了预览自动往回翻历史（口径：界面只展示最近的数据，任何路径都
// 不把整个会话拉进页面）。尾窗之外还有没加载的更早消息时，预览层按 sessionStateHasOlder 给出提示，
// 不补缺；消息列表自己往回翻页加载了更早的消息后，预览层重收会话组，提示随之消失。
import { filterEntriesToPath } from "@/components/chat/branch-path-data";
import { splitFilePaths } from "@/components/chat/path-detect";
import { resolveFileTarget, type QuickPreviewItem } from "@/lib/file-target";
import type { WireEntry, WireMessage, WirePart } from "@/lib/api";
import { useMessagesStore, type SessionMessages } from "@/stores/messages";

const STREAMING_ENTRY_ID = "__streaming";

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

/** 会话槽是否还有更早条目没加载（尾窗之外）；槽不在（数据未就绪）视为没有 */
export function sessionStateHasOlder(st: SessionMessages | undefined): boolean {
  return st !== undefined && st.hasMore && st.oldestId !== null;
}
