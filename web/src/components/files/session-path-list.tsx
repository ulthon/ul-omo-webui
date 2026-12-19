// 右栏「文件」页签顶部的会话路径列表（2026-12-18）：把当前已加载消息里的文件路径整体列出来——助手正文里
// 的路径 + read/write/edit/multi_edit/ls 工具卡片上的路径（lib/quick-preview-scope collectSessionLinks），
// 按消息出现顺序；只列已加载的，不自动翻历史（更早的没加载时给提示小图标，同预览层口径）。
// 点击与聊天链接一致：先 stat（lib/path-open）——文件开预览（整张表当切换组）、目录定位到文件面板、不存在
// 就地提示。去重开关（同一路径只列第一次出现）与开合状态记在 localStorage。
// 三种面板布局档（窄栈 / 分栏 / 三列）都渲染在最顶部，各档可见。
import { useMemo, useState } from "react";
import { ChevronDown, File, FileAudio, FileImage, FileText, FileVideo, Folder, History, Layers } from "lucide-react";
import { collectStoredLinks, collectStreamingLinks, dedupeLinks, sessionStateHasOlder, type SessionPathLink } from "@/lib/quick-preview-scope";
import { openTarget } from "@/lib/path-open";
import type { QuickPreviewItem } from "@/lib/file-target";
import { useActiveProject, useSessionsStore } from "@/stores/sessions";
import { useMessagesStore } from "@/stores/messages";
import { useUiStore } from "@/stores/ui";
import { useT } from "@/i18n/i18n";

const OPEN_KEY = "ul-omo-webui:session-paths-open";
const DEDUPE_KEY = "ul-omo-webui:session-paths-dedupe";

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
    return raw === null ? fallback : raw === "1";
  } catch {
    return fallback;
  }
}

function writeFlag(key: string, value: boolean): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value ? "1" : "0");
  } catch {
    // 存储不可用：仅本次有效
  }
}

function iconOf(link: SessionPathLink) {
  if (link.shape === "directory") return Folder;
  switch (link.preview) {
    case "image":
      return FileImage;
    case "audio":
      return FileAudio;
    case "video":
      return FileVideo;
    case "pdf":
      return FileText;
    default:
      return File;
  }
}

function linkKey(link: SessionPathLink, index: number): string {
  return `${link.entryId}|${link.source}|${link.display}|${index}`;
}

export function SessionPathList() {
  const t = useT();
  const sessionId = useSessionsStore((s) => s.selectedId);
  const project = useActiveProject();
  const requestFileReveal = useUiStore((s) => s.requestFileReveal);
  const openQuickPreview = useUiStore((s) => s.openQuickPreview);
  const showToast = useUiStore((s) => s.showToast);
  const [open, setOpen] = useState(() => readFlag(OPEN_KEY, true));
  const [dedupe, setDedupe] = useState(() => readFlag(DEDUPE_KEY, true));

  // 已定格条目按 entries 引用记忆（追加 / 翻页才变），流式消息单独算，不用每个增量重扫全表
  const stored = useMessagesStore((s) => (sessionId === null ? undefined : s.bySession[sessionId]?.entries));
  const viewLeafId = useMessagesStore((s) => (sessionId === null ? null : (s.bySession[sessionId]?.viewLeafId ?? null)));
  const leafId = useMessagesStore((s) => (sessionId === null ? null : (s.bySession[sessionId]?.leafId ?? null)));
  const streaming = useMessagesStore((s) => (sessionId === null ? null : (s.bySession[sessionId]?.streamingMessage ?? null)));
  const hasOlder = useMessagesStore((s) => sessionId !== null && sessionStateHasOlder(s.bySession[sessionId]));
  const storedLinks = useMemo(() => (stored === undefined ? null : collectStoredLinks(stored, viewLeafId, leafId, project)), [stored, viewLeafId, leafId, project]);
  const streamingLinks = useMemo(() => collectStreamingLinks(streaming, project), [streaming, project]);
  const links = useMemo(
    () => (storedLinks === null ? null : dedupe ? dedupeLinks([...storedLinks, ...streamingLinks]) : [...storedLinks, ...streamingLinks]),
    [storedLinks, streamingLinks, dedupe],
  );
  // 没有选中会话：整块不渲染（空态排版不叠一个“0 个”的区块）
  if (sessionId === null) return null;

  const openLink = (link: SessionPathLink) => {
    const group: QuickPreviewItem[] = (links ?? [])
      .filter((l) => l.shape !== "directory")
      .map((l) => ({ target: l.target, display: l.display, preview: l.preview ?? "text", entryId: l.entryId }));
    const index = Math.max(
      0,
      group.findIndex((it) => it.display === link.display && it.entryId === link.entryId),
    );
    void openTarget(link.target, link.preview, {
      // 目录形态的链接不在切换组里；stat 说是目录走 onDirectory，不会到这里
      onFile: () => openQuickPreview(group, index),
      onDirectory: (target) => requestFileReveal(target),
      onMissing: () => showToast(t("filePath.preview.notFound", { path: link.display }), "error"),
      onUnresolvable: () => showToast(t("filePath.link.noProject"), "error"),
    });
  };

  const count = links?.length ?? 0;
  return (
    <section data-testid="session-path-list" data-open={open ? "1" : "0"} className="shrink-0 border-b">
      <div className="flex items-center gap-1 pr-2">
        <button
          type="button"
          onClick={() => {
            const next = !open;
            setOpen(next);
            writeFlag(OPEN_KEY, next);
          }}
          aria-expanded={open}
          title={t("files.sessionPaths.title")}
          data-testid="session-path-list-toggle"
          className="flex min-h-9 min-w-0 flex-1 items-center gap-1 px-2 text-xs text-foreground"
        >
          <Layers className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate font-medium">{t("files.sessionPaths.title")}</span>
          <span className="shrink-0 text-muted-foreground" data-testid="session-path-list-count">
            {t("files.sessionPaths.count", { n: count })}
          </span>
          {hasOlder && (
            <span
              tabIndex={0}
              role="img"
              title={t("files.sessionPaths.olderUnloaded")}
              aria-label={t("files.sessionPaths.olderUnloaded")}
              data-testid="session-path-list-older-unloaded"
              className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground"
            >
              <History className="size-3.5" aria-hidden />
            </span>
          )}
          <ChevronDown className={`ml-auto size-3.5 shrink-0 text-muted-foreground transition-transform ${open ? "" : "-rotate-90"}`} aria-hidden />
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={dedupe}
          onClick={() => {
            const next = !dedupe;
            setDedupe(next);
            writeFlag(DEDUPE_KEY, next);
          }}
          title={t("files.sessionPaths.dedupeHint")}
          data-testid="session-path-list-dedupe"
          className={`min-h-9 shrink-0 rounded px-1.5 py-1 text-[11px] transition-colors ${
            dedupe ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
          }`}
        >
          {t("files.sessionPaths.dedupe")}
        </button>
      </div>
      {open && (
        <ul className="max-h-56 overflow-y-auto px-1 pb-1" data-testid="session-path-list-items">
          {links !== null && count === 0 ? (
            <li className="px-2 py-2 text-xs text-muted-foreground">{t("files.sessionPaths.empty")}</li>
          ) : (
            links?.map((link, i) => {
              const Icon = iconOf(link);
              const slash = Math.max(link.display.lastIndexOf("/"), link.display.lastIndexOf("\\"));
              const fileName = slash >= 0 ? link.display.slice(slash + 1) : link.display;
              const dirPath = slash > 0 ? link.display.slice(0, slash) : "";
              return (
                <li key={linkKey(link, i)}>
                  <button
                    type="button"
                    onClick={() => openLink(link)}
                    title={link.display}
                    data-testid="session-path-item"
                    data-file-path={link.display}
                    data-source={link.source}
                    className="flex w-full min-h-9 items-center gap-2 rounded px-1.5 py-1 text-left text-xs transition-colors hover:bg-muted/50"
                  >
                    <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-foreground/90">{fileName}</span>
                      {dirPath !== "" && <span className="block truncate text-[11px] text-muted-foreground">{dirPath}</span>}
                    </span>
                    {link.source !== "text" && (
                      <span className="shrink-0 rounded border bg-muted/40 px-1 py-px font-mono text-[10px] leading-4 text-muted-foreground">{link.source}</span>
                    )}
                  </button>
                </li>
              );
            })
          )}
        </ul>
      )}
    </section>
  );
}
