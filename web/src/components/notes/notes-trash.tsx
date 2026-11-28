// 回收站卡片（2026-11-28 回收站并入主列表）：复用 NoteFlatCard 的全文平铺形态——与活动
// 列表同款卡片，只读（onClick 缺省：回收站里不就地编辑，编辑一条已删除的笔记语义不清），
// 底部时间行改为「删除于 xx」，行内动作换成恢复 / 彻底删除（复制 / 导出沿用卡片自带）。
// 恢复 / 彻底删除的请求与提示由宿主（notes-view）经回调持有。
import { RotateCcw, Trash2 } from "lucide-react";
import { useT } from "@/i18n/i18n";
import { NoteFlatCard } from "./note-flat-card";
import type { NoteListItem } from "./notes-api";
import { deriveDisplayTitle, relTime } from "./notes-logic";

const ACTION_BTN =
  "flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/60";

export function TrashNoteCard({
  note,
  project,
  onRestore,
  onPurge,
}: {
  note: NoteListItem;
  /** 所属项目：附件条目的服务地址按项目定位 */
  project: string;
  onRestore: (note: NoteListItem) => void;
  onPurge: (note: NoteListItem) => void;
}) {
  const t = useT();
  const title = deriveDisplayTitle(note.title, note.preview, t("notes.view.untitled"));
  const restoreLabel = t("notes.trash.restoreItem", { title });
  const purgeLabel = t("notes.trash.purgeItem", { title });
  return (
    <NoteFlatCard
      note={note}
      project={project}
      timeLabel={t("notes.trash.deletedAt", { time: relTime(note.deletedAt) })}
      testid="trash-item"
      footerExtra={
        <>
          <button
            type="button"
            onClick={() => onRestore(note)}
            aria-label={restoreLabel}
            title={restoreLabel}
            data-testid={`note-restore-${note.id}`}
            className={`${ACTION_BTN} hover:text-foreground`}
          >
            <RotateCcw className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={() => onPurge(note)}
            aria-label={purgeLabel}
            title={purgeLabel}
            data-testid={`note-purge-${note.id}`}
            className={`${ACTION_BTN} hover:text-destructive`}
          >
            <Trash2 className="size-3.5" />
          </button>
        </>
      }
    />
  );
}
