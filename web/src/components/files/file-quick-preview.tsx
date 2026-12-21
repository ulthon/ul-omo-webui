// 快速预览层（2026-12-01 聊天路径预览；2026-12-02 升级）：聊天路径链接点击 → 全屏半透明黑底模态。
// 按档位渲染：image 放大 / audio、video 浏览器原生播放器 / pdf iframe / 文本只读等宽 + 高亮（2MB 截断提示）。
// 文本型可渲染文件（html / markdown / svg）给「预览 / 源码」页签：html 用沙箱 iframe（allow-scripts、
// 不给 same-origin，脚本隔离运行拿不到登录态；服务端对 html/svg 仍 attachment+sandbox 不变）、markdown 用
// 聊天同款渲染、svg 用图片渲染。
// 顶部一行：路径（项目外徽标）+ 下载 / 在面板中打开 / 复制路径 / 刷新 / 关闭。Esc / 点遮罩关闭。
// 数据源按目标：project → /api/fs/file + /api/fs/download?inline=1；absolute → /api/fs/abs/*。
// 防页内缓存（2026-12-21）：同页内同地址的图片 / 媒体被浏览器页内内存缓存按地址复用（服务端缓存头管不着），
// 文件被替换后同地址再打开还是旧图。内联地址平时不带参数（同地址吃缓存），只有点头部「刷新」才给该文件换新参数
// （lib/preview-inline-bust，与面板预览 / 悬停小窗共用一张表）并重挂内容区；之后再打开又用新参数吃缓存。
// 监控（2026-12-02 用户反馈“有时加载失败不知道为什么”）：媒体加载出错后补一次 1 字节 Range 探测拿状态码，
// 把原因分成 not_found / forbidden / server_error / decode / network 记诊断 warn（filePath/preview_failed，
// 含类型、扩展名、项目内外、状态码、content-type、大小，不含路径全文），并按原因给文案；成功记 info。
// 成败各记一条 fe.filePath/preview（track=filePath.preview，detail=ok/failed），诊断页点击统计可见比例。
// 媒体档位不先读文本（省 2MB 读），直接给 src；文本档位走 fsFile/fsAbsFile。失败一律在框内显示文案
// （2026-12-18：不存在 / 无权限不再关弹框 toast，左右切换到被删的文件不中断）；目录（not_a_file）
// 是点击先 stat 后的竞态兕底：提示并转面板定位。
// shell 挂载一次，ui store quickPreview 驱动，seq 变化重挂载。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, ExternalLink, Copy, X, LoaderCircle, FileWarning, ChevronLeft, ChevronRight, History, Folder, RefreshCw } from "lucide-react";
import { api, ApiError, type FsAbsFileResponse, type FsFileResponse } from "@/lib/api";
import { quickPreviewItemKey, type FileTarget, type QuickPreviewItem, type QuickPreviewRequest } from "@/lib/file-target";
import { bustInline, inlineBustOf } from "@/lib/preview-inline-bust";
import { copyText } from "@/lib/clipboard";
import { useT } from "@/i18n/i18n";
import { useUiStore } from "@/stores/ui";
import { usePreviewHistoryStore } from "@/stores/preview-history";
import { useMessagesStore } from "@/stores/messages";
import { sessionStateHasOlder } from "@/lib/quick-preview-scope";
import { highlight } from "@/lib/highlight-client";
import { diag } from "@/lib/diag";
import { shikiLangOf } from "@/components/file-tree/preview-git-badge";
import { formatBytes, sourceViewModeOf } from "@/components/file-tree/file-tree-logic";
import { Markdown } from "@/components/chat/markdown";
import { ZoomableImage } from "./zoomable-image";

type TextFile = FsFileResponse | FsAbsFileResponse;
type FailReason = "not_found" | "forbidden" | "server_error" | "decode" | "network";

/** 目标 → 下载 / 内联字节流地址（项目内走 download 端点，项目外走 abs/raw）。
 *  bust：内联地址追加无害参数 _=<值>（见 api.fsDownloadUrl；平时 undefined 不带）；下载链接不带 */
function mediaUrls(target: FileTarget, bust?: string): { download: string; inline: string } {
  if (target.kind === "project") {
    return {
      download: api.fsDownloadUrl(target.project, target.path),
      inline: api.fsDownloadUrl(target.project, target.path, { inline: true, bust }),
    };
  }
  return { download: api.fsAbsRawUrl(target.path), inline: api.fsAbsRawUrl(target.path, { inline: true, bust }) };
}

function extOf(path: string): string {
  const name = path.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
}

// ---- 预览结果监控 ----

function reportOk(req: QuickPreviewItem, ms: number): void {
  diag.info("filePath", "preview", {
    track: "filePath.preview",
    detail: "ok",
    kind: req.preview,
    ext: extOf(req.display),
    outside: req.target.kind === "absolute",
    ms,
  });
}

function reportFail(req: QuickPreviewItem, reason: FailReason, extra: Record<string, unknown> = {}): void {
  diag.warn("filePath", "preview_failed", {
    kind: req.preview,
    ext: extOf(req.display),
    outside: req.target.kind === "absolute",
    reason,
    ...extra,
  });
  diag.info("filePath", "preview", { track: "filePath.preview", detail: "failed", reason });
}

interface Probe {
  reason: FailReason;
  status?: number;
  type?: string | null;
  size?: number | null;
}

/** 媒体加载失败后探测：1 字节 Range 请求拿状态码 / 类型 / 总大小，区分原因 */
async function probeMedia(src: string): Promise<Probe> {
  try {
    const r = await fetch(src, { headers: { range: "bytes=0-0" } });
    const range = r.headers.get("content-range");
    const size = range ? Number(range.split("/")[1]) : null;
    const base = { status: r.status, type: r.headers.get("content-type"), size: Number.isFinite(size) ? size : null };
    if (r.status === 404) return { reason: "not_found", ...base };
    if (r.status === 401 || r.status === 403) return { reason: "forbidden", ...base };
    if (r.status >= 500) return { reason: "server_error", ...base };
    return { reason: "decode", ...base };
  } catch {
    return { reason: "network" };
  }
}

function failMessage(t: ReturnType<typeof useT>, reason: FailReason, probe: Probe | undefined, path: string, decodeMsg: string): string {
  switch (reason) {
    case "not_found":
      return t("filePath.preview.notFound", { path });
    case "forbidden":
      return t("filePath.preview.forbidden");
    case "server_error":
      return t("filePath.preview.serverError", { code: probe?.status ?? "?" });
    case "network":
      return t("filePath.preview.network");
    default:
      return decodeMsg;
  }
}

// ---- 组件 ----

export function FileQuickPreview() {
  const req = useUiStore((s) => s.quickPreview);
  if (req === null) return null;
  return <PreviewModalGate key={req.seq} req={req} />;
}

/** 兜底（2026-12-19 白屏事故：切到空的切换组后当前条目为 undefined，渲染异常拖垮整页）：
 *  序列为空时关掉预览框，不渲染 */
function PreviewModalGate({ req }: { req: QuickPreviewRequest }) {
  const close = useUiStore((s) => s.closeQuickPreview);
  const empty = (req.items[req.index] ?? req.items[0]) === undefined;
  useEffect(() => {
    if (empty) close();
  }, [empty, close]);
  return empty ? null : <PreviewModal req={req} />;
}

/** 工具卡片来源的条目（read/write/edit/multi_edit/ls）；缺省与 "text" 都算正文 */
function isToolSource(source: string | undefined): boolean {
  return source !== undefined && source !== "text";
}

function PreviewModal({ req }: { req: QuickPreviewRequest }) {
  const t = useT();
  const close = useUiStore((s) => s.closeQuickPreview);
  const jump = useUiStore((s) => s.jumpQuickPreview);
  const previewTextOnly = usePreviewHistoryStore((s) => s.previewTextOnly);
  const setQuickPreviewTextOnly = useUiStore((s) => s.setQuickPreviewTextOnly);
  // 只看正文（2026-12-20 减法版）：预览框自己的记忆，只在从消息列表打开（正文链接 / 工具卡片）时显示与生效；
  // 从右栏打开的预览框照搬面板数据。勾上后左右切换在当前范围里跳过工具路径；停在工具条目上时左 / 右键
  // 跳到前 / 后最近的一条正文，计数显示 – / 正文数
  const fromPanel = req.origin === "panel";
  const textOnly = !fromPanel && previewTextOnly;
  const allowed = useMemo(() => req.items.map((it, i) => (isToolSource(it.source) ? -1 : i)).filter((i) => i >= 0), [req.items]);
  const allowedPos = allowed.indexOf(req.index);
  const shift = useCallback(
    (delta: number) => {
      if (!textOnly) {
        jump(req.index + delta);
        return;
      }
      const next =
        allowedPos >= 0
          ? allowed[allowedPos + delta]
          : delta > 0
            ? allowed.find((i) => i > req.index)
            : [...allowed].reverse().find((i) => i < req.index);
      if (next !== undefined) jump(next);
    },
    [textOnly, allowed, allowedPos, req.index, jump],
  );
  const canPrev = textOnly ? (allowedPos >= 0 ? allowedPos > 0 : allowed.some((i) => i < req.index)) : req.index > 0;
  const canNext = textOnly ? (allowedPos >= 0 ? allowedPos < allowed.length - 1 : allowed.some((i) => i > req.index)) : req.index < req.items.length - 1;
  const counter = textOnly ? (allowedPos >= 0 ? `${allowedPos + 1} / ${allowed.length}` : `– / ${allowed.length}`) : `${req.index + 1} / ${req.items.length}`;
  const setScope = useUiStore((s) => s.setQuickPreviewScope);
  const requestFileReveal = useUiStore((s) => s.requestFileReveal);
  const showToast = useUiStore((s) => s.showToast);
  const item = req.items[req.index] ?? req.items[0];
  const downloadUrl = mediaUrls(item.target).download;
  const display = item.display;
  const multi = req.items.length > 1;
  // 标题分行（2026-12-07）：文件名单独一行当标题，所在目录降到第二行（从左截断，保留最近几级）；
  // 手机上整条路径从右截断最先吃掉的就是文件名
  const slash = Math.max(display.lastIndexOf("/"), display.lastIndexOf("\\"));
  const fileName = slash >= 0 ? display.slice(slash + 1) : display;
  const dirPath = slash > 0 ? display.slice(0, slash) : "";

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
      else if (multi && e.key === "ArrowLeft") shift(-1);
      else if (multi && e.key === "ArrowRight") shift(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close, shift, multi]);

  // 目录项（切到目录时框内只显示占位，不关框、不 toast，左右切换不中断；2026-12-20）：头部「在面板中打开」
  // 带目录标记，面板只进到该目录不读内容。标记随条目切换清零（PreviewBody 按条目 key 重挂）
  const directoryRef = useRef(false);
  const itemKey = quickPreviewItemKey(req.items, req.index);
  // 刷新（2026-12-21）：点一下给该文件换新地址参数（bustInline）并让内容区 key 带上计数重挂（文本重拉、缩放复位）
  const [reloadSeq, setReloadSeq] = useState(0);
  const bodyKey = `${req.seq}:${reloadSeq}:${itemKey}`;
  useEffect(() => {
    directoryRef.current = false;
  }, [bodyKey]);
  const markDirectory = useCallback(() => {
    directoryRef.current = true;
  }, []);
  const revealInPanel = () => {
    close();
    requestFileReveal(item.target, directoryRef.current ? true : undefined);
  };
  const copyPath = async () => {
    const ok = await copyText(display);
    showToast(ok ? t("filePath.preview.pathCopied") : t("filePath.preview.copyFailed"), ok ? "info" : "error");
  };
  // 手机档头部两行（2026-12-04）：第一行 徽标 + 路径 + 关闭，第二行 切换 + 范围开关 + 操作；靠 order 排序，
  // 换行用 basis-full 的空占位（桌面 sm 起隐藏并 nowrap 回一行：切换、开关、徽标、路径、操作、关闭）。
  // 手机档切换钮 36px、间距 4px，给“只看本消息”开关、未加载提示小图标和三个操作钮留出一行的宽度
  const NAV_BTN =
    "flex size-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40 sm:size-8";
  const ACTION_BTN =
    "flex h-10 shrink-0 items-center justify-center gap-1 rounded-lg px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground sm:h-8";
  const scopeToggle = req.session !== null;
  // 2026-12-11：会话范围只收已加载的消息，不再自动往回翻历史。更早的还没加载时给提示小图标
  // （只提示、不补缺）。预览开着时消息列表自己往回翻页或来了新消息（已加载窗口的边界变了），
  // 重收会话组、提示随之消失；流式增量不改窗口边界，不触发重收。
  const contextSession = req.context?.sessionId ?? null;
  const hasOlder = useMessagesStore((s) => contextSession !== null && sessionStateHasOlder(s.bySession[contextSession]));
  const loadedKey = useMessagesStore((s) => {
    const st = contextSession === null ? undefined : s.bySession[contextSession];
    return st === undefined ? null : `${st.entries.length}|${st.hasMore ? 1 : 0}|${st.oldestId ?? ""}`;
  });
  const refreshSession = useUiStore((s) => s.refreshQuickPreviewSession);
  useEffect(() => {
    if (loadedKey !== null) refreshSession();
  }, [loadedKey, refreshSession]);
  const showOlderHint = req.scope === "session" && contextSession !== null && hasOlder;
  // 上次看到 / 看过集合（2026-12-19）：预览请求带会话（聊天链接、右栏列表）才记；打开与左右切换切到哪条记哪条
  const recordViewed = usePreviewHistoryStore((s) => s.record);
  const historySessionId = req.context?.sessionId ?? null;
  const currentItem = req.items[req.index] ?? null;
  useEffect(() => {
    if (historySessionId === null || currentItem === null) return;
    recordViewed(historySessionId, currentItem);
  }, [historySessionId, currentItem, recordViewed]);

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("filePath.preview.title")}
      data-testid="file-quick-preview"
      className="fixed inset-0 z-50 flex flex-col bg-black/80 p-2 sm:p-6"
      onClick={close}
    >
      <div
        data-testid="file-quick-preview-body"
        className="mx-auto flex h-full w-full max-w-6xl flex-col overflow-hidden rounded-xl border bg-background text-foreground shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex shrink-0 flex-wrap items-center gap-x-1 gap-y-1 border-b px-2 py-1.5 sm:flex-nowrap sm:gap-2 sm:px-3">
          {multi && (
            <>
              <button
                type="button"
                onClick={() => shift(-1)}
                disabled={!canPrev}
                aria-label={t("filePath.preview.prev")}
                title={t("filePath.preview.prev")}
                data-testid="file-quick-preview-prev"
                data-track="file-preview.nav"
                data-track-detail="prev"
                className={`${NAV_BTN} order-4 sm:order-1`}
              >
                <ChevronLeft className="size-4" />
              </button>
              <span className="order-5 shrink-0 font-mono text-xs tabular-nums text-muted-foreground sm:order-2" data-testid="file-quick-preview-counter">
                {counter}
              </span>
              <button
                type="button"
                onClick={() => shift(1)}
                disabled={!canNext}
                aria-label={t("filePath.preview.next")}
                title={t("filePath.preview.next")}
                data-testid="file-quick-preview-next"
                data-track="file-preview.nav"
                data-track-detail="next"
                className={`${NAV_BTN} order-6 sm:order-3`}
              >
                <ChevronRight className="size-4" />
              </button>
            </>
          )}
          {scopeToggle && (
            <label
              className="order-7 flex shrink-0 cursor-pointer select-none items-center gap-1 rounded-lg px-1 py-1.5 text-xs text-muted-foreground hover:text-foreground sm:order-4 sm:px-1.5 sm:py-1"
              title={t("filePath.preview.scopeHint")}
              data-testid="file-quick-preview-scope"
            >
              <input
                type="checkbox"
                checked={req.scope === "message"}
                onChange={(e) => setScope(e.target.checked ? "message" : "session")}
                data-track="file-preview.scope"
                className="size-3.5 accent-primary"
              />
              <span className="whitespace-nowrap">{t("filePath.preview.scopeMessage")}</span>
            </label>
          )}
          {!fromPanel && (
            <label
              className="order-9 flex shrink-0 cursor-pointer select-none items-center gap-1 rounded-lg px-1 py-1.5 text-xs text-muted-foreground hover:text-foreground sm:order-5 sm:px-1.5 sm:py-1"
              title={t("filePath.preview.textOnlyHint")}
              data-testid="file-quick-preview-text-only"
            >
              <input
                type="checkbox"
                checked={textOnly}
                onChange={(e) => setQuickPreviewTextOnly(e.target.checked)}
                data-track="file-preview.text-only"
                className="size-3.5 accent-primary"
              />
              <span className="whitespace-nowrap">{t("filePath.preview.textOnly")}</span>
            </label>
          )}
          {showOlderHint && (
            <span
              tabIndex={0}
              role="img"
              title={t("filePath.preview.olderUnloadedHint")}
              aria-label={t("filePath.preview.olderUnloadedHint")}
              data-testid="file-quick-preview-older-unloaded"
              className="order-8 flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground sm:order-5"
            >
              <History className="size-3.5" aria-hidden />
            </span>
          )}
          <div className="order-2 min-w-0 flex-1 sm:order-6" title={display} data-display={display} data-testid="file-quick-preview-path">
            <div className="truncate font-medium leading-5 text-foreground" data-testid="file-quick-preview-name">
              {fileName}
            </div>
            {(dirPath !== "" || item.target.kind === "absolute") && (
              <div className="flex min-w-0 items-center gap-1.5">
                {/* “项目外”徽标跟目录走第二行：第一行整行留给文件名 */}
                {item.target.kind === "absolute" && (
                  <span
                    data-testid="file-quick-preview-outside"
                    className="shrink-0 rounded border border-amber-500/50 bg-amber-500/10 px-1.5 py-px text-[10px] font-semibold leading-4 text-amber-700 dark:text-amber-400"
                  >
                    {t("filePath.preview.outsideProject")}
                  </span>
                )}
                {dirPath !== "" && (
                  <button
                    type="button"
                    onClick={() => void copyPath()}
                    title={`${t("filePath.preview.copyPath")}: ${display}`}
                    data-testid="file-quick-preview-dir"
                    data-track="file-preview.copy-path"
                    className="block min-w-0 flex-1 truncate text-left font-mono text-xs leading-4 text-muted-foreground [direction:rtl] hover:text-foreground"
                  >
                    {/* 开头的左到右标记：rtl 容器里行首的中性字符（/）会被排到行尾，标记把它锁回左侧 */}
                    {"\u200E"}
                    {dirPath}
                  </button>
                )}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={() => {
              bustInline(item.target);
              setReloadSeq((n) => n + 1);
            }}
            aria-label={t("filePath.preview.reload")}
            title={t("filePath.preview.reload")}
            data-testid="file-quick-preview-reload"
            data-track="file-preview.reload"
            className={`${ACTION_BTN} order-3 sm:order-10`}
          >
            <RefreshCw className="size-4 sm:size-3.5" />
            <span className="hidden sm:inline">{t("filePath.preview.reload")}</span>
          </button>
          <button
            type="button"
            onClick={close}
            autoFocus
            aria-label={t("filePath.preview.close")}
            data-testid="file-quick-preview-close"
            data-track="file-preview.close"
            className={`${NAV_BTN} order-3 size-10 sm:order-10`}
          >
            <X className="size-4" />
          </button>
          <div aria-hidden className="order-3 basis-full sm:hidden" />
          <a
            href={downloadUrl}
            data-testid="file-quick-preview-download"
            data-track="file-preview.download"
            className={`${ACTION_BTN} order-9 ml-auto sm:order-7 sm:ml-0`}
          >
            <Download className="size-4 sm:size-3.5" />
            <span className="hidden sm:inline">{t("filePath.preview.download")}</span>
          </a>
          <button
            type="button"
            onClick={revealInPanel}
            data-testid="file-quick-preview-reveal"
            data-track="file-preview.open-in-panel"
            className={`${ACTION_BTN} order-10 sm:order-8`}
          >
            <ExternalLink className="size-4 sm:size-3.5" />
            <span className="hidden sm:inline">{t("filePath.preview.openInPanel")}</span>
          </button>
          <button
            type="button"
            onClick={() => void copyPath()}
            data-testid="file-quick-preview-copy"
            aria-label={t("filePath.preview.copyPath")}
            data-track="file-preview.copy-path"
            className={`${ACTION_BTN} order-11 sm:order-9`}
          >
            <Copy className="size-4 sm:size-3.5" />
            <span className="hidden sm:inline">{t("filePath.preview.copyPath")}</span>
          </button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col overflow-auto p-2 sm:p-6" data-testid="file-quick-preview-content">
          <PreviewBody key={bodyKey} item={item} onDirectory={markDirectory} />
        </div>
      </div>
    </div>,
    document.body,
  );
}

function Loading() {
  return (
    <div className="flex h-40 items-center justify-center text-muted-foreground" data-testid="file-quick-preview-loading">
      <LoaderCircle className="size-5 animate-spin" />
    </div>
  );
}

function Failed({ message }: { message: string }) {
  return (
    <div className="flex flex-col items-center gap-2 p-6 text-center text-sm" data-testid="file-quick-preview-error">
      <FileWarning className="size-8 text-destructive" />
      <p>{message}</p>
    </div>
  );
}

type MediaState = "loading" | "ok" | { failed: string };

/** 内容区分发：按档位选渲染器（切换条目 / 刷新时由父级 key 重挂载，缩放等状态自然复位）。
 *  内联地址的参数取自共享表（inlineBustOf）：平时同地址吃页内缓存，只有刷新过的文件才带新参数 */
function PreviewBody({ item, onDirectory }: { item: QuickPreviewItem; onDirectory: () => void }) {
  const t = useT();
  const inlineSrc = mediaUrls(item.target, inlineBustOf(item.target)).inline;
  if (item.preview === "image" && sourceViewModeOf(item.display) === "svg") {
    return <TextFileBody req={item} path={item.display} inlineSrc={inlineSrc} onDirectory={onDirectory} />;
  }
  if (item.preview === "image") return <MediaBody req={item} kind="image" src={inlineSrc} decodeMsg={t("filePath.preview.decode")} alt={item.display} />;
  if (item.preview === "audio") return <MediaBody req={item} kind="audio" src={inlineSrc} decodeMsg={t("filePath.preview.browserCannotPlay")} name={item.display} />;
  if (item.preview === "video") return <MediaBody req={item} kind="video" src={inlineSrc} decodeMsg={t("filePath.preview.browserCannotPlay")} />;
  if (item.preview === "pdf") return <PdfBody src={inlineSrc} req={item} />;
  return <TextFileBody req={item} path={item.display} inlineSrc={inlineSrc} onDirectory={onDirectory} />;
}

/** 图片 / 音频 / 视频：浏览器原生加载；出错后探测原因、记诊断、按原因给文案 */
function MediaBody({
  req,
  kind,
  src,
  decodeMsg,
  alt,
  name,
}: {
  req: QuickPreviewItem;
  kind: "image" | "audio" | "video";
  src: string;
  decodeMsg: string;
  alt?: string;
  name?: string;
}) {
  const t = useT();
  const [startedAt] = useState(() => Date.now());
  const [state, setState] = useState<MediaState>("loading");

  const onLoaded = () => {
    if (state === "loading") reportOk(req, Date.now() - startedAt);
    setState("ok");
  };
  const onError = async () => {
    const probe = await probeMedia(src);
    reportFail(req, probe.reason, { stage: "media", status: probe.status, type: probe.type, size: probe.size });
    setState({ failed: failMessage(t, probe.reason, probe, req.display, decodeMsg) });
  };

  if (typeof state === "object") return <Failed message={state.failed} />;
  if (kind === "image") {
    return (
      <div className="relative flex h-full min-h-0 flex-1 flex-col">
        {state === "loading" && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
            <Loading />
          </div>
        )}
        {typeof state === "object" ? null : (
          <ZoomableImage src={src} alt={alt ?? req.display} onLoaded={onLoaded} onError={() => void onError()} />
        )}
      </div>
    );
  }
  if (kind === "audio") {
    return (
      <div className="flex h-full min-h-40 flex-col items-center justify-center gap-4 p-4">
        {state === "loading" && <Loading />}
        <div className="w-full max-w-2xl rounded-xl border bg-muted/30 p-4">
          <p className="mb-3 truncate font-mono text-xs text-muted-foreground" title={name}>
            {name}
          </p>
          <audio
            src={src}
            controls
            autoPlay
            data-testid="file-quick-preview-audio"
            onLoadedMetadata={onLoaded}
            onError={() => void onError()}
            className="w-full"
          />
        </div>
      </div>
    );
  }
  return (
    <div className="flex h-full min-h-40 items-center justify-center">
      {state === "loading" && <Loading />}
      <video
        src={src}
        controls
        autoPlay
        playsInline
        data-testid="file-quick-preview-video"
        onLoadedMetadata={onLoaded}
        onError={() => void onError()}
        className={`max-h-full max-w-full rounded-lg ${state === "loading" ? "invisible" : ""}`}
      />
    </div>
  );
}

/** PDF：iframe 的 load 事件对 404 也会触发，所以先用 1 字节探测确认是 200 且类型为 pdf 再嵌入；
 *  探测不过直接按原因给文案（不记“成功”） */
function PdfBody({ src, req }: { src: string; req: QuickPreviewItem }) {
  const t = useT();
  const [state, setState] = useState<"loading" | "ok" | { failed: string }>("loading");
  useEffect(() => {
    let cancelled = false;
    probeMedia(src).then((probe) => {
      if (cancelled) return;
      const isPdf = (probe.status === 200 || probe.status === 206) && /pdf/i.test(probe.type ?? "");
      if (!isPdf) {
        const reason: FailReason = isPdf || probe.reason === "decode" ? "server_error" : probe.reason;
        reportFail(req, reason, { stage: "pdf", status: probe.status, type: probe.type, size: probe.size });
        setState({ failed: failMessage(t, reason, probe, req.display, t("filePath.preview.decode")) });
        return;
      }
      reportOk(req, 0);
      setState("ok");
    });
    return () => {
      cancelled = true;
    };
  }, [src, req, t]);
  if (typeof state === "object") return <Failed message={state.failed} />;
  if (state === "loading") return <Loading />;
  return <iframe src={src} title="pdf" data-testid="file-quick-preview-pdf" className="h-full min-h-60 w-full rounded-lg border-0 bg-white" />;
}

type TextState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "directory" }
  | { kind: "file"; data: TextFile };

const TEXT_HIGHLIGHT_MAX_CHARS = 10_000;

/** 文本类：拉文本；html / markdown / svg 给「预览 / 源码」页签，其余只显示源码。
 *  失败在框内显示（不存在 / 无权限 / 服务端错 / 网络）；目录目标转面板定位 */
function TextFileBody({
  req,
  path,
  inlineSrc,
  onDirectory,
}: {
  req: QuickPreviewItem;
  path: string;
  inlineSrc: string;
  onDirectory: () => void;
}) {
  const t = useT();
  const [startedAt] = useState(() => Date.now());
  const [state, setState] = useState<TextState>({ kind: "loading" });
  const [highlighted, setHighlighted] = useState<string | null>(null);
  const mode = sourceViewModeOf(path);
  const [tab, setTab] = useState<"preview" | "source">("preview");

  useEffect(() => {
    let cancelled = false;
    const load = req.target.kind === "project" ? api.fsFile(req.target.project, req.target.path) : api.fsAbsFile(req.target.path);
    load.then(
      (data) => {
        if (cancelled) return;
        reportOk(req, Date.now() - startedAt);
        setState({ kind: "file", data });
      },
      (err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError) {
          if (err.code === "not_a_file") {
            // 目录：框内显示占位、不关框，只记下标记供「在面板中打开」使用
            onDirectory();
            setState({ kind: "directory" });
            return;
          }
          if (err.code === "not_found" || err.code === "path_escape") {
            const reason: FailReason = err.status === 403 ? "forbidden" : "not_found";
            reportFail(req, reason, { stage: "text", status: err.status, code: err.code });
            setState({ kind: "error", message: t(reason === "forbidden" ? "filePath.preview.forbidden" : "filePath.preview.notFound", { path }) });
            return;
          }
          reportFail(req, "server_error", { stage: "text", status: err.status, code: err.code });
          setState({ kind: "error", message: t("filePath.preview.serverError", { code: err.code }) });
          return;
        }
        reportFail(req, "network", { stage: "text", message: err instanceof Error ? err.message : String(err) });
        setState({ kind: "error", message: t("filePath.preview.network") });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [req, path, onDirectory, t, startedAt]);

  useEffect(() => {
    if (state.kind !== "file" || state.data.binary || state.data.truncated) return;
    const content = state.data.content ?? "";
    const lang = shikiLangOf(path);
    if (!lang || content === "" || content.length > TEXT_HIGHLIGHT_MAX_CHARS) return;
    let cancelled = false;
    highlight(content, lang).then((html) => {
      if (!cancelled && html) setHighlighted(html);
    });
    return () => {
      cancelled = true;
    };
  }, [state, path]);

  if (state.kind === "loading") return <Loading />;
  if (state.kind === "error") return <Failed message={state.message} />;
  if (state.kind === "directory") {
    return (
      <div className="flex flex-col items-center gap-2 p-6 text-center text-sm" data-testid="file-quick-preview-directory">
        <Folder className="size-8 text-muted-foreground" aria-hidden />
        <p>{t("filePath.preview.isDirectory")}</p>
        <p className="text-xs text-muted-foreground">{t("filePath.preview.openInPanel")}</p>
      </div>
    );
  }
  const { data } = state;
  if (data.binary) {
    return <Failed message={`${t("filePath.preview.binary")} · ${formatBytes(data.size)}`} />;
  }
  const content = data.content ?? "";
  const source =
    content === "" ? (
      <p className="p-6 text-center text-sm text-muted-foreground">{t("fileTree.preview.emptyFile")}</p>
    ) : highlighted ? (
      <pre
        data-testid="file-quick-preview-text"
        className="min-h-0 overflow-auto rounded-lg bg-muted/40 p-3 font-mono text-xs leading-relaxed"
        dangerouslySetInnerHTML={{ __html: highlighted }}
      />
    ) : (
      <pre
        data-testid="file-quick-preview-text"
        className="min-h-0 overflow-auto rounded-lg bg-muted/40 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all"
      >
        {content}
      </pre>
    );

  if (mode === null) {
    return (
      <div className="flex min-h-0 flex-col gap-2">
        {data.truncated && <TruncatedNotice size={data.size} />}
        {source}
      </div>
    );
  }

  const preview =
    mode === "html" ? (
      // 沙箱渲染：允许脚本但不给同源权限——脚本跑在隔离源，拿不到登录态与父页面
      <iframe
        srcDoc={content}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        title={path}
        data-testid="file-quick-preview-html"
        className="h-full min-h-80 w-full rounded-lg border bg-white"
      />
    ) : mode === "markdown" ? (
      <div data-testid="file-quick-preview-markdown" className="min-h-0 flex-1 overflow-auto rounded-lg border bg-background p-4">
        <Markdown text={content} />
      </div>
    ) : (
      <ZoomableImage src={inlineSrc} alt={path} />
    );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="file-quick-preview-sourceview" data-mode={mode}>
      <div className="flex shrink-0 items-center gap-1" role="tablist">
        {(["preview", "source"] as const).map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={tab === k}
            data-testid={`file-quick-preview-tab-${k}`}
            data-track="file-preview.tab"
            data-track-detail={k}
            onClick={() => setTab(k)}
            className={`rounded-md px-2.5 py-1 text-xs transition-colors ${tab === k ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground"}`}
          >
            {k === "preview" ? t("filePath.preview.tabPreview") : t("filePath.preview.tabSource")}
          </button>
        ))}
        {mode === "html" && (
          <span className="ml-2 hidden text-[11px] text-muted-foreground sm:inline" title={t("filePath.preview.sandboxedHint")}>
            {t("filePath.preview.sandboxedHint")}
          </span>
        )}
        {data.truncated && <span className="ml-auto text-[11px] text-amber-700 dark:text-amber-400">{t("fileTree.preview.truncatedSuffix")}</span>}
      </div>
      {tab === "preview" && data.truncated && <TruncatedNotice size={data.size} />}
      {tab === "preview" ? preview : source}
    </div>
  );
}

function TruncatedNotice({ size }: { size: number }) {
  const t = useT();
  return (
    <div data-testid="file-quick-preview-truncated" className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
      {t("filePath.preview.truncated", { size: formatBytes(size) })}
    </div>
  );
}
