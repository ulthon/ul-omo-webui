// 右栏「文件」页签顶部的会话路径列表（2026-12-18）：把当前已加载消息里的文件路径整体列出来——助手正文里
// 的路径 + read/write/edit/multi_edit/ls 工具卡片上的路径（lib/quick-preview-scope collectSessionLinks），
// 按消息出现顺序；只列已加载的，不自动翻历史（更早的没加载时给提示小图标，同预览层口径）。
// 点击与聊天链接一致：先 stat（lib/path-open）——文件开预览（整张表当切换组）、目录定位到文件面板、不存在
// 就地提示。去重开关（同一路径只列第一次出现）、只看正文开关（隐藏工具卡片路径，2026-12-19）与开合状态
// 记在 localStorage。
// 「上次看到」（2026-12-19）：头下一行固定显示预览框里最后看过的那条（stores/preview-history 按会话记，
// 不管还在不在列表里），点一下直接开预览框停在那一条——关掉预览去输入、回来一键接着看，不用翻消息。
// 三种面板布局档（窄栈 / 分栏 / 三列）都渲染在最顶部，各档可见。
import { useMemo, useState } from "react";
import { ChevronDown, File, FileAudio, FileImage, FileText, FileVideo, Folder, History, Layers } from "lucide-react";
import { collectStoredLinks, collectStreamingLinks, dedupeLinks, sessionStateHasOlder, type SessionPathLink } from "@/lib/quick-preview-scope";
import { openTarget } from "@/lib/path-open";
import { targetKeyOf, type FileTarget, type QuickPreviewItem } from "@/lib/file-target";
import type { PathPreview } from "@/components/chat/path-detect";
import { usePreviewHistoryStore } from "@/stores/preview-history";
import { useActiveProject, useSessionsStore } from "@/stores/sessions";
import { useMessagesStore } from "@/stores/messages";
import { useUiStore } from "@/stores/ui";
import { useT } from "@/i18n/i18n";

const OPEN_KEY = "ul-omo-webui:session-paths-open";
const DEDUPE_KEY = "ul-omo-webui:session-paths-dedupe";
const TEXT_ONLY_KEY = "ul-omo-webui:session-paths-text-only";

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

function baseNameOf(display: string): string {
  const slash = Math.max(display.lastIndexOf("/"), display.lastIndexOf("\\"));
  return slash >= 0 ? display.slice(slash + 1) : display;
}

const SWITCH_CLASS = "min-h-9 shrink-0 rounded px-1.5 py-1 text-[11px] transition-colors";

/** 可打开的条目（列表项与「上次看到」共用形状） */
interface Openable {
  target: FileTarget;
  display: string;
  preview: PathPreview | null;
  entryId?: string;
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
  // 只看正文（2026-12-19）：隐藏工具卡片上的路径，只留模型正文里提到的
  const [textOnly, setTextOnly] = useState(() => readFlag(TEXT_ONLY_KEY, false));

  // 已定格条目按 entries 引用记忆（追加 / 翻页才变），流式消息单独算，不用每个增量重扫全表
  const stored = useMessagesStore((s) => (sessionId === null ? undefined : s.bySession[sessionId]?.entries));
  const viewLeafId = useMessagesStore((s) => (sessionId === null ? null : (s.bySession[sessionId]?.viewLeafId ?? null)));
  const leafId = useMessagesStore((s) => (sessionId === null ? null : (s.bySession[sessionId]?.leafId ?? null)));
  const streaming = useMessagesStore((s) => (sessionId === null ? null : (s.bySession[sessionId]?.streamingMessage ?? null)));
  const hasOlder = useMessagesStore((s) => sessionId !== null && sessionStateHasOlder(s.bySession[sessionId]));
  const last = usePreviewHistoryStore((s) => (sessionId === null ? undefined : (s.bySession[sessionId]?.last ?? null)));
  const storedLinks = useMemo(() => (stored === undefined ? null : collectStoredLinks(stored, viewLeafId, leafId, project)), [stored, viewLeafId, leafId, project]);
  const streamingLinks = useMemo(() => collectStreamingLinks(streaming, project), [streaming, project]);
  const links = useMemo(
    () => {
      if (storedLinks === null) return null;
      const all = [...storedLinks, ...streamingLinks];
      // 先过滤再去重：同一路径正文与工具都出现过时，只看正文下仍保留正文那一条
      const scoped = textOnly ? all.filter((l) => l.source === "text") : all;
      return dedupe ? dedupeLinks(scoped) : scoped;
    },
    [storedLinks, streamingLinks, dedupe, textOnly],
  );
  // 没有选中会话：整块不渲染（空态排版不叠一个“0 个”的区块）
  if (sessionId === null) return null;

  const context = { sessionId, project };
  // 先 stat 再分发；是文件开预览，整表（去重后的非目录项）当切换组、游标对上，掉出列表的（上次看到）单开
  const openEntry = (entry: Openable) => {
    const group: QuickPreviewItem[] = (links ?? [])
      .filter((l) => l.shape !== "directory")
      .map((l) => ({ target: l.target, display: l.display, preview: l.preview ?? "text", entryId: l.entryId }));
    const key = targetKeyOf(entry.target);
    const index = group.findIndex((it) => targetKeyOf(it.target) === key);
    void openTarget(entry.target, entry.preview, {
      // 目录形态的条目不在切换组里；stat 说是目录走 onDirectory，不会到这里
      onFile: () => openQuickPreview(index >= 0 ? group : [{ target: entry.target, display: entry.display, preview: entry.preview ?? "text", ...(entry.entryId === undefined ? {} : { entryId: entry.entryId }) }], Math.max(index, 0), context),
      onDirectory: (target) => requestFileReveal(target),
      onMissing: () => showToast(t("filePath.preview.notFound", { path: entry.display }), "error"),
      onUnresolvable: () => showToast(t("filePath.link.noProject"), "error"),
    });
  };

  const count = links?.length ?? 0;
  const lastItem: Openable | null = last === undefined || last === null ? null : last;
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
          className={`${SWITCH_CLASS} ${
            dedupe ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
          }`}
        >
          {t("files.sessionPaths.dedupe")}
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={textOnly}
          onClick={() => {
            const next = !textOnly;
            setTextOnly(next);
            writeFlag(TEXT_ONLY_KEY, next);
          }}
          title={t("files.sessionPaths.textOnlyHint")}
          data-testid="session-path-list-text-only"
          className={`${SWITCH_CLASS} ${
            textOnly ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
          }`}
        >
          {t("files.sessionPaths.textOnly")}
        </button>
      </div>
      {/* 上次看到：折叠时也在，一点直接开预览框停在那一条 */}
      {lastItem !== null && (
        <button
          type="button"
          onClick={() => openEntry(lastItem)}
          title={lastItem.display}
          data-testid="session-path-last"
          data-file-path={lastItem.display}
          className="flex min-h-9 w-full items-center gap-2 px-2 py-1 text-left text-xs transition-colors hover:bg-muted/50"
        >
          <History className="size-3.5 shrink-0 text-primary" aria-hidden />
          <span className="shrink-0 rounded bg-primary/10 px-1 py-px text-[10px] font-medium leading-4 text-primary">{t("files.sessionPaths.lastViewed")}</span>
          <span className="min-w-0 flex-1 truncate text-foreground/90">{baseNameOf(lastItem.display)}</span>
        </button>
      )}
      {open && (
        <ul className="max-h-56 overflow-y-auto px-1 pb-1" data-testid="session-path-list-items">
          {links !== null && count === 0 ? (
            <li className="px-2 py-2 text-xs text-muted-foreground">{t("files.sessionPaths.empty")}</li>
          ) : (
            links?.map((link, i) => {
              const Icon = iconOf(link);
              const fileName = baseNameOf(link.display);
              const slash = Math.max(link.display.lastIndexOf("/"), link.display.lastIndexOf("\\"));
              const dirPath = slash > 0 ? link.display.slice(0, slash) : "";
              return (
                <li key={linkKey(link, i)}>
                  <button
                    type="button"
                    onClick={() => openEntry(link)}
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
