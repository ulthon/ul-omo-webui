// 手机档底部笔记页（2026-11-28）：输入框右上角「笔记」胶囊的一跳入口，不碰右侧抽屉。
// 形态：遮罩 + 贴键盘顶的全宽 sheet——fixed + bottom: calc(100vh - var(--app-height))，
// 沿 anchored-panel sheet 档先例：键盘只缩 visualViewport 不缩布局视口，根容器随
// --app-height 收缩，calc 让 sheet 底缘恒在键盘上方；高度封顶留 TOP_GAP 不遮状态栏。
// 顶部「新建 / 列表」切换 + 完成。新建档 = NoteInlineEditor 空稿（正文 autoFocus：
// 开页在同一点击任务内挂载聚焦，iOS 才认手势弹键盘），保存后 toast 并重挂空稿可接着记；
// 列表档 = NotesView 整件复用（标签/回收站/拖拽/就地编辑与抽屉页签同款），按需加载、
// 切到列表才挂载 → 新建档保存后列表恒为新拉数据；高度两档：新建档刚好表单高（编辑区定高，
// 内容内部滚动，顶部按钮不随保存态位移），列表档铺满可用区。
// 关闭：完成钮 / 遮罩 / Esc；离开新建档先经编辑器收起句柄落稿（有内容自动保存、空稿无痕）。
// 加载分工：编辑器随 composer 首屏同步加载（聚焦须在手势内，lazy 解包晚于点击任务会被
// iOS 拒弹键盘）；列表走 lazy 不进首屏（同右栏页签口径）。
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "@/i18n/i18n";
import { useUiStore } from "@/stores/ui";
import { useActiveProject } from "@/stores/sessions";
import { NoteInlineEditor } from "./note-inline-editor";
import { CenteredHint } from "./notes-empty";

const NotesViewLazy = lazy(() => import("./notes-view").then((m) => ({ default: m.NotesView })));

type SheetTab = "new" | "list";

/** sheet 顶部留白（px）：不遮状态栏/刘海 */
const TOP_GAP = 56;
/** 新建档编辑区定高（px）：刚好表单高度（标题行 + 四行正文 + 标签行 + 状态行余量） */
const NEW_NOTE_AREA_HEIGHT = 220;

const TAB_CLASS = (active: boolean) =>
  `flex h-8 min-w-14 items-center justify-center rounded-md px-3 text-xs transition-colors ${
    active ? "bg-background font-medium text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
  }`;

export function NotesSheet({ onClose }: { onClose: () => void }) {
  const t = useT();
  const project = useActiveProject();
  const showToast = useUiStore((s) => s.showToast);
  const [tab, setTab] = useState<SheetTab>("new");
  // 新建档保存后 key 变 → 编辑器以空稿重挂（正文再聚焦、键盘不落），可接着记下一条
  const [draftSeq, setDraftSeq] = useState(0);
  const draftDirtyRef = useRef(false);
  const draftCollapseRef = useRef<(() => void) | null>(null);
  const listDirtyRef = useRef(false);

  /** 离开新建档（切列表 / 关闭）先落稿：有内容自动保存、空稿无痕取消 */
  const leaveDraft = useCallback(() => {
    draftCollapseRef.current?.();
  }, []);
  const close = useCallback(() => {
    leaveDraft();
    onClose();
  }, [leaveDraft, onClose]);

  // Esc 关闭（捕获段截停，不透传给输入框历史等宿主快捷键）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [close]);

  // 高度两档：列表档铺满可用区（减顶部留白）；新建档刚好表单高——sheet 随内容高，但编辑区定高
  // （标题行 + 四行正文 + 标签行，预留「保存中…/错误」一行），正文长了在区内滚动。
  // 编辑区不能随内容高的原因：编辑器的外点自动保存会在手指按下与抬起之间多出「保存中…」一行，
  // 底缘锚定的随高 sheet 会把顶部按钮整体上顶，click 落到容器上（2026-11-28 实测丢点击）
  const fullHeight = `calc(var(--app-height, 100vh) - ${TOP_GAP}px)`;
  const sizeStyle = tab === "list" ? { height: fullHeight, maxHeight: fullHeight } : { maxHeight: fullHeight };
  const editorAreaStyle = tab === "list" ? undefined : { flex: "0 0 auto", height: NEW_NOTE_AREA_HEIGHT };
  return createPortal(
    <>
      <div data-testid="notes-sheet-backdrop" aria-hidden onClick={close} className="fixed inset-0 z-[46] bg-black/40 animate-in fade-in-0" />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("notes.panelTitle")}
        data-testid="notes-sheet"
        data-tab={tab}
        className="fixed inset-x-0 z-[47] flex flex-col overflow-hidden rounded-t-xl bg-background shadow-lg animate-in fade-in-0 slide-in-from-bottom-4"
        style={{ bottom: "calc(100vh - var(--app-height, 100vh))", ...sizeStyle }}
      >
        <div aria-hidden className="mx-auto mt-1.5 h-1 w-9 shrink-0 rounded-full bg-muted-foreground/25" />
        <div className="flex shrink-0 items-center gap-2 px-2 pb-1.5">
          <div role="tablist" aria-label={t("notes.panelTitle")} className="flex rounded-lg bg-muted p-0.5">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "new"}
              data-testid="notes-sheet-tab-new"
              onClick={() => setTab("new")}
              className={TAB_CLASS(tab === "new")}
            >
              {t("notes.sheet.newTab")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "list"}
              data-testid="notes-sheet-tab-list"
              onClick={() => {
                leaveDraft();
                setTab("list");
              }}
              className={TAB_CLASS(tab === "list")}
            >
              {t("notes.sheet.listTab")}
            </button>
          </div>
          <button
            type="button"
            data-testid="notes-sheet-done"
            onClick={close}
            className="ml-auto flex h-9 items-center rounded-lg px-3 text-sm text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
          >
            {t("notes.sheet.done")}
          </button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" style={editorAreaStyle}>
          {tab === "list" ? (
            <Suspense fallback={<CenteredHint text={t("notes.loading")} />}>
              <NotesViewLazy dirtyRef={listDirtyRef} />
            </Suspense>
          ) : !project ? (
            <CenteredHint text={t("notes.addProjectFirst")} />
          ) : (
            <NoteInlineEditor
              key={draftSeq}
              noteId={null}
              project={project}
              dirtyRef={draftDirtyRef}
              autoFocusContent
              collapseRef={draftCollapseRef}
              onSaved={() => {
                showToast(t("notes.sheet.savedToast"), "info");
                setDraftSeq((n) => n + 1);
              }}
              onCancel={() => {}}
              onDeleted={() => {}}
            />
          )}
        </div>
      </div>
    </>,
    document.body,
  );
}
