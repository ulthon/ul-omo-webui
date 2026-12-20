// 跨消息切换的会话范围收集（2026-12-04）：从消息 store 里按聊天列表同一套可见管线（当前分支路径上的
// message 条目 + 流式中的助手消息）扫每条助手回复的文本，识别出的可预览路径按“消息顺序、文内顺序”排成
// 一张表。只看助手回复：用户消息在界面上本来就不做链接，进组也点不到。
// 与 DOM 收集的“本消息”组的差异：markdown 链接 [文字](路径) 的路径在原始文本里被括号切开识别不到，
// 所以本消息组仍以 DOM 为准，会话组只负责跨消息的导航。
// 2026-12-11 起只收已加载的消息，不再为了预览自动往回翻历史（口径：界面只展示最近的数据，任何路径都
// 不把整个会话拉进页面）。尾窗之外还有没加载的更早消息时，预览层按 sessionStateHasOlder 给出提示，
// 不补缺；消息列表自己往回翻页加载了更早的消息后，预览层重收会话组，提示随之消失。
// 2026-12-18 增补 collectSessionLinks：右栏「文件」页签顶部的路径列表用的全量表——助手正文里的全部路径
// （含目录 / 无扩展名的）+ read/write/edit/multi_edit/ls 工具卡片上的路径；collectSessionPreviewItems
// 退化为它的一张过滤视图（正文 + 可预览），行为不变。
import { filterEntriesToPath } from "@/components/chat/branch-path-data";
import { detectLoosePath, splitFilePaths, type DetectedPath, type PathPreview } from "@/components/chat/path-detect";
import { pathArgOf } from "@/components/chat/tool-card-data";
import { resolveFileTarget, targetKeyOf, type FileTarget, type QuickPreviewItem } from "@/lib/file-target";
import type { WireEntry, WireMessage, WirePart } from "@/lib/api";
import { useMessagesStore, type SessionMessages } from "@/stores/messages";

const STREAMING_ENTRY_ID = "__streaming";

/** 右栏路径列表的一条：来源 source 为 "text"（助手正文）或工具名；shape 是字面形态（file / directory / unknown） */
export interface SessionPathLink {
  target: FileTarget;
  display: string;
  preview: PathPreview | null;
  shape: DetectedPath["target"];
  entryId: string;
  source: string;
}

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

/** 正文路径：所有能识别的路径段（含目录 / 无扩展名，它们没预览档位但能定位） */
function pushTextPaths(parts: WirePart[], entryId: string, project: string | null, out: SessionPathLink[]): void {
  for (const part of parts) {
    if (part.type !== "text" || typeof part.text !== "string") continue;
    for (const seg of splitFilePaths(part.text)) {
      if (seg.type !== "path") continue;
      const target = resolveFileTarget(seg.value, seg.info.kind, project);
      if (target === null) continue;
      out.push({ target, display: seg.value, preview: seg.info.preview, shape: seg.info.target, entryId, source: "text" });
    }
  }
}

/** 工具卡片路径：read/write/edit/multi_edit/ls 的 path 参数（宽松形态判定：参数本身就是路径） */
function pushToolPaths(parts: WirePart[], entryId: string, project: string | null, out: SessionPathLink[]): void {
  for (const part of parts) {
    if (part.type !== "toolCall") continue;
    const raw = pathArgOf(String(part.name ?? ""), part.arguments);
    if (raw === null) continue;
    const info = detectLoosePath(raw);
    if (info === null) continue;
    const target = resolveFileTarget(raw, info.kind, project);
    if (target === null) continue;
    out.push({ target, display: raw, preview: info.preview, shape: info.target, entryId, source: String(part.name) });
  }
}

function pushAll(parts: WirePart[], entryId: string, project: string | null, out: SessionPathLink[]): void {
  pushTextPaths(parts, entryId, project, out);
  pushToolPaths(parts, entryId, project, out);
}

/** 当前分支路径上已定格条目里的路径（不含流式消息）——右栏列表按 entries 引用做记忆 */
export function collectStoredLinks(
  entries: WireEntry[],
  viewLeafId: string | null,
  leafId: string | null,
  project: string | null,
): SessionPathLink[] {
  const { windowEntries } = filterEntriesToPath(entries, viewLeafId, leafId, isRenderableEntry);
  const out: SessionPathLink[] = [];
  for (const entry of windowEntries) {
    if (entry.type !== "message" || typeof entry.id !== "string") continue;
    const msg = entry.message as WireMessage | undefined;
    if (msg?.role !== "assistant") continue;
    pushAll(partsOf(msg), entry.id, project, out);
  }
  return out;
}

/** 流式中的助手消息里的路径 */
export function collectStreamingLinks(streaming: WireMessage | null, project: string | null): SessionPathLink[] {
  const out: SessionPathLink[] = [];
  pushAll(partsOf(streaming), STREAMING_ENTRY_ID, project, out);
  return out;
}

/**
 * 会话里已加载的全部路径表（当前分支 + 流式）。返回 null = 会话数据未就绪（store 里没有该会话）。
 */
export function collectSessionLinks(sessionId: string, project: string | null): SessionPathLink[] | null {
  const state = useMessagesStore.getState().bySession[sessionId];
  if (state === undefined) return null;
  const out = collectStoredLinks(state.entries, state.viewLeafId ?? null, state.leafId ?? null, project);
  out.push(...collectStreamingLinks(state.streamingMessage, project));
  return out;
}

/** 去重：同一路径（目标身份）只保留第一次出现 */
export function dedupeLinks(links: readonly SessionPathLink[]): SessionPathLink[] {
  const seen = new Set<string>();
  return links.filter((l) => {
    const key = targetKeyOf(l.target);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 会话范围的可预览路径表（当前已加载的消息；正文来源 + 可预览档位）。返回 null = 会话数据未就绪。
 */
export function collectSessionPreviewItems(sessionId: string, project: string | null): QuickPreviewItem[] | null {
  const links = collectSessionLinks(sessionId, project);
  if (links === null) return null;
  const out: QuickPreviewItem[] = [];
  for (const l of links) {
    if (l.source !== "text" || l.preview === null) continue;
    out.push({ target: l.target, display: l.display, preview: l.preview, entryId: l.entryId });
  }
  return out;
}

/**
 * 消息列表打开（正文链接 / 工具卡片路径）的“整个会话”序列（2026-12-20 用户定稿）：按消息出现顺序，
 * 每出现一次算一条，不去重（切范围时按“哪条消息 + 哪段路径文字”对号，预览不会跳）。非目录，带来源。
 * 返回 null = 会话数据未就绪。
 */
export function buildSessionSequence(sessionId: string, project: string | null): QuickPreviewItem[] | null {
  const links = collectSessionLinks(sessionId, project);
  if (links === null) return null;
  return links
    .filter((l) => l.shape !== "directory")
    .map((l) => ({ target: l.target, display: l.display, preview: l.preview ?? "text", entryId: l.entryId, source: l.source }));
}

/**
 * 右栏路径列表 / 上次看到打开预览框时的序列（2026-12-19）：非目录条目带来源，先按“只看正文”过滤再按
 * “去重”折叠，与列表当前显示一致（预览框照搬面板数据）。返回 null = 会话数据未就绪。
 */
export function buildSessionPreviewGroup(
  sessionId: string,
  project: string | null,
  prefs: { dedupe: boolean; textOnly: boolean },
): QuickPreviewItem[] | null {
  const links = collectSessionLinks(sessionId, project);
  if (links === null) return null;
  const scoped = links.filter((l) => l.shape !== "directory");
  const filtered = prefs.textOnly ? scoped.filter((l) => l.source === "text") : scoped;
  const ordered = prefs.dedupe ? dedupeLinks(filtered) : filtered;
  return ordered.map((l) => ({ target: l.target, display: l.display, preview: l.preview ?? "text", entryId: l.entryId, source: l.source }));
}

/** 会话槽是否还有更早条目没加载（尾窗之外）；槽不在（数据未就绪）视为没有 */
export function sessionStateHasOlder(st: SessionMessages | undefined): boolean {
  return st !== undefined && st.hasMore && st.oldestId !== null;
}
