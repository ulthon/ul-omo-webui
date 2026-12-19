// 工具卡片头部的路径接入预览（2026-12-18）：read/write/edit/multi_edit/ls 的 path 参数渲染成可点 + 悬停小窗，
// 行为与聊天路径链接一致（先 stat：文件开预览、目录定位到文件面板、不存在就地提示）。
// 卡片头整行是展开/折叠 <button>，不能嵌 button/a，这里用 span role=link；点击与 Enter 都 stopPropagation，
// 不触发折叠。形态判定用 detectLoosePath（工具参数本身就是路径，单段 package.json 等也认）。
import { useMemo, type KeyboardEvent, type MouseEvent } from "react";
import { detectLoosePath } from "./path-detect";
import { PathHoverCard } from "./path-hover-card";
import { buildSessionPreviewGroup } from "@/lib/quick-preview-scope";
import { resolveFileTarget, targetKeyOf, type QuickPreviewItem } from "@/lib/file-target";
import { openPathTarget } from "@/lib/path-open";
import { usePreviewHistoryStore, useViewedPath } from "@/stores/preview-history";
import { useActiveProject, useSessionsStore } from "@/stores/sessions";
import { useUiStore } from "@/stores/ui";
import { useT } from "@/i18n/i18n";

const LINK_CLASS = "rounded text-primary underline decoration-dotted underline-offset-2 hover:decoration-solid";

export function ToolPathLink({ path, name }: { path: string; name?: string }) {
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
  const open = (anchor: HTMLElement | null) => {
    if (info === null) return;
    void openPathTarget(path, info, project, {
      onFile: (fileTarget, preview) => {
        // 整表打开（2026-12-19）：与右栏列表同一组（同样的去重 / 只看正文），点哪里游标落哪里；表里没有它就单开
        const context = sessionId === null ? undefined : { sessionId, project };
        const single: QuickPreviewItem = { target: fileTarget, display: path, preview, source: name };
        const prefs = usePreviewHistoryStore.getState();
        const group = sessionId === null ? null : buildSessionPreviewGroup(sessionId, project, { dedupe: prefs.dedupe, textOnly: prefs.textOnly });
        if (group === null) {
          openQuickPreview([single], 0, context);
          return;
        }
        const entryId = anchor?.closest("[data-entry-key]")?.getAttribute("data-entry-key") ?? null;
        let index = group.findIndex((it) => it.entryId !== undefined && it.entryId === entryId && it.display === path);
        if (index < 0) index = group.findIndex((it) => targetKeyOf(it.target) === targetKeyOf(fileTarget));
        openQuickPreview(index >= 0 ? group : [single], Math.max(index, 0), context);
      },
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
    open(e.currentTarget);
  };
  return (
    <PathHoverCard target={target} display={path} preview={info?.preview ?? null} onOpen={() => open(null)}>
      <span
        role="link"
        tabIndex={0}
        onClick={(e: MouseEvent<HTMLSpanElement>) => {
          e.preventDefault();
          e.stopPropagation();
          open(e.currentTarget);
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
