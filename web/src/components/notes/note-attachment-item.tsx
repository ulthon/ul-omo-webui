// 笔记附件条目（2026-11-26）：卡片与行内编辑器共用的单个附件展示——文件名 + 体积 + 下载 + 复制路径；
// 编辑器另传 onRemove 显示移除钮（只改草稿清单，文件由服务端在保存时删）。卡片整体点击进入编辑，
// 条目内交互一律 stopPropagation。
// 点文件名（2026-12-03）：有可预览档位（位图/音视频/PDF/有扩展名的文本，档位判定同聊天路径预览）
// 走聊天同款快速预览层——附件 path 是服务器绝对路径，直接当 absolute 目标喂给 /api/fs/abs/*，
// 服务端不动；无扩展名不可预览的退回新标签页下载（服务端 attachment）。「下载」图标恒在。
import { Copy, Download, X } from "lucide-react";
import { useT } from "@/i18n/i18n";
import { copyText } from "@/lib/clipboard";
import type { QuickPreviewItem } from "@/lib/file-target";
import { useUiStore } from "@/stores/ui";
import { notesApi, type NoteAttachment } from "./notes-api";
import { attachmentPreviewKind, formatAttachmentBytes } from "./notes-logic";

const ITEM_CLASS = "flex max-w-full items-center gap-1 rounded-md border bg-muted/30 py-0.5 pl-1.5 pr-0.5 text-xs";
const BTN_CLASS =
  "flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground";

/**
 * 同一篇笔记的附件成组（2026-12-03 左右切换）：向上找到包含多个附件条目的最近容器，按 DOM 顺序收集
 * 可预览条目（data-path + data-preview-kind）；只有自己一个时就是单项。附件 path 是服务端绝对路径，
 * 一律当 absolute 目标（与单条打开口径一致）。
 */
function collectAttachmentItems(link: HTMLAnchorElement): QuickPreviewItem[] {
  let scope: Element | null = link.parentElement;
  while (scope && scope !== document.body && scope.querySelectorAll("[data-testid='note-attachment-item']").length < 2) scope = scope.parentElement;
  const nodes = Array.from((scope ?? link.parentElement ?? document).querySelectorAll<HTMLElement>("[data-testid='note-attachment-item']"));
  const out: QuickPreviewItem[] = [];
  for (const el of nodes) {
    const path = el.getAttribute("data-path");
    const kind = el.getAttribute("data-preview-kind") as QuickPreviewItem["preview"] | null;
    if (!path || kind === null) continue;
    out.push({ target: { kind: "absolute", path }, display: path, preview: kind });
  }
  return out;
}

export function NoteAttachmentItem({
  attachment,
  project,
  onRemove,
  testid = "note-attachment-item",
}: {
  attachment: NoteAttachment;
  /** 所属项目（附件服务地址按项目定位目录） */
  project: string;
  onRemove?: (path: string) => void;
  testid?: string;
}) {
  const t = useT();
  const showToast = useUiStore((s) => s.showToast);
  const openQuickPreview = useUiStore((s) => s.openQuickPreview);
  const previewKind = attachmentPreviewKind(attachment.path);
  const copyPath = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const ok = await copyText(attachment.path);
    showToast(t(ok ? "notes.edit.attachmentPathCopied" : "notes.view.copyFailed"), ok ? "info" : "error");
  };
  const nameTitle = previewKind === null ? t("notes.edit.attachmentDownload") : t("notes.edit.attachmentPreview");
  return (
    <span className={ITEM_CLASS} data-testid={testid} data-path={attachment.path} data-preview-kind={previewKind ?? undefined}>
      <a
        href={notesApi.attachmentUrl(project, attachment.path)}
        target="_blank"
        rel="noopener noreferrer"
        title={nameTitle}
        aria-label={`${nameTitle}: ${attachment.name}`}
        onClick={(e) => {
          e.stopPropagation();
          if (previewKind === null) return;
          e.preventDefault();
          const items = collectAttachmentItems(e.currentTarget);
          const mine = items.findIndex((it) => it.display === attachment.path);
          openQuickPreview(items.length > 0 ? items : { target: { kind: "absolute", path: attachment.path }, display: attachment.path, preview: previewKind }, mine >= 0 ? mine : 0);
        }}
        data-testid={`${testid}-link`}
        className="max-w-48 truncate text-primary hover:underline"
      >
        {attachment.name}
      </a>
      <span className="shrink-0 text-[10px] text-muted-foreground">{formatAttachmentBytes(attachment.bytes)}</span>
      <a
        href={notesApi.attachmentUrl(project, attachment.path)}
        download
        aria-label={t("notes.edit.attachmentDownload")}
        title={t("notes.edit.attachmentDownload")}
        onClick={(e) => e.stopPropagation()}
        data-testid={`${testid}-download`}
        className={BTN_CLASS}
      >
        <Download className="size-3.5" />
      </a>
      <button
        type="button"
        onClick={(e) => void copyPath(e)}
        aria-label={t("notes.edit.attachmentCopyPath")}
        title={t("notes.edit.attachmentCopyPath")}
        data-testid={`${testid}-copy-path`}
        className={BTN_CLASS}
      >
        <Copy className="size-3.5" />
      </button>
      {onRemove !== undefined && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onRemove(attachment.path);
          }}
          aria-label={t("notes.edit.attachmentRemove")}
          title={t("notes.edit.attachmentRemove")}
          data-testid={`${testid}-remove`}
          className={`${BTN_CLASS} hover:text-destructive`}
        >
          <X className="size-3.5" />
        </button>
      )}
    </span>
  );
}
