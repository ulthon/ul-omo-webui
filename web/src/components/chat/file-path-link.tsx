// 聊天里的路径链接（2026-12-01 聊天路径预览）：路径文字本身是链接（点击 → ui store
// requestFileReveal → 右栏切 files 页签并定位到文件），后面常显一个小图标——媒体类型
// （位图/svg/音视频/PDF）眼睛 = 预览，其他有扩展名 = 快速查看；目录/无扩展名不追加图标。
// 渲染期不探测存在（一段回复里多个路径不产生请求风暴），不存在由面板/预览层点击后提示。
// 形态判定见 path-detect.ts；目标归一（绝对路径落在项目内 → 项目内目标）见 lib/file-target.ts。
// 由 markdown.tsx 的管线注入 <file-path> 元素触发；label 供 markdown 链接 [显示文字](路径) 复用。
import { Eye, FileSearch } from "lucide-react";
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
  const onOpen = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const target = resolve();
    if (target) requestFileReveal(target);
  };
  const onPreview = (e: MouseEvent) => {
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
  const iconLabel = info.preview === "text" ? t("filePath.link.quickView") : t("filePath.link.preview");
  return (
    <span data-file-path-group className="inline">
      <a
        href="#"
        onClick={onOpen}
        title={t("filePath.link.open")}
        data-file-path={raw}
        data-testid="file-path-link"
        className={LINK_CLASS}
      >
        {label ?? raw}
      </a>
      {info.preview !== null && (
        <button
          type="button"
          onClick={onPreview}
          aria-label={`${iconLabel}: ${raw}`}
          title={`${iconLabel}: ${raw}`}
          data-testid="file-path-preview"
          data-preview-kind={info.preview}
          className={ICON_CLASS}
        >
          {info.preview === "text" ? <FileSearch className="size-3.5" /> : <Eye className="size-3.5" />}
        </button>
      )}
    </span>
  );
}
