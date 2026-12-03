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
import { resolveFileTarget } from "@/lib/file-target";
import { useActiveProject } from "@/stores/sessions";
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

export function FilePathLink({ raw, label }: { raw: string; label?: ReactNode }) {
  const t = useT();
  const project = useActiveProject();
  const requestFileReveal = useUiStore((s) => s.requestFileReveal);
  const openQuickPreview = useUiStore((s) => s.openQuickPreview);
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
  const preview = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const target = resolve();
    if (target && info?.preview) openQuickPreview({ target, display: raw, preview: info.preview });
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
