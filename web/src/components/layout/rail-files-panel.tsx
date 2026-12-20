// 右栏"文件"页签面板（files-panel-oc 任务 1；#36 响应式改版）：窄容器（≤600，实测
// ResizeObserver）保持纵向堆叠（树/列表/预览上下三层）；>600 切 OC 考据横向形态——
// 左树固定 14rem + 右侧内容区，601-899 列表/预览上下分，≥900 三列横排。能力与独立
// 文件页
// （pages/files.tsx）对齐——树浏览 + 列表 + 预览 + 在线编辑（CodeMirror + 乐观锁）
// + 上传（逐个排队 + 进度）+ 删除 + 重命名/移动，冲突三选/保存冲突弹窗同源复用
// fs-dialogs。窄栏简化：右键菜单收进列表行内图标钮（能力不缺），排序固定目录
// 优先 + 名称升序；项目来源 = 当前会话派生项目（useActiveProject），无会话时
// 回退项目表首个（与 files.tsx 同判据），不做项目切换器。
// 复用件（只读 import）：file-tree/file-preview、files/file-editor、files/fs-dialogs、
// lib/api.ts fs 方法；不改右栏拖宽机制，不加服务端路由。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, DragEvent as ReactDragEvent } from "react";
import type { HTMLAttributes } from "react";
import {
  ArrowRightLeft,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  Pencil,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import { api, ApiError, FsUploadConflictError } from "@/lib/api";
import type { FsFileResponse, FsTreeEntry } from "@/lib/api";
import { useT } from "@/i18n/i18n";
import { apiErrorMessage } from "@/i18n/errors";
import { useUiStore } from "@/stores/ui";
import { useActiveProject } from "@/stores/sessions";
import { FileTree } from "@/components/file-tree/file-tree";
import { dirsAfterOp, parentOf, useFileTreeController, type FsOpPlan } from "@/components/file-tree/file-tree-controller";
import { invalidateGitStatusCache } from "@/components/file-tree/preview-git-badge";
import { FilePreview, PreviewNav, type PreviewNavigation } from "@/components/file-tree/file-preview";
import { FileEditor } from "@/components/files/file-editor";
import { NarrowStack } from "@/components/files/narrow-stack";
import { SessionPathList } from "@/components/files/session-path-list";
import { QuickOpen } from "@/components/files/quick-open";
import { editBlockReasonKey, isEditableFile } from "@/components/files/edit-eligibility";
import { DeleteConfirmDialog, FsConflictDialog, FsMoveDialog } from "@/components/files/fs-dialogs";
import { InlineRenameInput } from "@/components/files/inline-rename";
import { extractDropFiles, useDragDropUpload } from "@/components/files/drop-upload";
import { joinAbs, OutsideBreadcrumb, OutsideDownloadAction, OutsideList, OutsideToolbar, useOutsideFiles } from "@/components/files/outside-files";
import {
  RAIL_FILES_LIST_DEFAULT,
  RAIL_FILES_LIST_MAX,
  RAIL_FILES_LIST_MIN,
  RAIL_FILES_TREE_DEFAULT,
  RAIL_FILES_TREE_MAX,
  RAIL_FILES_TREE_MIN,
  clampRailFilesListWidth,
  clampRailFilesTreeWidth,
  readRailFilesListWidthPreference,
  readRailFilesTreeWidthPreference,
  writeRailFilesListWidthPreference,
  writeRailFilesTreeWidthPreference,
} from "@/components/layout/rail-files-resize";
import { readFilesShowHiddenPreference, writeFilesShowHiddenPreference } from "@/pages/files-resize";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

// files-ux-revamp 任务 9：rename/move 走行内编辑与 FsMoveDialog，对话框只余新建类
type OpDialogKind = "newFile" | "newDir";

/** 打开中的操作对话框（value 为新建条目名输入框当前值；仅新建类） */
interface OpDialog {
  kind: OpDialogKind;
  value: string;
}

/** 上传队列单项（逐个排队，progress 为字节） */
interface UploadItem {
  id: number;
  name: string;
  loaded: number;
  total: number;
  status: "uploading" | "done" | "failed" | "canceled";
}

/** 删除确认目标（目录时弹窗内拉直接子条目数） */
interface DeleteConfirmState {
  path: string;
  isDir: boolean;
}

/** 冲突三选状态：move 409 与 upload 409（形状与 files.tsx 一致） */
interface ConflictState {
  kind: "move" | "upload";
  from: string | null;
  target: string;
  file: File | null;
  uploadId: number | null;
  existing: { path?: string; kind?: string; size?: number } | null;
}

/** fs/tree 条目 + 服务端增补的 size/mtime（同 files.tsx 本地扩展） */
interface ListEntry extends FsTreeEntry {
  size: number | null;
  mtime: number | null;
}

function baseName(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : path;
}

function joinRel(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes;
  let i = -1;
  do {
    value /= 1024;
    i += 1;
  } while (value >= 1024 && i < units.length - 1);
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

const TYPE_KEY: Record<FsTreeEntry["type"], "files.type.directory" | "files.type.file" | "files.type.symlink" | "files.type.other"> = {
  directory: "files.type.directory",
  file: "files.type.file",
  symlink: "files.type.symlink",
  other: "files.type.other",
};

const DIALOG_TITLE_KEY: Record<OpDialogKind, "files.dialog.newFileTitle" | "files.dialog.newDirTitle"> = {
  newFile: "files.dialog.newFileTitle",
  newDir: "files.dialog.newDirTitle",
};

/** 目录恒优先 + 名称升序（窄栏固定序，不做排序切换） */
function compareEntries(a: ListEntry, b: ListEntry): number {
  const dirDelta = Number(b.type === "directory") - Number(a.type === "directory");
  if (dirDelta !== 0) return dirDelta;
  return a.name.localeCompare(b.name);
}

export type FilesRailLayout = "stacked" | "split" | "columns";

/** 纯函数：容器宽 → 布局档（#36）：≤600 纵向堆叠（树/列表/预览上下三层，原形态）；
 *  601-899 两栏（OC 考据形态：左树固定 14rem + 右侧内容区，列表/预览上下分）；
 *  ≥900 三列横排（树 | 列表 | 预览）。容器宽由 ResizeObserver 实测驱动。 */
export function filesRailLayout(width: number): FilesRailLayout {
  if (width <= 600) return "stacked";
  if (width < 900) return "split";
  return "columns";
}

export function RailFilesPanel() {
  const t = useT();
  const pushGlobalError = useUiStore((s) => s.pushGlobalError);
  const showToast = useUiStore((s) => s.showToast);
  const storeProjects = useUiStore((s) => s.projects);
  const setStoreProjects = useUiStore((s) => s.setProjects);
  const activeProject = useActiveProject();

  // 项目表：读 bootstrap 填充的 ui store；空时自拉一次兜底（写回 store）
  const projects = storeProjects;
  useEffect(() => {
    if (projects.length > 0) return;
    let cancelled = false;
    api
      .listProjects()
      .then((res) => {
        if (!cancelled) setStoreProjects(res.projects);
      })
      .catch(() => {
        // 拉取失败静默：无项目时面板显示空态
      });
    return () => {
      cancelled = true;
    };
  }, [projects.length, setStoreProjects]);

  // 生效项目：选中会话派生的活跃项目在表内优先，否则列表首个
  const project = useMemo(() => {
    if (activeProject && projects.some((p) => p.projectPath === activeProject)) return activeProject;
    return projects[0]?.projectPath ?? null;
  }, [projects, activeProject]);

  const [dir, setDir] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  // 项目外模式（2026-12-01 聊天路径预览）：absolute 目标 → 中列表与预览切到 /api/fs/abs/*，
  // 树与项目内 dir/selected 不动；点树 / 返回项目 / 项目内定位即退出
  const outside = useOutsideFiles();
  const inOutside = outside.outside !== null;
  const outsideSelected = outside.outside?.selected ?? null;
  // 打开令牌（files-ux-revamp 任务 5）：每次文件打开动作自增（含重按同一文件），
  // 与 selected 组成复合键 `${selected}#${openSeq}` 供窄栈判定“新一次推入”；
  // selected 变回 null 的路径（X2 效果/confirmDelete）内联归零
  const [openSeq, setOpenSeq] = useState(0);
  // 在线编辑态：editingPath + 编辑器脏态上报（FileEditor 契约，NotesView 先例）
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const editDirtyRef = useRef(false);
  const guardDirty = () => {
    if (!editDirtyRef.current) return true;
    if (window.confirm(t("files.edit.confirmLeave"))) {
      editDirtyRef.current = false;
      return true;
    }
    return false;
  };
  const leaveEdit = () => {
    if (!guardDirty()) return;
    setEditingPath(null);
  };
  const saveEditingFile = useCallback(
    async (content: string, expectations: { mtimeNs: string; size: number }) => {
      if (!project || !editingPath) throw new Error("save target missing");
      return api.fsSaveFile(project, editingPath, content, {
        expectedMtimeNs: expectations.mtimeNs,
        expectedSize: expectations.size,
      });
    },
    [project, editingPath],
  );

  // X2（files-ux-revamp 任务 5）：本面板无项目切换器，项目随选中会话派生变化；
  // 变化发生时编辑中内容无法跟迁移（会话切换不可回滚，不做可确认守卫）——强制清
  // 编辑态并 toast 告知未保存内容已放弃；顺带清目录/选中/打开令牌，避免旧项目
  // 路径串进新项目
  const prevProjectRef = useRef<string | null>(project);
  useEffect(() => {
    if (prevProjectRef.current === project) return;
    prevProjectRef.current = project;
    setDir("");
    setSelected(null);
    setOpenSeq(0);
    if (editingPath !== null) {
      editDirtyRef.current = false;
      setEditingPath(null);
      showToast(t("files.edit.projectSwitchDiscard"), "info");
    }
  }, [project, editingPath, showToast, t]);

  // 当前目录列表：项目或路径变化即重取，键名缓存比对防切窗口串态（同 files.tsx）
  const [{ key: loadedKey, entries, listError }, setList] = useState<{ key: string; entries: FsTreeEntry[] | null; listError: boolean }>({
    key: "",
    entries: null,
    listError: false,
  });
  const loadDir = useCallback(
    (proj: string, path: string) => {
      const key = `${proj}|${path}`;
      api
        .fsTree(proj, path || undefined)
        .then((res) => {
          setList({ key, entries: res.entries, listError: false });
        })
        .catch((err: unknown) => {
          setList({ key, entries: null, listError: true });
          pushGlobalError(apiErrorMessage(err, "files.list.loadFailed"));
        });
    },
    [pushGlobalError],
  );
  useEffect(() => {
    if (!project) return;
    loadDir(project, dir);
  }, [project, dir, loadDir]);
  const currentKey = project ? `${project}|${dir}` : "";
  const loaded = loadedKey === currentKey && !listError ? entries : null;
  const sorted = useMemo(() => (loaded ? ([...loaded] as ListEntry[]).sort(compareEntries) : null), [loaded]);

  // 树控制器（files-ux-revamp 任务 3）：面板级唯一树数据源。写操作后经 dirsAfterOp
  // 失效矩阵局部刷新（refresh 回源、evict 逐出，展开态保留），不再 key 重挂载。
  // project 为空（无项目可用）时注入静默取数器抑制根加载（不发假请求）；project
  // 就位后经控制器项目切换重置自然回源（同 pages/files.tsx）
  const treeSilentFetch = useCallback((): Promise<never> => new Promise(() => {}), []);
  const treeController = useFileTreeController(project ?? "", project ? undefined : { fetch: treeSilentFetch });
  // 目录导航 → 树自动揭示（files-ux-revamp 任务 8 / IS-5）：dir 单向同步到树。reveal
  // 幂等：列表导航、面包屑回跳、树点击（onDirectoryOpen→setDir）全部流经同一 effect，
  // 已展开/已缓存的祖先为 no-op，只有滚动定位+高亮发生；reveal 结果不回写 dir（单向）。
  // 快速打开例外（F3 item 2 首开竞态）：它自带 reveal(file)，逐段导航已覆盖父目录链，
  // 若 effect 再同步 reveal(父目录)，后发纪元会作废在途的 reveal(file)，干净项目首次
  // 快速打开因此丢文件定位——由 onQuickOpenPath 置位、本 effect 消费一次跳过
  const revealTree = treeController.reveal;
  const skipDirRevealRef = useRef(false);
  useEffect(() => {
    if (!project) return;
    if (skipDirRevealRef.current) {
      skipDirRevealRef.current = false;
      return;
    }
    void revealTree(dir);
  }, [dir, project, revealTree]);
  const [dialog, setDialog] = useState<OpDialog | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  // 行内原地重命名（files-ux-revamp 任务 9 / IS-6）：正在重命名的条目相对路径；null = 无行在编辑
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  // 树形移动选择器（任务 9）：打开中的移动源
  const [moveDialog, setMoveDialog] = useState<{ from: string } | null>(null);
  const [uploadQueue, setUploadQueue] = useState<UploadItem[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadDirRef = useRef<string>("");
  const uploadSeqRef = useRef(0);
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmState | null>(null);
  const [deleteChildCount, setDeleteChildCount] = useState<number | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [conflictBusy, setConflictBusy] = useState(false);
  const uploadConflictChoiceRef = useRef<((decision: "overwrite" | "cancel") => void) | null>(null);

  // 删除确认弹窗打开且目标为目录时拉一次直接子条目数
  useEffect(() => {
    if (!deleteConfirm || !deleteConfirm.isDir || !project) return;
    let cancelled = false;
    api
      .fsTree(project, deleteConfirm.path)
      .then((res) => {
        if (!cancelled) setDeleteChildCount(res.entries.length);
      })
      .catch(() => {
        if (!cancelled) setDeleteChildCount(null);
      });
    return () => {
      cancelled = true;
    };
  }, [deleteConfirm, project]);

  /** 写操作成功后统一收口：重取当前目录（列表）+ 树按失效矩阵局部刷新
   * （refresh 回源、evict 逐出；展开态保留，不做乐观更新——同 pages/files.tsx） */
  const refetchAfterOp = useCallback(
    (plan: FsOpPlan) => {
      if (project) {
        loadDir(project, dir);
        // git 状态角标缓存失效（files-ux-revamp 任务 5）：写操作后不得再供旧 XY
        invalidateGitStatusCache(project);
      }
      const { refresh, evict } = dirsAfterOp(plan);
      treeController.refreshDirs(refresh, evict);
    },
    [project, dir, loadDir, treeController],
  );

  /** 工具栏刷新：列表重取 + 树全量局部刷新（refreshAll = 已加载目录集回源，保留展开态） */
  const onToolbarRefresh = useCallback(() => {
    if (project) loadDir(project, dir);
    treeController.refreshAll();
  }, [project, dir, loadDir, treeController]);

  const confirmDelete = async () => {
    if (!project || !deleteConfirm || deleteBusy) return;
    setDeleteBusy(true);
    try {
      await api.fsDelete(project, deleteConfirm.path);
      if (selected === deleteConfirm.path) {
        setSelected(null);
        setOpenSeq(0);
      }
      setDeleteConfirm(null);
      refetchAfterOp({ op: "delete", path: deleteConfirm.path });
    } catch (err) {
      if (err instanceof ApiError && err.code === "engine_busy") {
        pushGlobalError(t("files.confirm.engineBusy"));
      } else {
        pushGlobalError(apiErrorMessage(err, "files.op.deleteFailed"));
      }
    } finally {
      setDeleteBusy(false);
    }
  };

  const resolveMoveConflict = async (choice: "overwrite" | "rename") => {
    if (!project || !conflict || conflict.kind !== "move" || conflict.from === null || conflictBusy) return;
    setConflictBusy(true);
    try {
      await api.fsMove(
        project,
        conflict.from,
        conflict.target,
        choice === "overwrite" ? { overwrite: true } : { conflict: "rename" },
      );
      setConflict(null);
      refetchAfterOp({ op: "move", from: conflict.from, to: conflict.target });
    } catch (err) {
      pushGlobalError(apiErrorMessage(err, "files.op.moveFailed"));
    } finally {
      setConflictBusy(false);
    }
  };

  const resolveUploadConflict = (choice: "overwrite" | "cancel") => {
    uploadConflictChoiceRef.current?.(choice);
  };

  const downloadEntry = (path: string) => {
    if (!project) return;
    const a = document.createElement("a");
    a.href = api.fsDownloadUrl(project, path);
    a.download = baseName(path);
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const openUploadPicker = (targetDir: string) => {
    uploadDirRef.current = targetDir;
    fileInputRef.current?.click();
  };

  const onFilesPicked = async (fileList: FileList | File[] | null) => {
    // 先快照 FileList 再清空 input.value（同一活对象，顺序不可反）
    const proj = project;
    const files = Array.from(fileList ?? []);
    if (!proj || files.length === 0) return;
    const targetDir = uploadDirRef.current;
    const input = fileInputRef.current;
    if (input) input.value = "";
    for (const file of files) {
      const id = ++uploadSeqRef.current;
      setUploadQueue((q) => [...q, { id, name: file.name, loaded: 0, total: file.size, status: "uploading" }]);
      try {
        await api.fsUpload(proj, targetDir, file, {
          onProgress: (loadedBytes, total) =>
            setUploadQueue((q) => q.map((it) => (it.id === id ? { ...it, loaded: loadedBytes, total } : it))),
        });
        setUploadQueue((q) => q.map((it) => (it.id === id ? { ...it, status: "done" } : it)));
      } catch (err) {
        if (err instanceof FsUploadConflictError) {
          // 409 target_exists：三选弹窗（保留两者置灰），决策经 resolver 阻塞队列
          const decision = await new Promise<"overwrite" | "cancel">((resolve) => {
            uploadConflictChoiceRef.current = resolve;
            setConflict({
              kind: "upload",
              from: null,
              target: targetDir,
              file,
              uploadId: id,
              existing: err.existing,
            });
          });
          uploadConflictChoiceRef.current = null;
          if (decision === "cancel") {
            setUploadQueue((q) => q.map((it) => (it.id === id ? { ...it, status: "canceled" } : it)));
          } else {
            try {
              await api.fsUpload(proj, targetDir, file, {
                overwrite: true,
                onProgress: (loadedBytes, total) =>
                  setUploadQueue((q) => q.map((it) => (it.id === id ? { ...it, loaded: loadedBytes, total } : it))),
              });
              setUploadQueue((q) => q.map((it) => (it.id === id ? { ...it, status: "done" } : it)));
            } catch (retryErr) {
              setUploadQueue((q) => q.map((it) => (it.id === id ? { ...it, status: "failed" } : it)));
              pushGlobalError(apiErrorMessage(retryErr, "files.op.uploadFailed"));
            }
          }
        } else {
          setUploadQueue((q) => q.map((it) => (it.id === id ? { ...it, status: "failed" } : it)));
          pushGlobalError(apiErrorMessage(err, "files.op.uploadFailed"));
        }
      }
    }
    refetchAfterOp({ op: "upload", dir: targetDir });
  };

  /** 行内重命名提交：同目录改名拼接后走共用 fsMove 流（409 三选不变；错误文案用重命名词典） */
  const commitRename = (from: string, newName: string) => {
    setRenamingPath(null);
    void submitMove(from, joinRel(parentOf(from), newName), "files.op.renameFailed");
  };

  /** 行内重命名/树形移动共用提交流（files-ux-revamp 任务 9）：成功后携 move 计划
   * 局部刷新；409 target_exists 进既有三选弹窗；其余 toast */
  const submitMove = async (from: string, to: string, fallbackKey: "files.op.renameFailed" | "files.op.moveFailed") => {
    if (!project) return;
    try {
      await api.fsMove(project, from, to);
      refetchAfterOp({ op: "move", from, to });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === "target_exists") {
        setConflict({ kind: "move", from, target: to, file: null, uploadId: null, existing: null });
      } else {
        pushGlobalError(apiErrorMessage(err, fallbackKey));
      }
    }
  };

  /** 对话框提交（仅新建类）：新建走当前目录拼接；成功后携操作计划局部刷新 */
  /** 定向上传（拖放用）：临时改写 uploadDirRef 走既有队列（进度/409 三选/刷新全复用），
   * 结束后恢复原值，不影响后续文件选择器目标 */
  const beginUpload = (targetDir: string, files: File[]) => {
    const prev = uploadDirRef.current;
    uploadDirRef.current = targetDir;
    void onFilesPicked(files).finally(() => {
      uploadDirRef.current = prev;
    });
  };

  /** 对话框提交：新建走当前目录拼接；重命名/移动交 fsMove（to 支持跨目录）；
   * 成功后携操作计划局部刷新（create/mkdir 刷新父目录，move 刷新源/目标父目录） */
  const runDialog = async () => {
    if (!project || !dialog || dialogBusy) return;
    const name = dialog.value.trim();
    if (!name || name === ".") return;
    setDialogBusy(true);
    const kind = dialog.kind;
    try {
      const path = joinRel(dir, name);
      if (kind === "newFile") {
        await api.fsCreateFile(project, path);
      } else {
        await api.fsMkdir(project, path);
      }
      setDialog(null);
      refetchAfterOp({ op: kind === "newFile" ? "create" : "mkdir", path });
    } catch (err) {
      const fallbackKey = kind === "newFile" ? "files.op.createFileFailed" : "files.op.createDirFailed";
      pushGlobalError(apiErrorMessage(err, fallbackKey));
    } finally {
      setDialogBusy(false);
    }
  };

  const openEntry = (entry: FsTreeEntry) => {
    const path = joinRel(dir, entry.name);
    if (entry.type === "directory") {
      if (editingPath && !guardDirty()) return;
      setEditingPath(null);
      setDir(path);
      return;
    }
    if (editingPath && !guardDirty()) return;
    setEditingPath(null);
    setSelected(path);
    setOpenSeq((n) => n + 1);
  };

  // 快速打开（files-ux-revamp 任务 7 / IS-3）：同 files.tsx——父目录入列 + 选中 +
  // openSeq 自增（重按同一文件也推入窄栈预览）+ 树 reveal 定位
  const onQuickOpenPath = (path: string) => {
    if (editingPath && !guardDirty()) return;
    setEditingPath(null);
    const i = path.lastIndexOf("/");
    const parent = i >= 0 ? path.slice(0, i) : "";
    if (parent !== dir) {
      // 本次 dir 变更抑制同步 reveal（见上方 effect 注释）：reveal(file) 独占导航
      skipDirRevealRef.current = true;
      setDir(parent);
    }
    setSelected(path);
    setOpenSeq((n) => n + 1);
    void treeController.reveal(path);
  };

  // 聊天路径定位（2026-12-01）：ui store fileReveal 自增（链接点击 / 预览层「在面板中打开」）。
  // 绝对目标 → 项目外模式；项目内目标 → 退出项目外模式后走快速打开同一路径（树定位 + 列表同步 +
  // 选中）；目标项目不是本面板生效项目时不处理（全屏页各自消费）。path 为空串 = 项目根。
  const fileRevealSeq = useUiStore((s) => s.fileReveal?.seq ?? 0);
  useEffect(() => {
    if (fileRevealSeq === 0) return;
    const req = useUiStore.getState().fileReveal;
    if (req === null || req.seq !== fileRevealSeq) return;
    if (req.target.kind === "absolute") {
      outside.reveal(req);
      return;
    }
    outside.exit();
    if (req.target.project !== project) return;
    if (editingPath && !guardDirty()) return;
    // 目录定位（2026-12-20）：只进到该目录、清选中，不读内容——此前被当文件走快速打开，预览区报“不是常规文件”
    if (req.isDirectory === true) {
      setEditingPath(null);
      skipDirRevealRef.current = true;
      setDir(req.target.path.replace(/\/+$/, ""));
      setSelected(null);
      setOpenSeq(0);
      return;
    }
    if (req.target.path === "") {
      setEditingPath(null);
      skipDirRevealRef.current = true;
      setDir("");
      setSelected(null);
      setOpenSeq(0);
      return;
    }
    onQuickOpenPath(req.target.path);
  }, [fileRevealSeq]);

  const onTreeDirectoryOpen = (path: string) => {
    if (editingPath && !guardDirty()) return;
    outside.exit();
    setEditingPath(null);
    setDir(path);
  };
  const onSelectTreePath = (path: string | null) => {
    if (path !== null && editingPath && !guardDirty()) return;
    outside.exit();
    setEditingPath(null);
    setSelected(path);
    if (path !== null) setOpenSeq((n) => n + 1);
  };

  const breadcrumbs = useMemo(() => dir.split("/").filter(Boolean), [dir]);

  // 容器宽实测（#36）：ResizeObserver（nav-rail 先例）→ 布局档。观察不到时维持 0（窄档），
  // 既有窄栏形态不受影响；happy-dom 等无实现环境同样落窄档。
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((observed) => {
      const rect = observed[0]?.contentRect;
      setContainerWidth(rect ? Math.round(rect.width) : el.clientWidth);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const layout = filesRailLayout(containerWidth);
  // 桌面拖放（files-ux-revamp 任务 10 / IS-7）：stacked 窄档（触屏语义）不启用；
  // 目录行 drop 会 stopPropagation，容器收尾不再执行，由 onTreeRowDrop 内自行 hideOverlay
  const drop = useDragDropUpload({
    enabled: layout !== "stacked" && project !== null && !inOutside,
    onDropFiles: (files, dirOverride) => beginUpload(dirOverride ?? dir, files),
    onDirUnsupported: () => showToast(t("files.drop.dirUnsupported"), "info"),
  });
  const onTreeRowDrop = (path: string, e: ReactDragEvent<HTMLButtonElement>) => {
    const { files, hasDirEntry } = extractDropFiles(e.dataTransfer);
    if (hasDirEntry) {
      showToast(t("files.drop.dirUnsupported"), "info");
      drop.hideOverlay();
      return;
    }
    drop.hideOverlay();
    if (files.length === 0) return;
    beginUpload(path, files);
  };

  // 宽档横向列宽拖拽记忆（rail-files-resize）：仿 pages/files.tsx 手柄模式——state +
  // ref 镜像，pointer capture 拖拽实时钳制，pointerup 落记忆，双击重置默认；树手柄
  // 右移变宽，列表手柄左移变宽（预览列恒为剩余宽自适应）。纵向堆叠档不消费。
  const [treeWidth, setTreeWidth] = useState(() => readRailFilesTreeWidthPreference());
  const [listWidth, setListWidth] = useState(() => readRailFilesListWidthPreference());
  // 文件树噪音目录显示开关（files-ux-revamp 任务 6）：localStorage 键与独立文件页共用，切换即时生效
  const [showHiddenDirs, setShowHiddenDirs] = useState(() => readFilesShowHiddenPreference());
  const toggleShowHiddenDirs = () => {
    setShowHiddenDirs((v) => {
      writeFilesShowHiddenPreference(!v);
      return !v;
    });
  };
  const treeWidthRef = useRef(treeWidth);
  const listWidthRef = useRef(listWidth);
  const treeDragRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const listDragRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);

  const applyTreeWidth = (next: number) => {
    treeWidthRef.current = next;
    setTreeWidth(next);
  };
  const applyListWidth = (next: number) => {
    listWidthRef.current = next;
    setListWidth(next);
  };
  const onTreePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    treeDragRef.current = { pointerId: e.pointerId, startX: e.clientX, startWidth: treeWidthRef.current };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onListPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    listDragRef.current = { pointerId: e.pointerId, startX: e.clientX, startWidth: listWidthRef.current };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  // 树手柄右移变宽；列表手柄左移变宽（方向相反，delta 取负）
  const onTreePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = treeDragRef.current;
    if (!drag) return;
    applyTreeWidth(clampRailFilesTreeWidth(drag.startWidth + (e.clientX - drag.startX)));
  };
  const onListPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = listDragRef.current;
    if (!drag) return;
    applyListWidth(clampRailFilesListWidth(drag.startWidth - (e.clientX - drag.startX)));
  };
  // pointerup：落记忆；pointercancel：只终止拖拽（宽度已实时钳制，记忆留给下次完整拖拽）
  const onTreePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!treeDragRef.current) return;
    treeDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    writeRailFilesTreeWidthPreference(treeWidthRef.current);
  };
  const onListPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!listDragRef.current) return;
    listDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    writeRailFilesListWidthPreference(listWidthRef.current);
  };
  const onTreePointerCancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    treeDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const onListPointerCancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    listDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  // 键盘微调（可聚焦分隔条）：方向键 ±16px 并即时记忆；方向随手柄拖向（树右宽/列表左宽）
  const onTreeKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowRight") {
      applyTreeWidth(clampRailFilesTreeWidth(treeWidthRef.current + 16));
      writeRailFilesTreeWidthPreference(treeWidthRef.current);
    } else if (e.key === "ArrowLeft") {
      applyTreeWidth(clampRailFilesTreeWidth(treeWidthRef.current - 16));
      writeRailFilesTreeWidthPreference(treeWidthRef.current);
    }
  };
  const onListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft") {
      applyListWidth(clampRailFilesListWidth(listWidthRef.current + 16));
      writeRailFilesListWidthPreference(listWidthRef.current);
    } else if (e.key === "ArrowRight") {
      applyListWidth(clampRailFilesListWidth(listWidthRef.current - 16));
      writeRailFilesListWidthPreference(listWidthRef.current);
    }
  };
  const onTreeDoubleClick = () => {
    applyTreeWidth(RAIL_FILES_TREE_DEFAULT);
    writeRailFilesTreeWidthPreference(RAIL_FILES_TREE_DEFAULT);
  };
  const onListDoubleClick = () => {
    applyListWidth(RAIL_FILES_LIST_DEFAULT);
    writeRailFilesListWidthPreference(RAIL_FILES_LIST_DEFAULT);
  };
  /** 骑跨栏缘的拖宽手柄（role=separator，w-1.5 命中区），属性同 files.tsx 形态 */
  const resizeHandle = (
    testId: string,
    ariaLabel: string,
    value: number,
    min: number,
    max: number,
    handlers: Pick<
      HTMLAttributes<HTMLDivElement>,
      "onPointerDown" | "onPointerMove" | "onPointerUp" | "onPointerCancel" | "onKeyDown" | "onDoubleClick"
    >,
  ) => (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      data-testid={testId}
      className="z-10 w-1.5 shrink-0 cursor-col-resize touch-none transition-colors hover:bg-primary/30 focus-visible:bg-primary/40 focus-visible:outline-none"
      {...handlers}
    />
  );

  const editAction = (data: FsFileResponse) => {
    const label = t("files.edit.button");
    if (!isEditableFile(data)) {
      const reason = t(editBlockReasonKey(data));
      return (
        <button
          type="button"
          data-testid="rail-files-edit-button"
          data-ineligible="true"
          disabled
          title={reason}
          aria-label={`${label}：${reason}`}
          className="flex h-9 shrink-0 cursor-not-allowed items-center gap-1.5 rounded-lg border border-input px-3 text-xs text-muted-foreground"
        >
          <Pencil className="size-4" aria-hidden />
          {label}
        </button>
      );
    }
    return (
      <button
        type="button"
        data-testid="rail-files-edit-button"
        onClick={() => {
          editDirtyRef.current = false;
          setEditingPath(selected);
        }}
        className="flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-input px-3 text-xs transition-colors hover:bg-muted/50"
      >
        <Pencil className="size-4" aria-hidden />
        {label}
      </button>
    );
  };

  const toolbar = (
    <div data-testid="rail-files-toolbar" className="flex shrink-0 flex-wrap items-center gap-1 border-b px-2 py-1.5">
      <Button variant="outline" size="sm" data-testid="rail-files-toolbar-new-file" onClick={() => setDialog({ kind: "newFile", value: "" })}>
        {t("files.toolbar.newFile")}
      </Button>
      <Button variant="outline" size="sm" data-testid="rail-files-toolbar-new-dir" onClick={() => setDialog({ kind: "newDir", value: "" })}>
        {t("files.toolbar.newDir")}
      </Button>
      <Button variant="outline" size="sm" data-testid="rail-files-toolbar-upload" onClick={() => openUploadPicker(dir)}>
        <Upload className="size-4" aria-hidden />
        {t("files.toolbar.upload")}
      </Button>
      <Button variant="ghost" size="sm" data-testid="rail-files-toolbar-refresh" aria-label={t("files.toolbar.refresh")} onClick={onToolbarRefresh}>
        <RefreshCw className="size-4" aria-hidden />
      </Button>
      <Button
        variant="ghost"
        size="sm"
        data-testid="rail-files-toggle-hidden"
        aria-pressed={showHiddenDirs}
        aria-label={showHiddenDirs ? t("files.toolbar.hideHiddenDirs") : t("files.toolbar.showHiddenDirs")}
        title={showHiddenDirs ? t("files.toolbar.hideHiddenDirs") : t("files.toolbar.showHiddenDirs")}
        onClick={toggleShowHiddenDirs}
      >
        {showHiddenDirs ? <Eye className="size-4" aria-hidden /> : <EyeOff className="size-4" aria-hidden />}
      </Button>
      <QuickOpen project={project ?? ""} testId="rail-files-quick-open" onOpen={onQuickOpenPath} />
    </div>
  );

  const uploadPanel =
    uploadQueue.length > 0 ? (
      <div data-testid="rail-files-upload-queue" className="shrink-0 border-b px-2 py-1 text-xs">
        <div className="mb-0.5 font-medium text-muted-foreground">{t("files.upload.queueTitle")}</div>
        {uploadQueue.map((it) => {
          const percent = it.total > 0 ? Math.min(100, Math.round((it.loaded / it.total) * 100)) : 0;
          return (
            <div key={it.id} data-testid={`rail-files-upload-item-${it.name}`} data-status={it.status} className="py-0.5">
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate" title={it.name}>
                  {it.name}
                </span>
                <span className={it.status === "failed" ? "text-destructive" : "text-muted-foreground"}>
                  {it.status === "uploading"
                    ? t("files.upload.uploading")
                    : it.status === "done"
                      ? t("files.upload.done")
                      : it.status === "canceled"
                        ? t("files.upload.canceled")
                        : t("files.upload.failed")}
                </span>
              </div>
              {it.status === "uploading" ? (
                <div
                  className="mt-0.5 h-1 w-full overflow-hidden rounded bg-muted"
                  role="progressbar"
                  aria-valuenow={percent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div className="h-full bg-primary transition-all" style={{ width: `${percent}%` }} />
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    ) : null;

  const dialogNode = dialog ? (
    <Dialog open onOpenChange={(open) => { if (!open) setDialog(null); }}>
      <DialogContent data-testid="rail-files-dialog">
        <DialogHeader>
          <DialogTitle>{t(DIALOG_TITLE_KEY[dialog.kind])}</DialogTitle>
          <DialogDescription>{t("files.dialog.nameLabel")}</DialogDescription>
        </DialogHeader>
        <input
          data-testid="rail-files-dialog-input"
          aria-label={t("files.dialog.nameLabel")}
          value={dialog.value}
          autoFocus
          onChange={(e) => setDialog((d) => (d ? { ...d, value: e.target.value } : d))}
          onKeyDown={(e) => {
            if (e.key === "Enter") void runDialog();
          }}
          className="h-9 w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
        />
        <DialogFooter>
          <Button variant="outline" data-testid="rail-files-dialog-cancel" onClick={() => setDialog(null)}>
            {t("files.dialog.cancel")}
          </Button>
          <Button data-testid="rail-files-dialog-confirm" disabled={dialogBusy} onClick={() => void runDialog()}>
            {t("files.dialog.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  ) : null;

  const treeContent = (
    <FileTree project={project} selectedPath={selected} onSelect={onSelectTreePath} onDirectoryOpen={onTreeDirectoryOpen} showHiddenDirs={showHiddenDirs} onRowDrop={onTreeRowDrop} controller={treeController} />
  );
  const listContent = (
    <>
      {listError ? (
        <div data-testid="rail-files-list-error" className="py-3 text-center text-xs text-destructive">
          {t("files.list.loadFailed")}
        </div>
      ) : null}
      {sorted?.length === 0 ? (
        <div data-testid="rail-files-list-empty" className="py-3 text-center text-xs text-muted-foreground">
          {t("files.list.empty")}
        </div>
      ) : null}
      {sorted?.map((entry) => {
        const path = joinRel(dir, entry.name);
        const isDir = entry.type === "directory";
        const renaming = renamingPath === path;
        const iconBtn =
          "flex size-7 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground";
        return (
          <div key={entry.name} data-testid={`rail-files-row-${entry.name}`} className="flex items-center gap-1 border-b border-border/40 py-0.5">
            {renaming ? (
              <div className="min-w-0 flex-1">
                <InlineRenameInput
                  initial={entry.name}
                  testId={`rail-files-rename-input-${entry.name}`}
                  onCommit={(newName) => commitRename(path, newName)}
                  onCancel={() => setRenamingPath(null)}
                />
              </div>
            ) : (
            <button
              type="button"
              data-testid={`rail-files-row-name-${entry.name}`}
              onClick={() => openEntry(entry)}
              className="min-w-0 flex-1 truncate rounded text-left text-sm transition-colors hover:text-primary"
              title={path}
            >
              {isDir ? <span className="mr-1" aria-hidden>▸</span> : null}
              {entry.name}
            </button>
            )}            <span className="shrink-0 text-xs text-muted-foreground">
              {entry.size == null ? t(TYPE_KEY[entry.type]) : formatSize(entry.size)}
            </span>
            {isDir ? (
              <button
                type="button"
                data-testid={`rail-files-upload-here-${entry.name}`}
                aria-label={t("files.menu.uploadHere")}
                title={t("files.menu.uploadHere")}
                onClick={() => openUploadPicker(path)}
                className={iconBtn}
              >
                <Upload className="size-3.5" aria-hidden />
              </button>
            ) : (
              <button
                type="button"
                data-testid={`rail-files-download-${entry.name}`}
                aria-label={t("files.menu.download")}
                title={t("files.menu.download")}
                onClick={() => downloadEntry(path)}
                className={iconBtn}
              >
                <Download className="size-3.5" aria-hidden />
              </button>
            )}
            <button
              type="button"
              data-testid={`rail-files-rename-${entry.name}`}
              aria-label={t("files.menu.rename")}
              title={t("files.menu.rename")}
              onClick={() => setRenamingPath(path)}
              className={iconBtn}
            >
              <Pencil className="size-3.5" aria-hidden />
            </button>
            <button
              type="button"
              data-testid={`rail-files-move-${entry.name}`}
              aria-label={t("files.menu.move")}
              title={t("files.menu.move")}
              onClick={() => setMoveDialog({ from: path })}
              className={iconBtn}
            >
              <ArrowRightLeft className="size-3.5" aria-hidden />
            </button>
            <button
              type="button"
              data-testid={`rail-files-delete-${entry.name}`}
              aria-label={t("files.menu.remove")}
              title={t("files.menu.remove")}
              onClick={() => {
                setDeleteChildCount(null);
                setDeleteConfirm({ path, isDir });
              }}
              className={iconBtn}
            >
              <Trash2 className="size-3.5" aria-hidden />
            </button>
          </div>
        );
      })}
    </>
  );
  // 面板预览的目录内切换（2026-12-19）：当前面包屑目录下的文件按列表现有顺序（目录不进序列），到头停；
  // 列表还在加载 / 加载失败时没有序列（按钮不渲染）。项目外模式按 outside.dir 下的文件。切换走列表行
  // 同一通路（选中 + openSeq 自增 + 树定位），编辑态脏态守卫也在那条通路里
  const dirFiles = useMemo(() => {
    if (inOutside) {
      const base = outside.outside?.dir ?? "/";
      return outside.entries ? outside.entries.filter((e) => e.type !== "directory").map((e) => joinAbs(base, e.name)) : null;
    }
    return sorted ? sorted.filter((e) => e.type !== "directory").map((e) => joinRel(dir, e.name)) : null;
  }, [inOutside, outside.outside?.dir, outside.entries, sorted, dir]);
  const currentSelected = inOutside ? outsideSelected : selected;
  const selectedIndex = dirFiles !== null && currentSelected !== null ? dirFiles.indexOf(currentSelected) : -1;
  const shiftPreview = (delta: number) => {
    if (dirFiles === null || selectedIndex < 0) return;
    const next = dirFiles[selectedIndex + delta];
    if (next === undefined) return;
    if (inOutside) {
      const name = next.slice(next.lastIndexOf("/") + 1);
      outside.openEntry({ name, type: "file", size: null, mtime: null });
      // 窄栈推入靠 selectionKey 变化：项目外模式的键也带 openSeq，切回刚看过的文件时同样重新推入
      setOpenSeq((n) => n + 1);
      return;
    }
    onQuickOpenPath(next);
  };
  const navigation: PreviewNavigation | undefined =
    dirFiles !== null && selectedIndex >= 0
      ? { index: selectedIndex, total: dirFiles.length, onShift: shiftPreview, inline: layout !== "stacked" }
      : undefined;
  // 项目外模式：列表换只读绝对路径列表；树照旧渲染当前项目
  const listPane = inOutside ? (
    <OutsideList
      dir={outside.outside?.dir ?? "/"}
      entries={outside.entries}
      listError={outside.listError}
      loading={outside.loading}
      onOpenEntry={outside.openEntry}
      testId="rail-files-outside"
    />
  ) : (
    listContent
  );
  const previewContent = inOutside ? (
    outsideSelected !== null ? (
      <FilePreview
        key={outsideSelected}
        path={outsideSelected}
        absolutePath={outsideSelected}
        navigation={navigation}
        renderActions={() => <OutsideDownloadAction path={outsideSelected ?? ""} />}
        enableImageInline
      />
    ) : (
      <div className="flex flex-1 items-center justify-center p-2 text-sm text-muted-foreground">
        {t("files.preview.empty")}
      </div>
    )
  ) : selected ? (
    editingPath === selected ? (
      <FileEditor key={selected} project={project} path={selected} dirtyRef={editDirtyRef} onBack={leaveEdit} onSave={saveEditingFile} />
    ) : (
      <FilePreview key={selected} project={project} path={selected} navigation={navigation} renderActions={editAction} enableImageInline />
    )
  ) : (
    <div className="flex flex-1 items-center justify-center p-2 text-sm text-muted-foreground">
      {t("files.preview.empty")}
    </div>
  );

  // 当前路径面包屑：根（项目名）+ 逐段可点回跳。窄档经窄栈 breadcrumb 槽位渲染
  // （list/preview 两层可见），宽档在面板顶部共享位置渲染；项目外模式换绝对路径面包屑
  const breadcrumbNav = inOutside ? (
    <OutsideBreadcrumb dir={outside.outside?.dir ?? "/"} onNavigate={outside.navigate} testId="rail-files-outside" />
  ) : (
    <nav
      aria-label={t("files.list.heading")}
      data-testid="rail-files-breadcrumb"
      className="flex h-8 shrink-0 items-center gap-0.5 overflow-x-auto border-b px-2 text-xs text-muted-foreground"
    >
      <button
        type="button"
        data-testid="rail-files-breadcrumb-root"
        onClick={() => setDir("")}
        className="rounded px-1 transition-colors hover:text-foreground"
      >
        {project ? baseName(project) : t("files.breadcrumb.root")}
      </button>
      {breadcrumbs.map((seg, i) => (
        <span key={`${i}-${seg}`} className="flex items-center">
          <ChevronRight className="size-3" aria-hidden />
          <button
            type="button"
            onClick={() => setDir(breadcrumbs.slice(0, i + 1).join("/"))}
            className="rounded px-1 transition-colors hover:text-foreground"
          >
            {seg}
          </button>
        </span>
      ))}
    </nav>
  );

  // 窄档列表槽位：上传队列 + 列表行（滚动由窄栈 list 槽位承担）；项目外模式无上传队列
  const stackedListPane = (
    <>
      {inOutside ? null : uploadPanel}
      <div data-testid="rail-files-list-pane" className="flex flex-col px-2 py-1">
        {listPane}
      </div>
    </>
  );
  const activeToolbar = inOutside ? <OutsideToolbar onExit={outside.exit} onRefresh={outside.refresh} testId="rail-files-outside" /> : toolbar;
  // 窄栈选中键：项目外模式用绝对路径，保证同一文件连点两次也重新推入
  const stackSelectionKey = inOutside
    ? outsideSelected === null
      ? null
      : `${outsideSelected}#${fileRevealSeq}#${openSeq}`
    : selected === null
      ? null
      : `${selected}#${openSeq}`;

  const emptyState = (
    <div className="flex flex-1 items-center justify-center p-4 text-sm text-muted-foreground">
      {t("files.project.empty")}
    </div>
  );

  return (
    <div ref={rootRef} data-testid="rail-files-panel" data-layout={layout} className="flex h-full min-h-0 flex-col" {...drop.dragHandlers}>
      {/* 会话路径列表（2026-12-18）：已加载消息里的文件路径总览，各布局档都在最顶部 */}
      <SessionPathList />
      {layout === "stacked" ? (
        project || inOutside ? (
          // 窄档单列推入式（files-ux-revamp 任务 5）：list -> preview -> edit 三层由
          // 窄栈派生渲染，树不在窄档渲染；openSeq 每次打开自增驱动“重按同一文件
          // 再次推入”
          <NarrowStack
            testId="rail-files-narrow-stack"
            breadcrumb={breadcrumbNav}
            toolbar={activeToolbar}
            list={stackedListPane}
            preview={previewContent}
            previewTools={navigation ? <PreviewNav index={navigation.index} total={navigation.total} onShift={navigation.onShift} /> : undefined}
            editing={editingPath !== null && selected !== null}
            selectionKey={stackSelectionKey}
            onBackGuard={guardDirty}
          />
        ) : (
          emptyState
        )
      ) : (
        <>
          {activeToolbar}
          {breadcrumbNav}
          {inOutside ? null : uploadPanel}
          {project || inOutside ? (
          /* 宽档（>600）：树列宽可拖拽记忆（rail-files-resize，默认 14rem）+ 右侧内容区；
             split（601-899）内容区上下分（仅树手柄），columns（≥900）列表列宽可拖拽
             记忆（默认 20rem），预览列恒为剩余宽自适应 */
          <div data-testid="rail-files-columns" className="flex min-h-0 flex-1">
            <div
              data-testid="rail-files-tree-pane"
              style={{ width: treeWidth }}
              className="shrink-0 overflow-y-auto p-1"
            >
              {treeContent}
            </div>
            {resizeHandle(
              "rail-files-resize-handle-tree",
              t("files.resize.railTreeAriaLabel"),
              treeWidth,
              RAIL_FILES_TREE_MIN,
              RAIL_FILES_TREE_MAX,
              {
                onPointerDown: onTreePointerDown,
                onPointerMove: onTreePointerMove,
                onPointerUp: onTreePointerUp,
                onPointerCancel: onTreePointerCancel,
                onKeyDown: onTreeKeyDown,
                onDoubleClick: onTreeDoubleClick,
              },
            )}
            <div className={`flex min-h-0 min-w-0 flex-1 ${layout === "columns" ? "flex-row" : "flex-col"}`}>
              <div
                data-testid="rail-files-list-pane"
                style={layout === "columns" ? { width: listWidth } : undefined}
                className={`min-h-0 min-w-0 overflow-y-auto px-2 py-1 ${
                  layout === "columns" ? "shrink-0 border-r" : "flex-1"
                }`}
              >
                {listPane}
              </div>
              {layout === "columns"
                ? resizeHandle(
                    "rail-files-resize-handle-list",
                    t("files.resize.railListAriaLabel"),
                    listWidth,
                    RAIL_FILES_LIST_MIN,
                    RAIL_FILES_LIST_MAX,
                    {
                      onPointerDown: onListPointerDown,
                      onPointerMove: onListPointerMove,
                      onPointerUp: onListPointerUp,
                      onPointerCancel: onListPointerCancel,
                      onKeyDown: onListKeyDown,
                      onDoubleClick: onListDoubleClick,
                    },
                  )
                : null}
              <div
                data-testid="rail-files-preview-pane"
                className={`min-h-0 flex-1 overflow-y-auto p-2 ${layout === "columns" ? "" : "border-t"}`}
              >
                {previewContent}
              </div>
            </div>
          </div>
          ) : (
            emptyState
          )}
        </>
      )}
      {/* 隐藏文件选择器（多选；目标目录由 openUploadPicker 预置） */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        data-testid="rail-files-upload-input"
        className="hidden"
        onChange={(e) => void onFilesPicked(e.target.files)}
      />
      {/* 拖放覆盖层（任务 10）：仅提示用，pointer-events-none 让 drop 穿透到目录行 */}
      {drop.showOverlay ? (
        <div
          data-testid="rail-files-dropzone"
          aria-hidden
          className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-background/70"
        >
          <div className="rounded-lg border border-dashed border-ring bg-background/90 px-6 py-4 text-sm text-foreground shadow-lg">
            {t("files.drop.overlayHint", { dir: dir || "/" })}
          </div>
        </div>
      ) : null}
      {dialogNode}
      {moveDialog && project ? (
        <FsMoveDialog
          project={project}
          from={moveDialog.from}
          onDone={(moved, to) => {
            setMoveDialog(null);
            if (moved && to) refetchAfterOp({ op: "move", from: moveDialog.from, to });
          }}
          onClose={() => setMoveDialog(null)}
        />
      ) : null}
      {deleteConfirm ? (
        <DeleteConfirmDialog
          path={deleteConfirm.path}
          isDir={deleteConfirm.isDir}
          childCount={deleteChildCount}
          busy={deleteBusy}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setDeleteConfirm(null)}
        />
      ) : null}
      {conflict ? (
        <FsConflictDialog
          desc={
            conflict.kind === "move"
              ? t("files.conflict.moveDesc", { path: conflict.target })
              : t("files.conflict.uploadDesc", { name: conflict.file?.name ?? "", dir: conflict.target })
          }
          existing={
            conflict.existing
              ? t("files.conflict.existingInfo", {
                  kind: conflict.existing.kind ?? "",
                  size: conflict.existing.size != null ? formatSize(conflict.existing.size) : "",
                })
              : undefined
          }
          busy={conflictBusy}
          keepBothReason={conflict.kind === "upload" ? t("files.conflict.keepBothDisabled") : undefined}
          onOverwrite={() =>
            conflict.kind === "move" ? void resolveMoveConflict("overwrite") : resolveUploadConflict("overwrite")
          }
          onKeepBoth={() => {
            if (conflict.kind === "move") void resolveMoveConflict("rename");
            else resolveUploadConflict("cancel");
          }}
          onCancel={() => {
            if (conflict.kind === "move") setConflict(null);
            else resolveUploadConflict("cancel");
          }}
        />
      ) : null}
    </div>
  );
}
