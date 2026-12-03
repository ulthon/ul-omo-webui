// 聊天里的路径链接（2026-12-01 聊天路径预览；2026-12-02 行为对调）：预览优先——
//   路径文字点击 = 预览（有可预览类型时），后面常显的小图标 = 在文件面板中打开；
//   目录 / 无扩展名没东西可预览，点链接直接进面板。
// 图标按类型分档：媒体（位图/svg/音视频/PDF）与文本（快速查看）都有图标；图标语义统一是“进面板”，
// data-preview-kind 仍记录该路径的预览档位供埋点与测试。
// 渲染期不探测存在（一段回复里多个路径不产生请求风暴），不存在由预览层/面板点击后提示。
// 形态判定见 path-detect.ts；目标归一（绝对路径落在项目内 → 项目内目标）见 lib/file-target.ts。
// 由 markdown.tsx 的管线注入 <file-path> 元素触发；label 供 markdown 链接 [显示文字](路径) 复用。
// 埋点：data-track 走 lib/track 全局监听（filePath.preview / filePath.open-panel，detail = 类型）。
import { FolderOpen } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { detectPath } from "./path-detect";
import { alignGroupIndex, resolveFileTarget, type QuickPreviewGroup, type QuickPreviewItem } from "@/lib/file-target";
import { collectSessionPreviewItems } from "@/lib/quick-preview-scope";
import { useActiveProject, useSessionsStore } from "@/stores/sessions";
import { useUiStore } from "@/stores/ui";
import { useT } from "@/i18n/i18n";

const LINK_CLASS =
  "rounded font-mono text-[0.9em] text-primary underline decoration-dotted underline-offset-2 hover:decoration-solid break-all";
const ICON_CLASS =
  "ml-0.5 inline-flex size-4 translate-y-px items-center justify-center rounded align-baseline text-muted-foreground hover:bg-muted hover:text-foreground";

/** 可预览档位（detectPath.preview）→ 埋点 detail；目录/无扩展名用 target */
function trackDetail(info: ReturnType<typeof detectPath>): string {
  return info?.preview ?? info?.target ?? "unknown";
}

/**
 * 同一条回复内的可预览路径成组（2026-12-03 左右切换）：从当前链接所在的 .md-body 容器里收集所有
 * 带图标的路径（data-file-path-group 且带 data-preview-kind 的按钮），按出现顺序；相对路径在无活跃
 * 项目时解析不出来则跳过。点击的链接本身一定在组里；同一路径在回复里出现多次时按“第几次出现”对号。
 * 返回组与被点链接在组里的游标。
 */
function collectMessageGroup(anchor: HTMLAnchorElement, messageId: string | null, project: string | null): QuickPreviewGroup {
  const scope = anchor.closest(".md-body");
  const groups: Element[] = scope ? Array.from(scope.querySelectorAll("[data-file-path-group]")) : anchor.parentElement ? [anchor.parentElement] : [];
  const items: QuickPreviewItem[] = [];
  let index = 0;
  for (const g of groups) {
    const a = g.querySelector<HTMLAnchorElement>("[data-testid='file-path-link']");
    const kind = g.querySelector("[data-preview-kind]")?.getAttribute("data-preview-kind") as QuickPreviewItem["preview"] | null;
    const rawPath = a?.getAttribute("data-file-path");
    // 注意是 undefined（querySelector 无命中），不是 null；目录/无扩展名的组没有图标按钮，不进切换组
    if (!a || !rawPath || !kind) continue;
    const detected = detectPath(rawPath);
    const target = resolveFileTarget(rawPath, detected?.kind ?? "absolute", project);
    if (target === null) continue;
    if (g.contains(anchor)) index = items.length;
    items.push({ target, display: rawPath, preview: kind, ...(messageId === null ? {} : { entryId: messageId }) });
  }
  return { items, index };
}

/** 会话范围组：按被点链接所属消息条目（列表行 data-entry-key）与“同路径第几次出现”在全表里对号 */
function collectSessionGroup(sessionId: string, messageId: string | null, message: QuickPreviewGroup, index: number, project: string | null): QuickPreviewGroup | null {
  if (messageId === null) return null;
  const items = collectSessionPreviewItems(sessionId, project);
  if (items === null) return null;
  const current = message.items[index] ?? null;
  if (current === null) return { items, index: 0 };
  const occurrence = message.items.slice(0, index).filter((it) => it.display === current.display).length;
  const inMessage = items.map((it, i) => ({ it, i })).filter(({ it }) => it.entryId === messageId && it.display === current.display);
  const hit = inMessage[occurrence];
  return { items, index: hit ? hit.i : alignGroupIndex({ items, index: 0 }, current, 0) };
}

export function FilePathLink({ raw, label }: { raw: string; label?: ReactNode }) {
  const t = useT();
  const project = useActiveProject();
  const sessionId = useSessionsStore((s) => s.selectedId);
  const requestFileReveal = useUiStore((s) => s.requestFileReveal);
  const openQuickPreviewGroups = useUiStore((s) => s.openQuickPreviewGroups);
  const showToast = useUiStore((s) => s.showToast);
  const info = detectPath(raw);

  const resolve = () => {
    const target = resolveFileTarget(raw, info?.kind ?? "absolute", project);
    if (target === null) showToast(t("filePath.link.noProject"), "error");
    return target;
  };
  const openInPanel = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const target = resolve();
    if (target) requestFileReveal(target);
  };
  const preview = (e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const anchor = e.currentTarget;
    // 所属消息条目 id（消息列表行 data-entry-key）；预览层里的 markdown 等不在列表里的没有，只开本消息组。
    // 本消息组也带 entryId：切到会话范围时同一路径在别的回复里也出现过，靠它对号
    const messageId = anchor.closest("[data-entry-key]")?.getAttribute("data-entry-key") ?? null;
    const message = collectMessageGroup(anchor, messageId, project);
    if (message.items.length === 0) return;
    const session = sessionId === null ? null : collectSessionGroup(sessionId, messageId, message, message.index, project);
    openQuickPreviewGroups(message, session, sessionId === null || session === null ? undefined : { sessionId, project });
  };

  if (info === null) {
    return (
      <code className="rounded-md bg-muted px-1 py-0.5 font-mono text-[0.85em]">{label ?? raw}</code>
    );
  }
  const detail = trackDetail(info);
  const previewable = info.preview !== null;
  const linkTitle = info.preview === "text" ? t("filePath.link.quickView") : t("filePath.link.preview");
  return (
    <span data-file-path-group className="inline">
      <a
        href="#"
        onClick={previewable ? preview : openInPanel}
        title={previewable ? linkTitle : t("filePath.link.open")}
        data-file-path={raw}
        data-testid="file-path-link"
        data-track={previewable ? "filePath.preview" : "filePath.open-panel"}
        data-track-detail={detail}
        className={LINK_CLASS}
      >
        {label ?? raw}
      </a>
      {previewable && (
        <button
          type="button"
          onClick={openInPanel}
          aria-label={`${t("filePath.link.open")}: ${raw}`}
          title={`${t("filePath.link.open")}: ${raw}`}
          data-testid="file-path-open-panel"
          data-preview-kind={info.preview}
          data-track="filePath.open-panel"
          data-track-detail={detail}
          className={ICON_CLASS}
        >
          <FolderOpen className="size-3.5" />
        </button>
      )}
    </span>
  );
}
