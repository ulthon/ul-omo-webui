// 笔记平铺卡片（2026-11-07 平铺直编批）：列表即全文的展示形态——标题+正文全文平铺
// 摊开（正文纯文本换行语义 whitespace-pre-wrap，不走 Markdown），无折叠无摘要。
// 单击卡片任意处进入就地编辑（宿主把卡片换成 NoteInlineEditor，同容器同密度，
// 无形态跳变）；onClick 缺省为只读卡片（回收站：全文可看不可改，无点击态）。
// 操作按钮与拖拽手柄由宿主以 footerExtra/dragHandle 注入（页签全量，
// 总览精简）。timeLabel 覆盖底部时间行文案（回收站显示「删除于 xx」）。导出 .md / 复制的文本组装也在此（与展示同源；附件路径行随正文一起复制/
// 导出，粘到对话框智能体按路径读取）。附件条目行（2026-11-26）：文件名新标签页预览/下载 +
// 复制路径。
import { Copy, CopyPlus, Download } from "lucide-react";
import { useT } from "@/i18n/i18n";
import { copyText } from "@/lib/clipboard";
import { useUiStore } from "@/stores/ui";
import { appendNoteAttachmentLines, deriveDisplayTitle, relTime } from "./notes-logic";
import { NoteAttachmentItem } from "./note-attachment-item";
import type { NoteListItem } from "./notes-api";

/** 导出单条 .md 的文本组装：标题作一级标题，正文原样（纯文本语义）；标题空则只有正文；
 * 末尾追加附件路径行 */
export function noteToMarkdown(note: NoteListItem): string {
  const title = note.title.trim();
  const body = title.length > 0 ? `# ${title}\n\n${note.content}` : note.content;
  return appendNoteAttachmentLines(body, note.attachments);
}

/** 复制「标题+内容」的文本组装（与导出同形，便于粘贴到任何地方） */
export function noteTitleContentText(note: NoteListItem): string {
  return noteToMarkdown(note).trim();
}

/** 导出文件名：展示标题去文件系统危险字符，空白回退 note */
export function noteExportFilename(note: NoteListItem, untitledLabel: string): string {
  const display = deriveDisplayTitle(note.title, note.preview, untitledLabel);
  const safe = display.replace(/[\\/:*?\"<>|]/g, "_").trim();
  return `${safe.length > 0 ? safe : "note"}.md`;
}

export function downloadNoteMarkdown(note: NoteListItem, untitledLabel: string): void {
  const blob = new Blob([noteToMarkdown(note)], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = noteExportFilename(note, untitledLabel);
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

const ACTION_BTN =
  "flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground";

/** 平铺卡片。onClick 由宿主提供（进入就地编辑），缺省只读；footerExtra 注入宿主特有动作。 */
export function NoteFlatCard({
  note,
  project,
  onClick,
  timeLabel,
  footerExtra,
  dragHandle,
  testid = "note-item",
}: {
  note: NoteListItem;
  /** 所属项目：附件条目的服务地址按项目定位 */
  project: string;
  /** 进入就地编辑；缺省为只读卡片（无点击态、不可编辑） */
  onClick?: () => void;
  /** 底部时间行文案覆盖；缺省为更新时间 */
  timeLabel?: string;
  footerExtra?: React.ReactNode;
  dragHandle?: React.ReactNode;
  testid?: string;
}) {
  const t = useT();
  const showToast = useUiStore((s) => s.showToast);
  const pushGlobalError = useUiStore((s) => s.pushGlobalError);
  const untitled = t("notes.view.untitled");
  const displayTitle = deriveDisplayTitle(note.title, note.preview, untitled);
  const clickable = onClick !== undefined;
  const timeText = timeLabel ?? relTime(note.updatedAt);

  const copyContent = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const ok = await copyText(appendNoteAttachmentLines(note.content, note.attachments));
    showToast(t(ok ? "notes.view.copiedToast" : "notes.view.copyFailed"), ok ? "info" : "error");
  };
  const copyTitleContent = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const ok = await copyText(noteTitleContentText(note));
    showToast(t(ok ? "notes.view.copiedToast" : "notes.view.copyFailed"), ok ? "info" : "error");
  };
  const exportMd = (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      downloadNoteMarkdown(note, untitled);
    } catch {
      pushGlobalError(t("notes.view.copyFailed"));
    }
  };

  return (
    <div
      onClick={onClick}
      className={`flex flex-col gap-1.5 rounded-lg border bg-background px-3 py-2.5 transition-colors hover:border-muted-foreground/30${clickable ? " cursor-text" : ""}`}
      data-testid={testid}
      data-note-id={note.id}
    >
      <div className="flex items-start gap-1">
        {dragHandle}
        {clickable ? (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onClick();
            }}
            aria-label={t("notes.view.editHint", { title: displayTitle })}
            className="min-w-0 flex-1 cursor-text text-left"
          >
            <span className="block whitespace-pre-wrap break-words text-sm font-medium leading-relaxed">
              {displayTitle}
            </span>
          </button>
        ) : (
          <span className="min-w-0 flex-1 text-left">
            <span className="block whitespace-pre-wrap break-words text-sm font-medium leading-relaxed">{displayTitle}</span>
          </span>
        )}
      </div>
      <span className={`min-w-0 text-left${clickable ? " cursor-text" : ""}`}>
        {note.content.trim().length > 0 && (
          <span className="block whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground/90">
            {note.content}
          </span>
        )}
      </span>
      {note.attachments.length > 0 && (
        <span className="flex flex-wrap gap-1" data-testid="note-attachments">
          {note.attachments.map((a) => (
            <NoteAttachmentItem key={a.path} attachment={a} project={project} />
          ))}
        </span>
      )}
      <div className="flex items-center gap-1.5">
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          {note.tags.slice(0, 4).map((tag) => (
            <span key={tag} className="rounded bg-muted px-1 py-px text-[10px] text-muted-foreground">
              {tag}
            </span>
          ))}
          <span className="text-[10px] text-muted-foreground">{timeText}</span>
        </span>
        <span className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={(e) => void copyContent(e)}
            aria-label={t("notes.view.copyContent")}
            title={t("notes.view.copyContent")}
            data-testid={`note-copy-content-${note.id}`}
            className={ACTION_BTN}
          >
            <Copy className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={(e) => void copyTitleContent(e)}
            aria-label={t("notes.view.copyTitleContent")}
            title={t("notes.view.copyTitleContent")}
            data-testid={`note-copy-title-content-${note.id}`}
            className={ACTION_BTN}
          >
            <CopyPlus className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={exportMd}
            aria-label={t("notes.view.exportMd")}
            title={t("notes.view.exportMd")}
            data-testid={`note-export-md-${note.id}`}
            className={ACTION_BTN}
          >
            <Download className="size-3.5" />
          </button>
          {footerExtra}
        </span>
      </div>
    </div>
  );
}
