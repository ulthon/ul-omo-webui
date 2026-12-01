// 快速预览层（2026-12-01 聊天路径预览）：聊天路径后的常显图标点击 → 全屏半透明黑底模态，
// 不离开聊天。按档位渲染：image 放大 / audio、video 浏览器原生播放器 / pdf iframe /
// text 只读等宽 + 高亮（2MB 截断提示）。顶部一行：路径（项目外徽标）+ 下载 / 在面板中打开 /
// 复制路径 / 关闭。Esc / 点遮罩关闭。
// 数据源按目标：project → /api/fs/file + /api/fs/download?inline=1；absolute → /api/fs/abs/*。
// 媒体档位不先读文本（省 2MB 读），直接给 src，onError 兜底提示；文本档位走 fsFile/fsAbsFile，
// 目录（not_a_file）→ 提示并转面板定位。shell 挂载一次，ui store quickPreview 驱动，seq 变化重挂载。
import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Download, ExternalLink, Copy, X, LoaderCircle, FileWarning } from "lucide-react";
import { api, ApiError, type FsAbsFileResponse, type FsFileResponse } from "@/lib/api";
import type { FileTarget, QuickPreviewRequest } from "@/lib/file-target";
import { copyText } from "@/lib/clipboard";
import { useT } from "@/i18n/i18n";
import { useUiStore } from "@/stores/ui";
import { highlight } from "@/lib/highlight-client";
import { shikiLangOf } from "@/components/file-tree/preview-git-badge";
import { formatBytes } from "@/components/file-tree/file-tree-logic";

type TextFile = FsFileResponse | FsAbsFileResponse;

/** 目标 → 下载 / 内联字节流地址（项目内走 download 端点，项目外走 abs/raw） */
function mediaUrls(target: FileTarget): { download: string; inline: string } {
  if (target.kind === "project") {
    return {
      download: api.fsDownloadUrl(target.project, target.path),
      inline: api.fsDownloadUrl(target.project, target.path, { inline: true }),
    };
  }
  return { download: api.fsAbsRawUrl(target.path), inline: api.fsAbsRawUrl(target.path, { inline: true }) };
}

export function FileQuickPreview() {
  const req = useUiStore((s) => s.quickPreview);
  if (req === null) return null;
  return <PreviewModal key={req.seq} req={req} />;
}

function PreviewModal({ req }: { req: QuickPreviewRequest }) {
  const t = useT();
  const close = useUiStore((s) => s.closeQuickPreview);
  const requestFileReveal = useUiStore((s) => s.requestFileReveal);
  const showToast = useUiStore((s) => s.showToast);
  const urls = mediaUrls(req.target);
  const display = req.display;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);

  const revealInPanel = () => {
    close();
    requestFileReveal(req.target);
  };
  const copyPath = async () => {
    const ok = await copyText(display);
    showToast(ok ? t("filePath.preview.pathCopied") : t("filePath.preview.copyFailed"), ok ? "info" : "error");
  };
  const notifyAndClose = useCallback(
    (message: string, reveal: boolean) => {
      close();
      showToast(message);
      if (reveal) requestFileReveal(req.target);
    },
    [close, showToast, requestFileReveal, req.target],
  );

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
        <header className="flex shrink-0 items-center gap-1.5 border-b px-2 py-1.5 sm:gap-2 sm:px-3">
          {req.target.kind === "absolute" && (
            <span
              data-testid="file-quick-preview-outside"
              className="shrink-0 rounded border border-amber-500/50 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-400"
            >
              {t("filePath.preview.outsideProject")}
            </span>
          )}
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground" title={display} data-testid="file-quick-preview-path">
            {display}
          </span>
          <a
            href={urls.download}
            data-testid="file-quick-preview-download"
            className="flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <Download className="size-3.5" />
            <span className="hidden sm:inline">{t("filePath.preview.download")}</span>
          </a>
          <button
            type="button"
            onClick={revealInPanel}
            data-testid="file-quick-preview-reveal"
            className="flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <ExternalLink className="size-3.5" />
            <span className="hidden sm:inline">{t("filePath.preview.openInPanel")}</span>
          </button>
          <button
            type="button"
            onClick={() => void copyPath()}
            data-testid="file-quick-preview-copy"
            aria-label={t("filePath.preview.copyPath")}
            className="flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <Copy className="size-3.5" />
            <span className="hidden sm:inline">{t("filePath.preview.copyPath")}</span>
          </button>
          <button
            type="button"
            onClick={close}
            autoFocus
            aria-label={t("filePath.preview.close")}
            data-testid="file-quick-preview-close"
            className="flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-auto p-2 sm:p-6" data-testid="file-quick-preview-content">
          {req.preview === "image" && <ImageBody src={urls.inline} alt={display} />}
          {req.preview === "audio" && <AudioBody src={urls.inline} name={display} />}
          {req.preview === "video" && <VideoBody src={urls.inline} />}
          {req.preview === "pdf" && <PdfBody src={urls.inline} />}
          {req.preview === "text" && <TextBody target={req.target} path={display} onError={notifyAndClose} />}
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

function ImageBody({ src, alt }: { src: string; alt: string }) {
  const t = useT();
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  return (
    <div className="flex h-full min-h-40 items-center justify-center">
      {state === "loading" && <Loading />}
      {state === "error" && <Failed message={t("filePath.preview.loadFailed")} />}
      {state !== "error" && (
        <img
          src={src}
          alt={alt}
          data-testid="file-quick-preview-image"
          onLoad={() => setState("ok")}
          onError={() => setState("error")}
          className={`max-h-full max-w-full rounded-lg object-contain ${state === "loading" ? "invisible" : ""}`}
        />
      )}
    </div>
  );
}

function AudioBody({ src, name }: { src: string; name: string }) {
  const t = useT();
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  return (
    <div className="flex h-full min-h-40 flex-col items-center justify-center gap-4 p-4">
      {state === "loading" && <Loading />}
      {state === "error" && <Failed message={t("filePath.preview.browserCannotPlay")} />}
      {state !== "error" && (
        <div className="w-full max-w-2xl rounded-xl border bg-muted/30 p-4">
          <p className="mb-3 truncate font-mono text-xs text-muted-foreground" title={name}>
            {name}
          </p>
          <audio
            src={src}
            controls
            autoPlay
            data-testid="file-quick-preview-audio"
            onLoadedMetadata={() => setState("ok")}
            onError={() => setState("error")}
            className="w-full"
          />
        </div>
      )}
    </div>
  );
}

function VideoBody({ src }: { src: string }) {
  const t = useT();
  const [state, setState] = useState<"loading" | "ok" | "error">("loading");
  return (
    <div className="flex h-full min-h-40 items-center justify-center">
      {state === "loading" && <Loading />}
      {state === "error" && <Failed message={t("filePath.preview.browserCannotPlay")} />}
      {state !== "error" && (
        <video
          src={src}
          controls
          autoPlay
          playsInline
          data-testid="file-quick-preview-video"
          onLoadedMetadata={() => setState("ok")}
          onError={() => setState("error")}
          className={`max-h-full max-w-full rounded-lg ${state === "loading" ? "invisible" : ""}`}
        />
      )}
    </div>
  );
}

function PdfBody({ src }: { src: string }) {
  return (
    <iframe
      src={src}
      title="pdf"
      data-testid="file-quick-preview-pdf"
      className="h-full min-h-60 w-full rounded-lg border-0 bg-white"
    />
  );
}

type TextState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "file"; data: TextFile };

const TEXT_HIGHLIGHT_MAX_CHARS = 10_000;

function TextBody({
  target,
  path,
  onError,
}: {
  target: FileTarget;
  path: string;
  /** 目录 / 不存在等：提示并关闭（目录同时转面板定位） */
  onError: (message: string, reveal: boolean) => void;
}) {
  const t = useT();
  const [state, setState] = useState<TextState>({ kind: "loading" });
  const [highlighted, setHighlighted] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const load = target.kind === "project" ? api.fsFile(target.project, target.path) : api.fsAbsFile(target.path);
    load.then(
      (data) => {
        if (!cancelled) setState({ kind: "file", data });
      },
      (err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError) {
          if (err.code === "not_a_file") {
            onError(t("filePath.preview.isDirectory"), true);
            return;
          }
          if (err.code === "not_found" || err.code === "path_escape") {
            onError(t("filePath.preview.notFound", { path }), false);
            return;
          }
        }
        setState({ kind: "error", message: err instanceof Error ? err.message : t("filePath.preview.loadFailed") });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [target, path, onError, t]);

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
  const { data } = state;
  if (data.binary) {
    return <Failed message={`${t("filePath.preview.binary")} · ${formatBytes(data.size)}`} />;
  }
  return (
    <div className="flex min-h-0 flex-col gap-2">
      {data.truncated && (
        <div data-testid="file-quick-preview-truncated" className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
          {t("filePath.preview.truncated", { size: formatBytes(data.size) })}
        </div>
      )}
      {data.content === "" ? (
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
          {data.content}
        </pre>
      )}
    </div>
  );
}
