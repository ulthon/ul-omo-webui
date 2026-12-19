// 工具卡片头部的路径接入预览（2026-12-18）：read/write/edit/multi_edit/ls 的 path 参数渲染成可点 + 悬停小窗，
// 行为与聊天路径链接一致（先 stat：文件开预览、目录定位到文件面板、不存在就地提示）。
// 卡片头整行是展开/折叠 <button>，不能嵌 button/a，这里用 span role=link；点击与 Enter 都 stopPropagation，
// 不触发折叠。形态判定用 detectLoosePath（工具参数本身就是路径，单段 package.json 等也认）。
import { useMemo, type KeyboardEvent } from "react";
import { detectLoosePath } from "./path-detect";
import { PathHoverCard } from "./path-hover-card";
import { resolveFileTarget } from "@/lib/file-target";
import { openPathTarget } from "@/lib/path-open";
import { useActiveProject, useSessionsStore } from "@/stores/sessions";
import { useUiStore } from "@/stores/ui";
import { useViewedPath } from "@/stores/preview-history";
import { useT } from "@/i18n/i18n";

const LINK_CLASS = "rounded text-primary underline decoration-dotted underline-offset-2 hover:decoration-solid";

export function ToolPathLink({ path }: { path: string }) {
  const t = useT();
  const project = useActiveProject();
  const sessionId = useSessionsStore((s) => s.selectedId);
  const requestFileReveal = useUiStore((s) => s.requestFileReveal);
  const openQuickPreview = useUiStore((s) => s.openQuickPreview);
  const showToast = useUiStore((s) => s.showToast);
  // info / target 按原始输入记忆：流式期间卡片逐 token 重渲染，悬停小窗的 effect 靠 target 身份判断是否重拉
  const info = useMemo(() => detectLoosePath(path), [path]);
  const kind = info?.kind ?? null;
  const target = useMemo(() => (kind === null ? null : resolveFileTarget(path, kind, project)), [path, kind, project]);
  const viewed = useViewedPath(sessionId, target);
  const open = () => {
    if (info === null) return;
    void openPathTarget(path, info, project, {
      onFile: (fileTarget, preview) =>
        openQuickPreview({ target: fileTarget, display: path, preview }, 0, sessionId === null ? undefined : { sessionId, project }),
      onDirectory: (dirTarget) => requestFileReveal(dirTarget),
      onMissing: () => showToast(t("filePath.preview.notFound", { path }), "error"),
      onUnresolvable: () => showToast(t("filePath.link.noProject"), "error"),
    });
  };
  // Enter 激活；Space 也拦住（不激活）：焦点在路径上按空格会冒泡到卡片头的折叠按钮
  const onKeyDown = (e: KeyboardEvent<HTMLSpanElement>) => {
    if (e.key === " ") {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key !== "Enter") return;
    e.preventDefault();
    e.stopPropagation();
    open();
  };
  return (
    <PathHoverCard target={target} display={path} preview={info?.preview ?? null} onOpen={open}>
      <span
        role="link"
        tabIndex={0}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          open();
        }}
        onKeyDown={onKeyDown}
        title={info?.preview ? t("filePath.link.preview") : t("filePath.link.open")}
        data-testid="tool-card-path"
        data-file-path={path}
        data-viewed={viewed ? "1" : undefined}
        className={viewed ? `${LINK_CLASS} bg-primary/10` : LINK_CLASS}
      >
        {path}
      </span>
    </PathHoverCard>
  );
}
