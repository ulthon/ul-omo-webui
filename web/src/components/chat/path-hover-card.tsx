// 悬停小窗预览（2026-12-18）：鼠标放到路径链接上约 150ms 弹出，下方放不下自动翻到上方（radix HoverCard
// 自带碰撞翻转；鼠标移到小窗上不关，离开才关）。窄视口（手机档）不启用，点击行为照旧。
// 内容按 stat 结果分（lib/path-open 的缓存，与点击共用一份）：目录 / 不存在一句话；文件按档位——图片缩略图、
// 文本开头几十行（只取前 32KB，高亮同预览层）、PDF / 音视频 / 二进制只列类型与大小。小窗内点击 = 触发元素
// 的打开动作（onOpen），打开后小窗自关。复用方：聊天路径链接 FilePathLink、工具卡片路径 ToolPathLink。
// 缩略图地址平时不带参数（2026-12-21，同页内同地址的图片被浏览器页内内存缓存按地址复用，服务端缓存头管不着，
// 同地址再悬停吃缓存）；缩略图旁的刷新钮给该文件换新参数（lib/preview-inline-bust，与预览弹框 / 面板预览共用一张表）。
import { useEffect, useState, type ReactNode } from "react";
import { HoverCard } from "radix-ui";
import { FileAudio, FileText, FileVideo, FileWarning, Folder, LoaderCircle, Package, RefreshCw } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import type { FileTarget } from "@/lib/file-target";
import { bustInline, inlineBustOf } from "@/lib/preview-inline-bust";
import { statTarget, type PathStat } from "@/lib/path-open";
import type { PathPreview } from "@/components/chat/path-detect";
import { formatBytes } from "@/components/file-tree/file-tree-logic";
import { shikiLangOf } from "@/components/file-tree/preview-git-badge";
import { highlight } from "@/lib/highlight-client";
import { useIsMobile } from "@/lib/use-is-mobile";
import { useT } from "@/i18n/i18n";

/** 文本只取开头这么多字节（服务端 maxBytes），够看个大概 */
const HOVER_MAX_BYTES = 32 * 1024;
/** 文本只显示前这么多行 */
const HOVER_LINES = 40;
/** 超过此长度不做高亮（与预览层一致） */
const HOVER_HIGHLIGHT_MAX_CHARS = 10_000;
/** 不弹小窗的窄视口（触屏档）：手机上没有悬停，点击行为照旧 */
const HOVER_DISABLE_QUERY = "(max-width: 639.98px)";

function inlineUrlOf(target: FileTarget): string {
  const bust = inlineBustOf(target);
  if (target.kind === "project") return api.fsDownloadUrl(target.project, target.path, { inline: true, bust });
  return api.fsAbsRawUrl(target.path, { inline: true, bust });
}

export function PathHoverCard({
  target,
  display,
  preview,
  onOpen,
  children,
}: {
  /** 定位目标；null（相对路径没有活跃项目）不弹 */
  target: FileTarget | null;
  display: string;
  /** 字面预览档位；null 按 text（stat 说是文件的无扩展名路径） */
  preview: PathPreview | null;
  /** 小窗内点击的动作（与触发元素点击一致） */
  onOpen: () => void;
  children: ReactNode;
}) {
  const disabled = useIsMobile(HOVER_DISABLE_QUERY) || target === null;
  const [open, setOpen] = useState(false);
  if (disabled) return <>{children}</>;
  return (
    <HoverCard.Root open={open} onOpenChange={setOpen} openDelay={150} closeDelay={200}>
      <HoverCard.Trigger asChild>{children}</HoverCard.Trigger>
      <HoverCard.Portal>
        <HoverCard.Content
          data-testid="path-hover-card"
          onClick={() => {
            setOpen(false);
            onOpen();
          }}
          side="bottom"
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className="z-50 w-96 max-w-[90vw] cursor-pointer overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-md outline-hidden"
          style={{ maxHeight: "min(420px, var(--radix-hover-card-content-available-height))" }}
        >
          <HoverCardBody target={target} display={display} preview={preview ?? "text"} />
        </HoverCard.Content>
      </HoverCard.Portal>
    </HoverCard.Root>
  );
}

/** 小窗内容（导出供单测直渲染；悬停触发本身在真浏览器验证）：按 stat 结果分流 */
export function HoverCardBody({ target, display, preview }: { target: FileTarget; display: string; preview: PathPreview }) {
  const t = useT();
  const [stat, setStat] = useState<PathStat | null | undefined>(undefined);
  // 缩略图地址：挂载时从共享表取（平时不带参数，同地址吃页内缓存）；刷新钮给该文件换新参数后重取，key 变了缩略图重挂
  const [imageSrc, setImageSrc] = useState(() => inlineUrlOf(target));
  useEffect(() => {
    let cancelled = false;
    statTarget(target).then((st) => {
      if (!cancelled) setStat(st);
    });
    return () => {
      cancelled = true;
    };
  }, [target]);
  const slash = Math.max(display.lastIndexOf("/"), display.lastIndexOf("\\"));
  const fileName = slash >= 0 ? display.slice(slash + 1) : display;
  const dirPath = slash > 0 ? display.slice(0, slash) : "";
  // 第二行提示：文件 / 目录各自点击动作；stat 没回来之前不提示
  const hint =
    stat === undefined ? null : stat === null || stat.kind === "file" ? t("filePath.hover.clickToOpen") : stat.kind === "directory" ? t("filePath.hover.clickToReveal") : null;
  return (
    <div className="flex flex-col gap-1 p-3 text-xs">
      <div className="flex shrink-0 items-baseline gap-2">
        <span className="min-w-0 truncate font-medium text-foreground" title={display}>
          {fileName}
        </span>
        {stat !== undefined && stat !== null && stat.kind === "file" && (
          <span className="shrink-0 text-muted-foreground">{formatBytes(stat.size)}</span>
        )}
        {hint !== null && <span className="ml-auto shrink-0 text-muted-foreground">{hint}</span>}
        {stat !== undefined && stat !== null && stat.kind === "file" && preview === "image" && (
          <button
            type="button"
            onClick={(e) => {
              // 小窗整体点击 = 打开预览，刷新只换图不打开
              e.stopPropagation();
              bustInline(target);
              setImageSrc(inlineUrlOf(target));
            }}
            aria-label={t("filePath.preview.reload")}
            title={t("filePath.preview.reload")}
            data-testid="path-hover-reload"
            data-track="file-preview.reload"
            className="flex size-6 shrink-0 items-center justify-center self-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <RefreshCw className="size-3.5" />
          </button>
        )}
      </div>
      <div className="shrink-0 truncate font-mono text-[11px] text-muted-foreground" title={display}>
        {dirPath === "" ? display : dirPath}
      </div>
      <div className="min-h-0 overflow-auto">
        {stat === undefined ? (
          <Loading />
        ) : stat === null ? (
          <Note icon={<FileWarning className="size-4 text-destructive" />} text={t("filePath.preview.network")} />
        ) : stat.kind === "directory" ? (
          <Note icon={<Folder className="size-4 text-muted-foreground" />} text={t("filePath.hover.directory")} />
        ) : stat.kind === "missing" ? (
          <Note icon={<FileWarning className="size-4 text-destructive" />} text={t("filePath.preview.notFound", { path: display })} />
        ) : preview === "image" ? (
          <ImagePeek key={imageSrc} src={imageSrc} alt={display} />
        ) : preview !== "text" ? (
          <MetaPeek
            label={t(preview === "pdf" ? "filePath.hover.kindPdf" : preview === "audio" ? "filePath.hover.kindAudio" : "filePath.hover.kindVideo")}
            icon={preview === "pdf" ? <FileText className="size-4" /> : preview === "audio" ? <FileAudio className="size-4" /> : <FileVideo className="size-4" />}
          />
        ) : (
          <FilePeek target={target} display={display} />
        )}
      </div>
    </div>
  );
}

function Loading() {
  return (
    <div className="flex h-16 items-center justify-center text-muted-foreground" data-testid="path-hover-loading">
      <LoaderCircle className="size-4 animate-spin" />
    </div>
  );
}

function Note({ icon, text }: { icon: ReactNode; text: string }) {
  return (
    <div className="flex items-start gap-2 py-2 text-muted-foreground" data-testid="path-hover-note">
      <span className="mt-0.5 shrink-0">{icon}</span>
      <span className="min-w-0 break-all">{text}</span>
    </div>
  );
}

type PeekState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "meta"; label: string }
  | { kind: "text"; content: string; longer: boolean };

/** 文本文件小样：拉前 32KB 显示前 40 行（二进制只列类型；失败给文案） */
function FilePeek({ target, display }: { target: FileTarget; display: string }) {
  const t = useT();
  const [state, setState] = useState<PeekState>({ kind: "loading" });
  const [highlighted, setHighlighted] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const opts = { maxBytes: HOVER_MAX_BYTES };
    const load = target.kind === "project" ? api.fsFile(target.project, target.path, opts) : api.fsAbsFile(target.path, opts);
    load.then(
      (data) => {
        if (cancelled) return;
        if (data.binary) {
          setState({ kind: "meta", label: t("filePath.preview.binary") });
          return;
        }
        // 字节截断可能切在多字节字符中间，去掉尾部替换符
        const content = ((data.content ?? "") as string).replace(/\uFFFD+$/, "");
        const lines = content.split("\n");
        setState({ kind: "text", content: lines.slice(0, HOVER_LINES).join("\n"), longer: data.truncated || lines.length > HOVER_LINES });
      },
      (err: unknown) => {
        if (cancelled) return;
        if (err instanceof ApiError) {
          if (err.code === "not_a_file") {
            setState({ kind: "error", message: t("filePath.hover.directory") });
            return;
          }
          if (err.code === "not_found" || err.code === "path_escape") {
            setState({ kind: "error", message: t(err.status === 403 ? "filePath.preview.forbidden" : "filePath.preview.notFound", { path: display }) });
            return;
          }
        }
        setState({ kind: "error", message: t("filePath.preview.network") });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [target, display, t]);

  useEffect(() => {
    if (state.kind !== "text" || state.content === "" || state.content.length > HOVER_HIGHLIGHT_MAX_CHARS) return;
    const lang = shikiLangOf(display);
    if (!lang) return;
    let cancelled = false;
    highlight(state.content, lang).then((html) => {
      if (!cancelled && html) setHighlighted(html);
    });
    return () => {
      cancelled = true;
    };
  }, [state, display]);

  if (state.kind === "loading") return <Loading />;
  if (state.kind === "error") return <Note icon={<FileWarning className="size-4 text-destructive" />} text={state.message} />;
  if (state.kind === "meta") return <MetaPeek label={state.label} icon={<Package className="size-4" />} />;
  return (
    <div className="flex flex-col gap-1">
      {state.content === "" ? (
        <p className="py-2 text-center text-muted-foreground">{t("fileTree.preview.emptyFile")}</p>
      ) : (
        <pre
          data-testid="path-hover-text"
          className="max-h-60 overflow-auto rounded-md bg-muted/40 p-2 font-mono text-[11px] leading-relaxed"
          {...(highlighted ? { dangerouslySetInnerHTML: { __html: highlighted } } : { children: state.content })}
        />
      )}
      {state.longer && <div className="text-[11px] text-muted-foreground">{t("filePath.hover.openFull")}</div>}
    </div>
  );
}

function MetaPeek({ label, icon }: { label: string; icon: ReactNode }) {
  return (
    <div className="flex items-center gap-2 py-2 text-muted-foreground" data-testid="path-hover-meta">
      <span className="shrink-0">{icon}</span>
      <span>{label}</span>
    </div>
  );
}

function ImagePeek({ src, alt }: { src: string; alt: string }) {
  const t = useT();
  const [state, setState] = useState<"loading" | "ok" | "failed">("loading");
  return (
    <div className="relative flex min-h-16 items-center justify-center">
      {state === "loading" && <Loading />}
      {state === "failed" ? (
        <Note icon={<FileWarning className="size-4 text-destructive" />} text={t("filePath.preview.decode")} />
      ) : (
        <img
          src={src}
          alt={alt}
          onLoad={() => setState("ok")}
          onError={() => setState("failed")}
          data-testid="path-hover-image"
          className={`max-h-60 max-w-full rounded-md object-contain ${state === "loading" ? "invisible" : ""}`}
        />
      )}
    </div>
  );
}
