// 笔记附件条目（2026-11-26）：卡片与行内编辑器共用的单个附件展示——文件名链接（新标签页
// 打开：位图/PDF 浏览器预览、其余下载）+ 体积 + 复制路径；编辑器另传 onRemove 显示移除钮
//（只改草稿清单，文件由服务端在保存时删）。卡片整体点击进入编辑，条目内交互一律
// stopPropagation。
import { Copy, X } from "lucide-react";
import { useT } from "@/i18n/i18n";
import { copyText } from "@/lib/clipboard";
import { useUiStore } from "@/stores/ui";
import { notesApi, type NoteAttachment } from "./notes-api";
import { formatAttachmentBytes } from "./notes-logic";

const ITEM_CLASS = "flex max-w-full items-center gap-1 rounded-md border bg-muted/30 py-0.5 pl-1.5 pr-0.5 text-xs";
const BTN_CLASS =
  "flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground";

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
  const copyPath = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const ok = await copyText(attachment.path);
    showToast(t(ok ? "notes.edit.attachmentPathCopied" : "notes.view.copyFailed"), ok ? "info" : "error");
  };
  return (
    <span className={ITEM_CLASS} data-testid={testid} data-path={attachment.path}>
      <a
        href={notesApi.attachmentUrl(project, attachment.path)}
        target="_blank"
        rel="noopener noreferrer"
        title={attachment.path}
        onClick={(e) => e.stopPropagation()}
        data-testid={`${testid}-link`}
        className="max-w-48 truncate text-primary hover:underline"
      >
        {attachment.name}
      </a>
      <span className="shrink-0 text-[10px] text-muted-foreground">{formatAttachmentBytes(attachment.bytes)}</span>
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
