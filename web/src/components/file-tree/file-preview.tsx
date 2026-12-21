// 只读文件预览（todo 20）：文本直接渲染、图片内联、二进制提示不渲染、大文件截断提示。
// 只读硬约束：无任何写入口。
// 服务端契约（todo 9）：fs/file 对二进制（NUL 探测）返回 binary=true 且 content=null——
// 位图（png/jpg 等真二进制图片）拿不到字节，前端识别类型后展示占位说明（降级记录）；
// 文本型图片（svg）content 可用，转 data URL 真内联。
// 2026-12-01 聊天路径预览：新增 absolutePath 模式（项目外文件，走 /api/fs/abs/*，无 git 徽标，
// 只读）；enableImageInline 扩展为“媒体内联”：位图 + 音频/视频原生播放器 + PDF iframe。
// 防页内缓存（2026-12-21）：同页内同地址的图片 / 媒体被浏览器页内内存缓存按地址复用（服务端缓存头管不着），
// 文件被替换后重新选中还是旧图。媒体地址平时不带参数（同地址吃缓存），只有点头部「刷新」才给该文件换新参数
// （lib/preview-inline-bust，与预览弹框 / 悬停小窗共用一张表）并重读文本；之后再选中又用新参数吃缓存。
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Ban, ChevronLeft, ChevronRight, FileText, FileWarning, ImageIcon, LoaderCircle, RefreshCw } from "lucide-react";
import { api, type FsAbsFileResponse, type FsFileResponse } from "@/lib/api";
import type { FileTarget } from "@/lib/file-target";
import { bustInline, inlineBustOf } from "@/lib/preview-inline-bust";
import { useUiStore } from "@/stores/ui";
// tSnap：异步续体（promise 回调）取词用快照态；渲染期文本走 useT 响应式
import { t as tSnap, useT } from "@/i18n/i18n";
import { baseName, formatBytes, imageMimeOf, mediaKindOf } from "./file-tree-logic";
import { highlight } from "@/lib/highlight-client";
import {
  fetchGitStatusMap,
  gitBadgeInfo,
  GIT_BADGE_TONE_CLASS,
  GIT_BADGE_TONE_KEY,
  shikiLangOf,
  type GitStatusCacheEntry,
} from "./preview-git-badge";

/** 超过该长度的文本不做 Shiki 高亮（与聊天侧 markdown.tsx 同阈值） */
const PREVIEW_HIGHLIGHT_MAX_CHARS = 10_000;

/** 目录内切换（2026-12-19）：index 为当前文件在序列里的位置；inline=false 时头部不渲染按钮
 *  （窄栈布局把按钮放到返回钮一行），预览区聚焦时的左右键仍生效 */
export interface PreviewNavigation {
  index: number;
  total: number;
  onShift: (delta: number) => void;
  inline?: boolean;
}

const NAV_BTN =
  "flex size-7 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40";

/** 上一个 / 下一个 + 计数（面板预览头部与窄栈返回行共用）；到头停，不循环 */
export function PreviewNav({ index, total, onShift }: Pick<PreviewNavigation, "index" | "total" | "onShift">) {
  const t = useT();
  return (
    <div className="flex shrink-0 items-center gap-0.5" data-testid="preview-nav">
      <button
        type="button"
        onClick={() => onShift(-1)}
        disabled={index <= 0}
        aria-label={t("filePath.preview.prev")}
        title={t("filePath.preview.prev")}
        data-testid="preview-prev"
        data-track="file-preview.nav"
        data-track-detail="prev"
        className={NAV_BTN}
      >
        <ChevronLeft className="size-4" />
      </button>
      <span className="font-mono text-xs tabular-nums text-muted-foreground" data-testid="preview-nav-counter">
        {index + 1} / {total}
      </span>
      <button
        type="button"
        onClick={() => onShift(1)}
        disabled={index >= total - 1}
        aria-label={t("filePath.preview.next")}
        title={t("filePath.preview.next")}
        data-testid="preview-next"
        data-track="file-preview.nav"
        data-track-detail="next"
        className={NAV_BTN}
      >
        <ChevronRight className="size-4" />
      </button>
    </div>
  );
}

type PreviewState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "file"; data: FsFileResponse | FsAbsFileResponse };

export function FilePreview({
  project,
  path,
  onInsert,
  renderActions,
  enableImageInline,
  absolutePath,
  navigation,
}: {
  project?: string;
  path: string;
  /** 目录内切换（2026-12-19）：传入即渲染上一个 / 下一个与计数，预览区本身聚焦时左右键切换 */
  navigation?: PreviewNavigation;
  /** 传入时渲染「插入引用」按钮（@ 选择器场景）；独立预览可不传 */
  onInsert?: (path: string) => void;
  /** 文件就绪后渲染额外面板动作（文件管理页「编辑」钮，任务 8）；缺省不渲染零波及 */
  renderActions?: (data: FsFileResponse) => ReactNode;
  /** 媒体内联（任务 7 位图；2026-12-01 扩展音频/视频/PDF）：启用后二进制媒体改走字节流端点
   *  真渲染（不再占位）；缺省关闭——composer @引用场景默认行为零波及 */
  enableImageInline?: boolean;
  /** 项目外绝对路径模式（2026-12-01）：数据源切 /api/fs/abs/*，不取 git 徽标；project/path 仍用于显示与语言推断 */
  absolutePath?: string;
}) {
  const pushGlobalError = useUiStore((s) => s.pushGlobalError);
  // 初始即 loading；调用方以 key={path} 重挂载派生重置，effect 只发请求不同步 setState
  const [state, setState] = useState<PreviewState>({ kind: "loading" });
  // Shiki 高亮：先渲染纯文本 pre，worker 返回后整体换入（null/失败保持纯文本）
  const [highlighted, setHighlighted] = useState<string | null>(null);
  // 图片放大灯箱：null = 关闭；src 为完整 img src（下载端点或 svg data URL）
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  // git 状态映射（per-project 缓存，换文件零额外请求）
  const [gitStatus, setGitStatus] = useState<GitStatusCacheEntry | null>(null);
  // 刷新计数（2026-12-21）：点刷新时给该文件换新地址参数（bustInline，见文件头「防页内缓存」）并自增，重读 effect 重跑
  const [reloadSeq, setReloadSeq] = useState(0);
  const target: FileTarget =
    absolutePath !== undefined ? { kind: "absolute", path: absolutePath } : { kind: "project", project: project ?? "", path };

  useEffect(() => {
    let cancelled = false;
    const load = absolutePath !== undefined ? api.fsAbsFile(absolutePath) : api.fsFile(project ?? "", path);
    load
      .then((data) => {
        if (!cancelled) setState({ kind: "file", data });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message = err instanceof Error ? err.message : tSnap("fileTree.preview.loadFailed");
        setState({ kind: "error", message });
        pushGlobalError(message);
      });
    return () => {
      cancelled = true;
    };
  }, [project, path, absolutePath, pushGlobalError, reloadSeq]);

  // 字节流地址（inline=1：可内联类型回 inline，Range 206 供播放器拖进度；参数 _ 平时不带，刷新过的文件带共享表里的值）
  const mediaUrl = (inline: boolean): string => {
    const bust = inlineBustOf(target);
    return absolutePath !== undefined
      ? api.fsAbsRawUrl(absolutePath, { inline, bust })
      : api.fsDownloadUrl(project ?? "", path, { inline, bust });
  };

  // git 状态：项目级缓存，mount 取一次；失败也缓存（fetchGitStatusMap 内部降级空表）。项目外模式不取。
  useEffect(() => {
    if (absolutePath !== undefined || project === undefined) return;
    let cancelled = false;
    fetchGitStatusMap(project).then((entry) => {
      if (!cancelled) setGitStatus(entry);
    });
    return () => {
      cancelled = true;
    };
  }, [project, absolutePath]);

  // Shiki 高亮：仅非截断、非空、可识别语言的文本分支进 worker；渲染不等待（纯文本先出）
  useEffect(() => {
    if (state.kind !== "file" || state.data.binary || state.data.truncated) return;
    const content = state.data.content ?? "";
    const lang = shikiLangOf(path);
    if (!lang || content === "" || content.length > PREVIEW_HIGHLIGHT_MAX_CHARS) return;
    let cancelled = false;
    highlight(content, lang).then((html) => {
      if (!cancelled && html) setHighlighted(html);
    });
    return () => {
      cancelled = true;
    };
  }, [state, path]);

  // 灯箱 Escape 关闭
  useEffect(() => {
    if (lightboxSrc === null) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setLightboxSrc(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightboxSrc]);

  const closeLightbox = useCallback(() => setLightboxSrc(null), []);

  // 刷新：给该文件换新地址参数，回 loading、清掉旧高亮，计数自增让重读 effect 重跑
  const reload = () => {
    bustInline(target);
    setState({ kind: "loading" });
    setHighlighted(null);
    setReloadSeq((n) => n + 1);
  };

  const t = useT();
  const mime = imageMimeOf(path);

  return (
    <div
      data-testid="file-preview"
      tabIndex={navigation ? 0 : undefined}
      onKeyDown={
        navigation
          ? (e) => {
              // 只响应预览区自身的按键：焦点在内部控件（音频播放器等）时不抢
              if (e.target !== e.currentTarget) return;
              if (e.key === "ArrowLeft") {
                e.preventDefault();
                navigation.onShift(-1);
              } else if (e.key === "ArrowRight") {
                e.preventDefault();
                navigation.onShift(1);
              }
            }
          : undefined
      }
      className="flex min-h-0 flex-col gap-2 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <div className="flex shrink-0 items-center gap-2 border-b pb-2">
        <div className="flex min-w-0 flex-1 flex-col">
          <span data-testid="preview-path" className="flex items-center gap-1.5 font-mono text-xs" title={path}>
            <span className="truncate">{path}</span>
            {gitStatus?.ok && gitStatus.map.has(path) && (() => {
              const badge = gitBadgeInfo(gitStatus.map.get(path) ?? "");
              return (
                <span
                  data-testid="preview-git-badge"
                  title={t(GIT_BADGE_TONE_KEY[badge.tone])}
                  className={`shrink-0 rounded px-1.5 py-0.5 font-sans text-[10px] font-semibold ${GIT_BADGE_TONE_CLASS[badge.tone]}`}
                >
                  {badge.letter}
                </span>
              );
            })()}
          </span>
          {state.kind === "file" && (
            <span className="text-xs text-muted-foreground">
              {formatBytes(state.data.size)}
              {state.data.truncated ? t("fileTree.preview.truncatedSuffix") : ""}
            </span>
          )}
          {absolutePath !== undefined && (
            <span
              data-testid="preview-outside-badge"
              className="shrink-0 rounded border border-amber-500/50 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-400"
              title={t("filePath.panel.readOnlyHint")}
            >
              {t("filePath.panel.outsideProject")}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={reload}
          aria-label={t("filePath.preview.reload")}
          title={t("filePath.preview.reload")}
          data-testid="preview-reload"
          data-track="file-preview.reload"
          className={NAV_BTN}
        >
          <RefreshCw className="size-4" />
        </button>
        {navigation && navigation.inline !== false && <PreviewNav index={navigation.index} total={navigation.total} onShift={navigation.onShift} />}
        {onInsert && state.kind === "file" && (
          <button
            type="button"
            data-testid="preview-insert"
            onClick={() => onInsert(path)}
            className="flex h-11 shrink-0 items-center gap-1.5 rounded-lg bg-primary px-3 text-xs text-primary-foreground transition-colors hover:bg-primary/80"
          >
            {t("fileTree.preview.insertRef")}
          </button>
        )}
        {renderActions && state.kind === "file" && renderActions(state.data as FsFileResponse)}
      </div>

      {state.kind === "loading" && (
        <div className="flex h-24 items-center justify-center text-muted-foreground">
          <LoaderCircle className="size-5 animate-spin" />
        </div>
      )}
      {state.kind === "error" && (
        <div data-testid="preview-error" className="flex flex-col items-start gap-1 p-3 text-sm">
          <span className="flex items-center gap-1.5 text-destructive">
            <FileWarning className="size-4" />
            {t("fileTree.preview.loadFailedTitle")}
          </span>
          <span className="text-xs text-muted-foreground">{state.message}</span>
        </div>
      )}
      {state.kind === "file" &&
        (() => {
          const { data } = state;
          if (data.binary) {
            // 位图：契约 binary → content=null 拿不到字节；enableImageInline 启用时
            // 走字节流端点真内联（任务 7），否则类型识别占位（只读降级）
            const media = mediaKindOf(path);
            if (enableImageInline && media !== null && media !== "image") {
              const src = mediaUrl(true);
              if (media === "audio") {
                return (
                  <div className="flex flex-col items-center gap-2 p-4" data-testid="preview-audio-wrap">
                    <audio controls src={src} data-testid="preview-audio" className="w-full max-w-xl" />
                    <p className="text-xs text-muted-foreground">{baseName(path)} · {formatBytes(data.size)}</p>
                  </div>
                );
              }
              if (media === "video") {
                return (
                  <div className="flex flex-col items-center gap-2 p-3" data-testid="preview-video-wrap">
                    <video controls src={src} data-testid="preview-video" className="max-h-72 w-full rounded-lg border" />
                    <p className="text-xs text-muted-foreground">{baseName(path)} · {formatBytes(data.size)}</p>
                  </div>
                );
              }
              return (
                <iframe
                  src={src}
                  title={baseName(path)}
                  data-testid="preview-pdf"
                  className="h-80 w-full rounded-lg border-0 bg-white"
                />
              );
            }
            if (enableImageInline && mime && mime !== "image/svg+xml") {
              return (
                <div className="flex justify-center p-3">
                  <img
                    data-testid="preview-image"
                    src={mediaUrl(true)}
                    alt={baseName(path)}
                    onClick={() => setLightboxSrc(mediaUrl(true))}
                    className="max-h-64 max-w-full cursor-zoom-in rounded-lg border"
                  />
                </div>
              );
            }
            if (mime && mime !== "image/svg+xml") {
              return (
                <div data-testid="preview-image-placeholder" className="flex flex-col items-center gap-2 p-6 text-center">
                  <ImageIcon className="size-10 text-muted-foreground/40" />
                  <p className="text-sm">{t("fileTree.preview.imageFile", { mime })}</p>
                  <p className="text-xs text-muted-foreground">
                    {t("fileTree.preview.imageNoInline", { size: formatBytes(data.size) })}
                  </p>
                </div>
              );
            }
            return (
              <div data-testid="preview-binary" className="flex flex-col items-center gap-2 p-6 text-center">
                <Ban className="size-10 text-muted-foreground/40" />
                <p className="text-sm">{t("fileTree.preview.binaryFile")}</p>
                <p className="text-xs text-muted-foreground">
                  {baseName(path)} · {formatBytes(data.size)}
                </p>
              </div>
            );
          }
          if (data.content === "") {
            return (
              <div data-testid="preview-empty" className="flex flex-col items-center gap-2 p-6 text-center">
                <FileText className="size-10 text-muted-foreground/40" />
                <p className="text-sm">{t("fileTree.preview.emptyFile")}</p>
              </div>
            );
          }
          return (
            <div className="flex min-h-0 flex-col gap-2">
              {data.truncated && (
                <div data-testid="preview-truncated" className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
                  {t("fileTree.preview.tooLarge", { size: formatBytes(data.size) })}
                </div>
              )}
              {mime === "image/svg+xml" ? (
                <div className="flex justify-center p-3">
                  <img
                    data-testid="preview-image"
                    src={`data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(data.content ?? "")))}`}
                    alt={baseName(path)}
                    onClick={() => setLightboxSrc(`data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(data.content ?? "")))}`)}
                    className="max-h-64 max-w-full cursor-zoom-in rounded-lg border"
                  />
                </div>
              ) : highlighted ? (
                <pre
                  data-testid="preview-text"
                  className="min-h-0 flex-1 overflow-auto rounded-lg bg-muted/40 p-3 font-mono text-xs leading-relaxed"
                  dangerouslySetInnerHTML={{ __html: highlighted }}
                />
              ) : (
                <pre
                  data-testid="preview-text"
                  className="min-h-0 flex-1 overflow-auto rounded-lg bg-muted/40 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all"
                >
                  {data.content}
                </pre>
              )}
            </div>
          );
        })()}
      {lightboxSrc !== null && (
        <div
          data-testid="preview-lightbox"
          onClick={closeLightbox}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6"
        >
          <img src={lightboxSrc} alt={baseName(path)} className="max-h-[85vh] max-w-full rounded-lg" />
        </div>
      )}
    </div>
  );
}
