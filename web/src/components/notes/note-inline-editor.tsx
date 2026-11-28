// 笔记行内编辑器（r11 todo7）：列表行点击就地展开，收起/点外部自动保存（存量 PUT、
// 新建 POST），无详情页、无保存按钮。noteId=null 为列表顶新建空行——收起时标题正文
// 全空 → 无痕取消（零请求）。标题可空（服务端空标题合法），正文 textarea 原样换行
// （纯文本语义，不走 Markdown）。dirty 基线：存量笔记以载入
// 值为基线，新建以空稿为基线；dirty 经 dirtyRef 上报宿主（右栏切页签确认契约不变）
// 并挂 beforeunload。版本历史/删除收进「···」菜单，VersionPanel 复用 note-versions。
// 附件（2026-11-26）：正文框粘贴文件 / 回形针按钮上传（按项目先传，保存时清单随笔记落库）；
// 在途 chip 复用 composer 的 FileChip 三态纯函数；上传中点外部不收起，等全部落定再自动保存。
import { useEffect, useRef, useState } from "react";
import { ChevronUp, History, Loader2, MoreVertical, Paperclip, RotateCcw, Trash2, TriangleAlert, X } from "lucide-react";
import { useT } from "@/i18n/i18n";
import { apiErrorMessage } from "@/i18n/errors";
import { useUiStore } from "@/stores/ui";
import {
  detachFileChip,
  failFileChip,
  hasUploadingFileChip,
  mbToBytes,
  resetFileChip,
  settleFileChip,
  startFileChip,
  type FileChip,
} from "@/components/composer/composer-logic";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { notesApi, type NoteAttachment, type NoteData, type NoteVersionInfo } from "./notes-api";
import { NoteAttachmentItem } from "./note-attachment-item";
import { VersionPanel } from "./note-versions";
import { formatAttachmentBytes, parseTagInput, relTime, tagsToInput } from "./notes-logic";

export interface InlineDraft {
  title: string;
  content: string;
  tagsText: string;
  /** 已落服务端的附件清单（在途上传另走 chips）；保存时整清单随笔记落库 */
  attachments: NoteAttachment[];
}

/** 新建草稿 dirty 基线：空稿。输入任何内容即偏离基线 → dirty */
const DRAFT_BASELINE: InlineDraft = { title: "", content: "", tagsText: "", attachments: [] };

function sameDraft(a: InlineDraft, b: InlineDraft): boolean {
  return (
    a.title === b.title &&
    a.content === b.content &&
    a.tagsText === b.tagsText &&
    a.attachments.length === b.attachments.length &&
    a.attachments.every((x, i) => x.path === b.attachments[i]?.path)
  );
}

const CHIP_BTN =
  "flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground";

export interface NoteInlineEditorProps {
  /** null = 列表顶新建空行（保存时创建） */
  noteId: string | null;
  project: string;
  dirtyRef: { current: boolean };
  /** 初始数据（2026-11-07 平铺直编批）：列表已携带全文时传入，免详情 GET 直进编辑 */
  initial?: NoteData | null;
  /** 保存成功（created=true 表示新建）后回调：宿主刷新列表并收起本行 */
  onSaved: (noteId: string, created: boolean) => void;
  /** 新建全空取消（零请求）：宿主直接移除空行 */
  onCancel: () => void;
  /** 删除成功：宿主刷新列表 */
  onDeleted: () => void;
  /** 挂载即聚焦正文（手机档底部笔记页：开页键盘随点击手势同步弹出，须在点击任务内聚焦） */
  autoFocusContent?: boolean;
  /** 宿主可调的收起句柄（收起=自动保存/空稿取消）：Esc 等无外点事件的关闭路径先落稿 */
  collapseRef?: { current: (() => void) | null };
}

export function NoteInlineEditor({
  noteId,
  project,
  dirtyRef,
  initial = null,
  onSaved,
  onCancel,
  onDeleted,
  autoFocusContent = false,
  collapseRef,
}: NoteInlineEditorProps) {
  const t = useT();
  const draft = noteId === null;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const disposedRef = useRef(false);
  // 输入法组合竞态（2026-10-31 实录修复）：组合中（拼音未上屏）收起保存会丢弃组合
  // 内文本，只剩已上屏部分（实录仅剩「和」）。组合中挂起收起，compositionend（浏览器
  // 失焦时强制结束组合）落定、末次 input 刷进受控状态后再执行保存。
  const composingRef = useRef(false);
  const collapsePendingRef = useRef(false);
  const collapseFnRef = useRef<() => void>(() => {});
  const [note, setNote] = useState<NoteData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);
  const [edit, setEdit] = useState<InlineDraft | null>(draft ? DRAFT_BASELINE : null);
  const [baseline, setBaseline] = useState<InlineDraft | null>(draft ? DRAFT_BASELINE : null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // 保存互斥走 ref：收起句柄可能被外点监听与宿主关闭路径各调一次（底部笔记页），
  // 闭包里的 saving 在两次调用间未必已重渲染，ref 保证只发一次请求
  const savingRef = useRef(false);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [versions, setVersions] = useState<NoteVersionInfo[] | null>(null);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  const showToast = useUiStore((s) => s.showToast);
  const fileAttachmentMaxBytes = useUiStore((s) => mbToBytes(s.fileAttachmentMaxMb));
  // 在途附件 chip（上传中/失败）：状态与 ref 同步镜像（异步落定按 id 回写，避免闭包读到旧列表）
  const [chips, setChips] = useState<FileChip[]>([]);
  const chipsRef = useRef<FileChip[]>([]);
  const fileSourcesRef = useRef(new Map<string, File>());
  const chipSeqRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const setChipsBoth = (next: FileChip[]) => {
    chipsRef.current = next;
    setChips(next);
  };

  // 存量笔记载入：initial 已提供（列表带全文）则免 GET 直用；否则拉详情。
  // key 重挂保证初始干净，effect 只发请求不同步 setState（oxlint set-state-in-effect 消警模式）
  const [initialApplied, setInitialApplied] = useState(initial === null);
  useEffect(() => {
    if (noteId === null || initial === null || initialApplied) return;
    const r = initial;
    const init = { title: r.title, content: r.content, tagsText: tagsToInput(r.tags), attachments: r.attachments };
    setNote(r);
    setEdit(init);
    setBaseline(init);
    setInitialApplied(true);
  }, [noteId, initial, initialApplied]);
  useEffect(() => {
    if (noteId === null || initial !== null) return;
    let stale = false;
    notesApi
      .get(noteId)
      .then((r) => {
        if (stale) return;
        const initial = { title: r.note.title, content: r.note.content, tagsText: tagsToInput(r.note.tags), attachments: r.note.attachments };
        setNote(r.note);
        setEdit(initial);
        setBaseline(initial);
      })
      .catch((err: unknown) => {
        if (!stale) setLoadError(apiErrorMessage(err, "notes.loadFailedBrief"));
      });
    return () => {
      stale = true;
    };
  }, [noteId, retrySeq]);

  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      dirtyRef.current = false;
    };
  }, [dirtyRef]);

  const dirty = edit !== null && baseline !== null && !sameDraft(edit, baseline) && !saving;

  // dirty 上报宿主（right-rail 切页签确认契约）+ beforeunload（刷新/关闭拦截）
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty, dirtyRef]);

  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [dirty]);

  const collapse = () => {
    if (savingRef.current) return;
    // 组合中不立即收起：挂起等 compositionend（否则保存捕获的是部分上屏文本）
    if (composingRef.current) {
      collapsePendingRef.current = true;
      return;
    }
    // 附件上传中不收起：挂起等全部落定（否则在途附件不进清单，落定后成孤儿）
    if (hasUploadingFileChip(chipsRef.current)) {
      collapsePendingRef.current = true;
      return;
    }
    // 新建全空 → 无痕取消，零请求
    if (draft && (edit === null || (edit.title.trim() === "" && edit.content.trim() === "" && edit.attachments.length === 0))) {
      dirtyRef.current = false;
      onCancel();
      return;
    }
    void save();
  };

  const save = async () => {
    if (edit === null || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    // 失败的 chip 没有文件，不进清单（用户可重试或移除后再保存）
    const payload = {
      title: edit.title.trim(),
      content: edit.content,
      tags: parseTagInput(edit.tagsText),
      attachments: edit.attachments,
    };
    try {
      if (draft) {
        const { note: created } = await notesApi.create({ project, ...payload });
        if (!disposedRef.current) dirtyRef.current = false;
        onSaved(created.id, true);
      } else {
        const { note: updated } = await notesApi.update(noteId, payload);
        if (!disposedRef.current) dirtyRef.current = false;
        onSaved(updated.id, false);
      }
    } catch (err) {
      savingRef.current = false;
      if (!disposedRef.current) {
        setSaveError(apiErrorMessage(err, "notes.actionFailed"));
        setSaving(false);
      }
    }
  };

  const removeNote = async () => {
    if (draft || !window.confirm(t("notes.deleteConfirm", { title: deriveTitle() }))) return;
    try {
      await notesApi.remove(noteId);
      onDeleted();
    } catch (err) {
      setSaveError(apiErrorMessage(err, "notes.actionFailed"));
    }
  };

  function deriveTitle(): string {
    return edit?.title.trim() || (note?.title ?? "");
  }

  const openVersions = async () => {
    if (versionsOpen) {
      setVersionsOpen(false);
      return;
    }
    setVersionsOpen(true);
    if (noteId === null) return;
    setVersions(null);
    setVersionsError(null);
    try {
      const { versions: list } = await notesApi.versions(noteId);
      setVersions(list);
    } catch (err) {
      setVersionsError(apiErrorMessage(err, "notes.actionFailed"));
    }
  };

  const restoreVersion = async (version: NoteVersionInfo) => {
    if (noteId === null) return;
    if (!window.confirm(t("notes.detail.restoreVersionConfirm", { time: relTime(version.savedAt) }))) return;
    try {
      const { note: restored } = await notesApi.restoreVersion(noteId, version.id);
      const restoredDraft = { title: restored.title, content: restored.content, tagsText: tagsToInput(restored.tags), attachments: restored.attachments };
      setNote(restored);
      setEdit(restoredDraft);
      setBaseline(restoredDraft);
      setVersionsOpen(false);
      setVersions(null);
    } catch (err) {
      setVersionsError(apiErrorMessage(err, "notes.actionFailed"));
    }
  };

  // 点外部（收起=自动保存）：radix 菜单/弹层渲染在 portal（容器外），忽略之，
  // 否则点「···」菜单项会同时触发收起与菜单动作竞态
  useEffect(() => {
    collapseFnRef.current = collapse;
    if (collapseRef) collapseRef.current = collapse;
  });
  // 输入法组合感知：组合结束若挂起了收起，宏任务延后一步让末次 input 先刷进受控
  // 状态再走保存（不同浏览器 compositionend 与末次 input 先后不一，延后避序；
  // collapseRef 取新渲染闭包，不读到过期的 edit/saving）。
  const onCompositionStart = () => {
    composingRef.current = true;
  };
  const onCompositionEnd = () => {
    composingRef.current = false;
    if (collapsePendingRef.current) {
      collapsePendingRef.current = false;
      setTimeout(() => collapseFnRef.current(), 0);
    }
  };

  // ---------- 附件 ----------

  /** 上传落定：成功 → chip 出列、清单条目入草稿（dirty）；失败 → chip 置失败态可重试。
   * chip 已被用户抢先移除（orphan）→ 文件成孤儿，由服务端启动清扫兜底。 */
  const uploadChip = async (id: string) => {
    const file = fileSourcesRef.current.get(id);
    if (!file) return;
    try {
      const entry = await notesApi.uploadAttachment(project, file, file.name);
      const settled = settleFileChip(chipsRef.current, id, entry.path);
      if (settled.orphan) return;
      setChipsBoth(detachFileChip(settled.chips, id).chips);
      fileSourcesRef.current.delete(id);
      setEdit((prev) => (prev === null ? prev : { ...prev, attachments: [...prev.attachments, entry] }));
    } catch (err) {
      setChipsBoth(failFileChip(chipsRef.current, id, apiErrorMessage(err, "notes.edit.attachmentUploadFailed")));
    }
  };

  /** 粘贴/选择文件入口：空文件与超限（与 composer 同档上限）跳过 + toast；其余挂上传中 chip 后立即 POST */
  const addFiles = (files: File[]) => {
    for (const file of files) {
      if (file.size === 0) {
        showToast(t("notes.edit.fileEmptySkipped"), "error");
        continue;
      }
      if (file.size > fileAttachmentMaxBytes) {
        showToast(t("notes.edit.attachmentTooLarge", { name: file.name, limit: Math.round(fileAttachmentMaxBytes / 1024 / 1024) }), "error");
        continue;
      }
      const id = `note-att-${++chipSeqRef.current}`;
      fileSourcesRef.current.set(id, file);
      setChipsBoth(startFileChip(chipsRef.current, { id, name: file.name, bytes: file.size, path: "", stage: "uploading", error: "" }));
      void uploadChip(id);
    }
  };

  const retryChip = (id: string) => {
    setChipsBoth(resetFileChip(chipsRef.current, id));
    void uploadChip(id);
  };

  /** 在途 chip 移除：本地即删（上传中的落定后因 orphan 不入清单） */
  const removeChip = (id: string) => {
    const { chips: next } = detachFileChip(chipsRef.current, id);
    setChipsBoth(next);
    fileSourcesRef.current.delete(id);
  };

  /** 已落服务端附件从草稿移除：只改清单，文件由服务端在保存时删 */
  const removeAttachment = (path: string) => {
    setEdit((prev) => (prev === null ? prev : { ...prev, attachments: prev.attachments.filter((a) => a.path !== path) }));
  };

  // 正文框粘贴分流：剪贴板带文件（图片或任意文件）→ 拦截默认行为转附件上传；纯文本走浏览器默认
  const onPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(e.clipboardData.files);
    if (files.length === 0) return;
    e.preventDefault();
    addFiles(files);
  };

  // 上传全部落定后兑现挂起的收起（点外部时仍有在途上传）
  const uploading = hasUploadingFileChip(chips);
  useEffect(() => {
    if (uploading) return;
    if (!collapsePendingRef.current) return;
    collapsePendingRef.current = false;
    setTimeout(() => collapseFnRef.current(), 0);
  }, [uploading]);
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (!target) return;
      if (target.closest("[data-radix-popper-content-wrapper]")) return;
      if (containerRef.current && !containerRef.current.contains(target)) collapse();
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
    // collapse 闭包需随渲染更新（draft/edit/saving 变化），每次渲染重挂监听；
    // 重复 add/removeEventListener 开销可忽略，换 ref 中转无必要
  });

  const inputCls =
    "w-full rounded-lg border bg-background px-3 text-sm outline-none transition-colors focus:ring-1 focus:ring-ring";
  const menuBtn =
    "flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground";

  return (
    <div
      ref={containerRef}
      data-testid="note-inline-editor"
      data-note-id={noteId ?? "draft"}
      className="flex flex-col gap-2 border-b border-t bg-muted/20 px-3 py-2"
    >
      {loadError !== null ? (
        <div className="flex items-center gap-3 py-2">
          <p className="flex-1 text-sm text-muted-foreground">{t("notes.loadFailed", { message: loadError })}</p>
          <button
            type="button"
            onClick={() => {
              setLoadError(null);
              setRetrySeq((n) => n + 1);
            }}
            className="rounded-lg border px-3 py-1.5 text-sm transition-colors hover:bg-muted"
          >
            {t("notes.retry")}
          </button>
        </div>
      ) : edit === null ? (
        <p className="py-2 text-sm text-muted-foreground" data-testid="note-editor-loading">
          {t("notes.loading")}
        </p>
      ) : (
        <>
          <div className="flex items-center gap-1.5">
            <input
              value={edit.title}
              onChange={(e) => setEdit({ ...edit, title: e.target.value })}
              onCompositionStart={onCompositionStart}
              onCompositionEnd={onCompositionEnd}
              placeholder={t("notes.edit.titlePlaceholder")}
              aria-label={t("notes.edit.titleAria")}
              data-testid="note-title-input"
              className={`h-8 min-w-0 flex-1 ${inputCls}`}
            />
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              data-testid="note-attach-input"
              onChange={(e) => {
                const files = Array.from(e.target.files ?? []);
                e.target.value = "";
                addFiles(files);
              }}
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              aria-label={t("notes.edit.attachAria")}
              title={t("notes.edit.attachTitle")}
              data-testid="note-attach-btn"
              className={menuBtn}
            >
              <Paperclip className="size-4" />
            </button>
            {!draft && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" data-testid="note-row-more-btn" aria-label={t("notes.detail.moreActions")} className={menuBtn}>
                    <MoreVertical className="size-4" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-36">
                  <DropdownMenuItem onSelect={() => void openVersions()} data-testid="note-menu-versions">
                    <History className="mr-2 size-4" />
                    {t("notes.detail.versionHistory")}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    className="text-destructive focus:text-destructive"
                    data-testid="note-menu-delete"
                    onSelect={() => void removeNote()}
                  >
                    <Trash2 className="mr-2 size-4" />
                    {t("notes.detail.deleteNote")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <button
              type="button"
              onClick={collapse}
              aria-label={t("notes.view.collapseEditor")}
              data-testid="note-collapse-btn"
              className={menuBtn}
            >
              <ChevronUp className="size-4" />
            </button>
          </div>
          {(edit.attachments.length > 0 || chips.length > 0) && (
            <div className="flex flex-wrap gap-1" data-testid="note-editor-attachments">
              {edit.attachments.map((a) => (
                <NoteAttachmentItem key={a.path} attachment={a} project={project} onRemove={removeAttachment} testid="note-editor-attachment" />
              ))}
              {chips.map((fc) => (
                <span
                  key={fc.id}
                  data-testid="note-editor-attachment-chip"
                  data-stage={fc.stage}
                  className="flex max-w-full items-center gap-1 rounded-md border bg-muted/30 py-0.5 pl-1.5 pr-0.5 text-xs"
                >
                  {fc.stage === "uploading" ? (
                    <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden />
                  ) : (
                    <TriangleAlert className="size-3.5 shrink-0 text-destructive" aria-hidden />
                  )}
                  <span className="max-w-48 truncate" title={fc.stage === "failed" ? fc.error : undefined}>
                    {fc.stage === "uploading" ? `${fc.name} · ${formatAttachmentBytes(fc.bytes)}` : `${fc.name}：${fc.error}`}
                  </span>
                  {fc.stage === "failed" && (
                    <button
                      type="button"
                      aria-label={t("notes.edit.attachmentRetry")}
                      title={t("notes.edit.attachmentRetry")}
                      data-testid="note-editor-attachment-retry"
                      onClick={() => retryChip(fc.id)}
                      className={CHIP_BTN}
                    >
                      <RotateCcw className="size-3.5" />
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={t("notes.edit.attachmentRemove")}
                    title={t("notes.edit.attachmentRemove")}
                    data-testid="note-editor-attachment-chip-remove"
                    onClick={() => removeChip(fc.id)}
                    className={`${CHIP_BTN} hover:text-destructive`}
                  >
                    <X className="size-3.5" />
                  </button>
                </span>
              ))}
            </div>
          )}
          <textarea
            value={edit.content}
            onChange={(e) => setEdit({ ...edit, content: e.target.value })}
            onCompositionStart={onCompositionStart}
            onCompositionEnd={onCompositionEnd}
            onPaste={onPaste}
            autoFocus={autoFocusContent}
            placeholder={t("notes.edit.contentPlaceholder")}
            aria-label={t("notes.edit.contentAria")}
            data-testid="note-content-input"
            rows={Math.min(Math.max(edit.content.split("\n").length, 4), 24)}
            className={`${inputCls} resize-y p-2.5 font-mono text-xs leading-relaxed`}
          />
          <input
            value={edit.tagsText}
            onChange={(e) => setEdit({ ...edit, tagsText: e.target.value })}
            onCompositionStart={onCompositionStart}
            onCompositionEnd={onCompositionEnd}
            placeholder={t("notes.edit.tagsPlaceholder")}
            aria-label={t("notes.edit.tagsAria")}
            data-testid="note-tags-input"
            className={`h-8 ${inputCls}`}
          />
          {versionsOpen && (
            <VersionPanel versions={versions} error={versionsError} onRestore={(v) => void restoreVersion(v)} onClose={() => setVersionsOpen(false)} />
          )}
          {saveError !== null && (
            <p className="text-xs text-destructive" role="alert" data-testid="note-save-error">
              {saveError}
            </p>
          )}
          {saving && (
            <p className="text-xs text-muted-foreground" data-testid="note-saving">
              {t("notes.view.saving")}
            </p>
          )}
        </>
      )}
    </div>
  );
}
