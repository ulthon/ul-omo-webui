// 项目跟随式文件管理页（builtin-file-management 任务 2）：fixed 全屏覆盖层形态同
// SettingsPage（shell 依据 ui store filesPageOpen 条件渲染，SSE 不中断）。
// 三栏：左=项目目录树（复用 file-tree.tsx，新增可选 onDirectoryOpen 同步中栏）；
// 中=当前目录文件列表（名称/大小/mtime/类型列，列头点击排序，目录恒优先；
// 单击目录进入、单击文件右栏预览）；右=FilePreview 复用（复用组件自带只读约束）。
// 页头：项目下拉（ui store projects，bootstrap 已从 GET /api/projects 填充；
// 空时兜底自拉一次）+ 当前路径面包屑。默认项目 = 选中会话派生的活跃项目
// （useActiveProject），无选中时取列表首个。
// 操作面（任务 6）：列表上方工具栏（新建文件/新建目录/上传/刷新）+ 列表与树右键
// 菜单（下载/重命名/移动/删除，目录加“在此上传”）；上传 = 文件选择器多选 +
// 逐个排队（进度条 + 结果态）；重命名/移动 = 对话框输入目标相对路径（移动支持
// 跨目录路径）；操作成功后重取当前目录与树（不做乐观更新）；失败 toast
// （apiErrorMessage 错误码词典文案）。无拖拽、无批量勾选（后续任务也不做，计划 Must NOT）。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, DragEvent as ReactDragEvent } from "react";
import { ChevronRight, Eye, EyeOff, Pencil, RefreshCw, Upload, X } from "lucide-react";
import { api, ApiError, FsUploadConflictError } from "@/lib/api";
import type { FsFileResponse, FsTreeEntry } from "@/lib/api";
import { useIsMobile } from "@/lib/use-is-mobile";
import { useT } from "@/i18n/i18n";
import { apiErrorMessage } from "@/i18n/errors";
import { useUiStore } from "@/stores/ui";
import { useActiveProject } from "@/stores/sessions";
import { FileTree } from "@/components/file-tree/file-tree";
import { dirsAfterOp, parentOf, useFileTreeController, type FsOpPlan } from "@/components/file-tree/file-tree-controller";
import { invalidateGitStatusCache } from "@/components/file-tree/preview-git-badge";
import { FilePreview } from "@/components/file-tree/file-preview";
import { FileEditor } from "@/components/files/file-editor";
import { NarrowStack } from "@/components/files/narrow-stack";
import { QuickOpen } from "@/components/files/quick-open";
import { editBlockReasonKey, isEditableFile } from "@/components/files/edit-eligibility";
import { DeleteConfirmDialog, FsConflictDialog, FsMoveDialog } from "@/components/files/fs-dialogs";
import { InlineRenameInput } from "@/components/files/inline-rename";
import { extractDropFiles, useDragDropUpload } from "@/components/files/drop-upload";
import { OutsideBreadcrumb, OutsideDownloadAction, OutsideList, OutsideToolbar, useOutsideFiles } from "@/components/files/outside-files";
import {
  FILES_LEFT_DEFAULT,
  FILES_LEFT_MAX,
  FILES_LEFT_MIN,
  FILES_RIGHT_DEFAULT,
  FILES_RIGHT_MAX,
  FILES_RIGHT_MIN,
  clampFilesLeftWidth,
  clampFilesRightWidth,
  readFilesLeftWidthPreference,
  readFilesRightWidthPreference,
  readFilesShowHiddenPreference,
  writeFilesLeftWidthPreference,
  writeFilesRightWidthPreference,
  writeFilesShowHiddenPreference,
} from "./files-resize";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

type SortKey = "name" | "size" | "mtime" | "type";
type SortDir = "asc" | "desc";
// files-ux-revamp 任务 9：rename/move 走行内编辑与 FsMoveDialog，对话框只余新建类
type OpDialogKind = "newFile" | "newDir";

/** 右键菜单目标（列表行/树行统一形状；scope 供菜单项差异：目录才有“在此上传”） */
interface ContextMenuTarget {
  x: number;
  y: number;
  path: string;
  isDir: boolean;
  /** 菜单来源面（files-ux-revamp 任务 9）：行内重命名只在发起面渲染输入框——
   * 同一路径常同时存在于列表与树，两面同时进编辑态会互抢焦点（autofocus
   * 链上先 blur 后取消），故按面互斥 */
  surface: "list" | "tree";
}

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

/** 冲突三选状态：move 409（from/to 重试参数）与 upload 409（待重传文件与队列项） */
interface ConflictState {
  kind: "move" | "upload";
  /** move：源路径 */
  from: string | null;
  /** move：目标相对路径；upload：目标目录 */
  target: string;
  /** upload：待重传文件（File 对象含文件名）与队列项 id */
  file: File | null;
  uploadId: number | null;
  /** 409 载荷携带的既有条目信息（upload 有，move 无） */
  existing: { path?: string; kind?: string; size?: number } | null;
}

/** fs/tree 条目 + 服务端增补的 size/mtime（类型在 lib/api 未同步前本地扩展） */
interface ListEntry extends FsTreeEntry {
  size: number | null;
  mtime: number | null;
}

const MOBILE_FILES_QUERY = "(max-width: 768px)";

/** 末段路径（面包屑/回退展示） */
function baseName(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : path;
}

/** 项目内相对路径拼接（"" 根特判） */
function joinRel(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

function sortLabelKey(key: SortKey): "files.list.sortByName" | "files.list.sortBySize" | "files.list.sortByMtime" | "files.list.sortByType" {
  switch (key) {
    case "name":
      return "files.list.sortByName";
    case "size":
      return "files.list.sortBySize";
    case "mtime":
      return "files.list.sortByMtime";
    case "type":
      return "files.list.sortByType";
  }
}

const LIST_KEY: Record<SortKey, "files.list.name" | "files.list.size" | "files.list.mtime" | "files.list.type"> = {
  name: "files.list.name",
  size: "files.list.size",
  mtime: "files.list.mtime",
  type: "files.list.type",
};

const TYPE_KEY: Record<FsTreeEntry["type"], "files.type.directory" | "files.type.file" | "files.type.symlink" | "files.type.other"> = {
  directory: "files.type.directory",
  file: "files.type.file",
  symlink: "files.type.symlink",
  other: "files.type.other",
};

interface SortState {
  key: SortKey;
  dir: SortDir;
}

/** 字节人性化展示（B/KB/MB/GB，一位小数；超大档位直接 GB） */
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

/** 本地时区 YYYY-MM-DD HH:mm */
function formatMtime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 目录恒优先；size/mtime 按真实值排序（null 恒排在有值之后），同值回退名称序 */
function compareEntries(a: ListEntry, b: ListEntry, sort: SortState): number {
  const dirDelta = Number(b.type === "directory") - Number(a.type === "directory");
  if (dirDelta !== 0) return dirDelta;
  const sign = sort.dir === "asc" ? 1 : -1;
  const nameDelta = a.name.localeCompare(b.name);
  const fallback = () => (nameDelta !== 0 ? sign * nameDelta : 0);
  if (sort.key === "type") {
    const typeDelta = a.type.localeCompare(b.type);
    return typeDelta !== 0 ? sign * typeDelta : nameDelta;
  }
  if (sort.key === "size") {
    if (a.size == null || b.size == null) {
      if (a.size == null && b.size == null) return fallback();
      return a.size == null ? 1 : -1;
    }
    return a.size !== b.size ? sign * (a.size - b.size) : fallback();
  }
  if (sort.key === "mtime") {
    if (a.mtime == null || b.mtime == null) {
      if (a.mtime == null && b.mtime == null) return fallback();
      return a.mtime == null ? 1 : -1;
    }
    return a.mtime !== b.mtime ? sign * (a.mtime - b.mtime) : fallback();
  }
  return sign * nameDelta;
}

export function FilesPage() {
  const t = useT();
  const pushGlobalError = useUiStore((s) => s.pushGlobalError);
  const showToast = useUiStore((s) => s.showToast);
  const storeProjects = useUiStore((s) => s.projects);
  const setStoreProjects = useUiStore((s) => s.setProjects);
  const activeProject = useActiveProject();
  const setFilesPageOpen = useUiStore((s) => s.setFilesPageOpen);
  const isMobile = useIsMobile(MOBILE_FILES_QUERY);

  // 项目表：直接读 bootstrap 填充的 ui store；空（未引导完/直接挂载）时自拉一次兜底（写回 store，派生即可见）
  const projects = storeProjects;
  const [projectsError, setProjectsError] = useState(false);
  useEffect(() => {
    if (projects.length > 0) return;
    let cancelled = false;
    api
      .listProjects()
      .then((res) => {
        if (cancelled) return;
        setStoreProjects(res.projects);
      })
      .catch(() => {
        if (!cancelled) setProjectsError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [projects.length, setStoreProjects]);

  // 当前项目：本地 state 只存用户显式选择；渲染期派生生效值——显式选择在表内优先，
  // 否则选中会话派生的活跃项目（activeProject 在表内），否则列表首个。无 effect 级联。
  const [pickedProject, setPickedProject] = useState<string | null>(null);
  const project = useMemo(() => {
    if (pickedProject && projects.some((p) => p.projectPath === pickedProject)) return pickedProject;
    if (activeProject && projects.some((p) => p.projectPath === activeProject)) return activeProject;
    return projects[0]?.projectPath ?? null;
  }, [pickedProject, projects, activeProject]);

  const [dir, setDir] = useState("");

  // 桌面三栏拖宽记忆（files-panel-oc 任务 2）：仿 shell.tsx 侧栏手柄模式——state +
  // ref 镜像，pointer capture 拖拽实时钳制，pointerup 落记忆，双击重置默认；
  // 左栏手柄右移变宽，右栏手柄左移变宽。移动端三态切换不消费。
  const [leftWidth, setLeftWidth] = useState(() => readFilesLeftWidthPreference());
  const [rightWidth, setRightWidth] = useState(() => readFilesRightWidthPreference());
  // 文件树噪音目录显示开关（files-ux-revamp 任务 6）：localStorage 记忆，切换即时生效
  const [showHiddenDirs, setShowHiddenDirs] = useState(() => readFilesShowHiddenPreference());
  const toggleShowHiddenDirs = () => {
    setShowHiddenDirs((v) => {
      writeFilesShowHiddenPreference(!v);
      return !v;
    });
  };
  const leftWidthRef = useRef(leftWidth);
  const rightWidthRef = useRef(rightWidth);
  const leftDragRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const rightDragRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);

  const applyLeftWidth = (next: number) => {
    leftWidthRef.current = next;
    setLeftWidth(next);
  };
  const applyRightWidth = (next: number) => {
    rightWidthRef.current = next;
    setRightWidth(next);
  };
  const onLeftPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    leftDragRef.current = { pointerId: e.pointerId, startX: e.clientX, startWidth: leftWidthRef.current };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onRightPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    rightDragRef.current = { pointerId: e.pointerId, startX: e.clientX, startWidth: rightWidthRef.current };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  // 左栏手柄右移变宽；右栏手柄左移变宽（方向相反，delta 取负）
  const onLeftPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = leftDragRef.current;
    if (!drag) return;
    applyLeftWidth(clampFilesLeftWidth(drag.startWidth + (e.clientX - drag.startX)));
  };
  const onRightPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = rightDragRef.current;
    if (!drag) return;
    applyRightWidth(clampFilesRightWidth(drag.startWidth - (e.clientX - drag.startX)));
  };
  // pointerup：落记忆；pointercancel：只终止拖拽（宽度已实时钳制，记忆留给下次完整拖拽）
  const onLeftPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!leftDragRef.current) return;
    leftDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    writeFilesLeftWidthPreference(leftWidthRef.current);
  };
  const onRightPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!rightDragRef.current) return;
    rightDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    writeFilesRightWidthPreference(rightWidthRef.current);
  };
  const onLeftPointerCancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    leftDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  const onRightPointerCancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    rightDragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  // 键盘微调（可聚焦分隔条）：左右方向键 ±16px 并即时记忆
  const onLeftKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next = clampFilesLeftWidth(leftWidthRef.current + (e.key === "ArrowLeft" ? -16 : 16));
    applyLeftWidth(next);
    writeFilesLeftWidthPreference(next);
  };
  const onRightKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next = clampFilesRightWidth(rightWidthRef.current + (e.key === "ArrowLeft" ? 16 : -16));
    applyRightWidth(next);
    writeFilesRightWidthPreference(next);
  };
  const onLeftDoubleClick = () => {
    applyLeftWidth(FILES_LEFT_DEFAULT);
    writeFilesLeftWidthPreference(FILES_LEFT_DEFAULT);
  };
  const onRightDoubleClick = () => {
    applyRightWidth(FILES_RIGHT_DEFAULT);
    writeFilesRightWidthPreference(FILES_RIGHT_DEFAULT);
  };

  const [selected, setSelected] = useState<string | null>(null);
  // 项目外模式（2026-12-01 聊天路径预览）：absolute 目标 → 中列表与预览切到 /api/fs/abs/*，
  // 树与项目内 dir/selected 不动；点树 / 返回项目 / 项目内定位即退出
  const outside = useOutsideFiles();
  const inOutside = outside.outside !== null;
  const outsideSelected = outside.outside?.selected ?? null;
  // 打开令牌（files-ux-revamp 任务 5）：每次文件打开动作自增（含重按同一文件），
  // 与 selected 组成复合键 `${selected}#${openSeq}` 供窄栈判定“新一次推入”；
  // selected 变回 null 的路径（changeProject/confirmDelete）内联归零
  const [openSeq, setOpenSeq] = useState(0);
  // 在线编辑态（任务 8）：editingPath = 正在编辑的文件；editDirtyRef 为编辑器脏态
  // 上报（FileEditor 契约，NotesView dirtyRef 先例）。所有切走路径先过 guardDirty。
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const editDirtyRef = useRef(false);
  /** 脏态守卫：未脏直接放行；脏时 confirm，确认后放行 */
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
  // 任务 9 保存接线：期望值（mtimeNs/size）由编辑器持有（打开时 GET 捕获、保存回执
  // 滚动），本层仅透传 fsSaveFile；409 file_changed 由编辑器捕获弹「重载/取消」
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
  // 切项目清路径与选中（事件处理器内做，不走 effect）；编辑中先过脏态守卫；
  // openSeq 随选中一并归零（窄栈复合键回未选中态）
  const changeProject = (next: string) => {
    if (editingPath && !guardDirty()) return;
    setEditingPath(null);
    setPickedProject(next);
    setDir("");
    setSelected(null);
    setOpenSeq(0);
  };

  // 中栏目录列表：项目或路径变化即重取。响应带键名缓存比对：键不匹配（切项目/切路径窗口）
  // 渲染期派生为未加载，不 effect 内同步清态
  const [{ key: loadedKey, entries, listError }, setList] = useState<{ key: string; entries: FsTreeEntry[] | null; listError: boolean }>({
    key: "",
    entries: null,
    listError: false,
  });
  const loadDir = useCallback((proj: string, path: string) => {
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
  }, [pushGlobalError]);
  useEffect(() => {
    if (!project) return;
    loadDir(project, dir);
  }, [project, dir, loadDir]);
  const currentKey = project ? `${project}|${dir}` : "";
  const loaded = loadedKey === currentKey && !listError ? entries : null;

  const [sort, setSort] = useState<SortState>({ key: "name", dir: "asc" });
  const sorted = useMemo(
    () => (loaded ? ([...loaded] as ListEntry[]).sort((a, b) => compareEntries(a, b, sort)) : null),
    [loaded, sort],
  );
  const toggleSort = (key: SortKey) => {
    setSort((prev) => (prev.key === key ? { key, dir: prev.dir === "asc" ? "desc" : "asc" } : { key, dir: "asc" }));
  };

  // 树控制器（files-ux-revamp 任务 3）：页面级唯一树数据源。写操作后经 dirsAfterOp
  // 失效矩阵局部刷新（refresh 回源、evict 逐出，展开态保留），不再 key 重挂载。
  // project 为空（无项目可用）时注入静默取数器抑制根加载（不发假请求）；project
  // 就位后经控制器项目切换重置自然回源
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

  // ---- 操作面（任务 6）：工具栏 + 右键菜单 + 对话框 + 上传队列 ----
  const [menu, setMenu] = useState<ContextMenuTarget | null>(null);
  const [dialog, setDialog] = useState<OpDialog | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  // 行内原地重命名（files-ux-revamp 任务 9 / IS-6）：正在重命名的条目相对路径 +
  // 发起面（列表行与树行共用一套 fsMove 提交流，但输入框只在发起面渲染）；
  // null = 无行在编辑
  const [renaming, setRenaming] = useState<{ path: string; surface: "list" | "tree" } | null>(null);
  // 树形移动选择器（任务 9）：打开中的移动源
  const [moveDialog, setMoveDialog] = useState<{ from: string } | null>(null);
  const [uploadQueue, setUploadQueue] = useState<UploadItem[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // 待上传目标目录：工具栏上传 = 当前目录；目录“在此上传”= 该目录
  const uploadDirRef = useRef<string>("");
  const uploadSeqRef = useRef(0);
  // 删除确认（任务 7）：目标 + 目录直接子条目数（弹窗打开时拉一次目录列表）
  const [deleteConfirm, setDeleteConfirm] = useState<DeleteConfirmState | null>(null);
  const [deleteChildCount, setDeleteChildCount] = useState<number | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  // 冲突三选（任务 7）：move 覆盖/保留两者直接重试；upload 覆盖重传 / 取消（保留两者
  // 置灰——服务端上传暂不支持 conflict:"rename"）。upload 决策经 resolver 阻塞上传队列
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [conflictBusy, setConflictBusy] = useState(false);
  const uploadConflictChoiceRef = useRef<((decision: "overwrite" | "cancel") => void) | null>(null);

  // 删除确认弹窗打开且目标为目录时拉一次直接子条目数（失败保持 null，弹窗显示统计中）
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

  const openDeleteConfirm = (path: string, isDir: boolean) => {
    setDeleteChildCount(null);
    setDeleteConfirm({ path, isDir });
  };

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

  /** move 三选重试：覆盖 overwrite:true / 保留两者 conflict:"rename"（exact 契约参数） */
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

  /** upload 三选：覆盖以 overwrite:true 重传同一 File；取消置队列项 canceled */
  const resolveUploadConflict = (choice: "overwrite" | "cancel") => {
    uploadConflictChoiceRef.current?.(choice);
  };

  /** 写操作成功后统一收口：重取当前目录（中栏列表）+ 树按失效矩阵局部刷新
   * （refresh 集中已加载/展开目录回源、evict 集只逐出不回源；展开态保留，
   * 不做乐观更新——计划口径） */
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

  /** 工具栏刷新：中栏列表重取 + 树全量局部刷新（refreshAll = 已加载目录集回源，
   * 保留展开态；替代旧的全量重挂载） */
  const onToolbarRefresh = useCallback(() => {
    if (project) loadDir(project, dir);
    treeController.refreshAll();
  }, [project, dir, loadDir, treeController]);

  const openMenu = (e: ReactMouseEvent, path: string, isDir: boolean, surface: "list" | "tree") => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, path, isDir, surface });
  };

  /** 树行右键：目标从行 DOM 解析（data-testid 路径 + aria-expanded 判目录），FileTree 零波及 */
  const onTreeContextMenu = (e: ReactMouseEvent) => {
    const target = e.target as HTMLElement;
    const row = typeof target.closest === "function" ? target.closest("[data-testid^='tree-row-']") : null;
    if (!(row instanceof HTMLElement)) return;
    const testid = row.getAttribute("data-testid");
    if (!testid) return;
    openMenu(e, testid.slice("tree-row-".length), row.getAttribute("aria-expanded") !== null, "tree");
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

  /** 多选逐个排队上传：每文件进度回写队列态；409 冲突（FsUploadConflictError 携带
   * existing）本任务仅 toast（确认弹窗/三选属任务 7）；全部结束后重取列表与树 */
  const onFilesPicked = async (fileList: FileList | File[] | null) => {
    // 先快照 FileList 再清空 input.value：e.target.files 与 input 是同一活对象，
    // 先清空会让快照变空（真实浏览器实测）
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
          onProgress: (loaded, total) =>
            setUploadQueue((q) => q.map((it) => (it.id === id ? { ...it, loaded, total } : it))),
        });
        setUploadQueue((q) => q.map((it) => (it.id === id ? { ...it, status: "done" } : it)));
      } catch (err) {
        if (err instanceof FsUploadConflictError) {
          // 409 target_exists：三选弹窗（任务 7）。保留两者置灰（服务端上传不支持
          // conflict:"rename"，discretionary 记录）；决策经 resolver 阻塞逐个排队，
          // 覆盖=overwrite:true 重传同一 File，取消=队列项置 canceled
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
                onProgress: (loaded, total) =>
                  setUploadQueue((q) => q.map((it) => (it.id === id ? { ...it, loaded, total } : it))),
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

  /** 行内重命名/树形移动共用提交流（files-ux-revamp 任务 9）：成功后携 move 计划
   * 局部刷新；409 target_exists 进既有三选弹窗（重试参数契约不变）；其余 toast */
  const submitMove = useCallback(
    async (from: string, to: string, fallbackKey: "files.op.renameFailed" | "files.op.moveFailed") => {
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
    },
    [project, refetchAfterOp, pushGlobalError, setConflict],
  );

  /** 行内重命名提交（列表行与树行共用）：同目录改名拼接，错误文案用重命名词典 */
  const commitRename = useCallback(
    (from: string, newName: string) => {
      setRenaming(null);
      void submitMove(from, joinRel(parentOf(from), newName), "files.op.renameFailed");
    },
    [submitMove],
  );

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
  // 桌面拖放（任务 10 / IS-7）：窄档（触屏语义）不启用；覆盖层文案指向当前目录。
  // 目录行 drop 会 stopPropagation，容器收尾不再执行，由 onTreeRowDrop 内自行 hideOverlay
  const drop = useDragDropUpload({
    enabled: !isMobile && project !== null && !inOutside,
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

  /** 对话框提交：新建走当前目录拼接；重命名/移动交 fsMove（to 为目标相对路径，跨目录合法）；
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

  const DIALOG_TITLE_KEY: Record<OpDialogKind, "files.dialog.newFileTitle" | "files.dialog.newDirTitle"> = {
    newFile: "files.dialog.newFileTitle",
    newDir: "files.dialog.newDirTitle",
  };

  const dialogNode = dialog ? (
    <Dialog open onOpenChange={(open) => { if (!open) setDialog(null); }}>
      <DialogContent data-testid="files-dialog">
        <DialogHeader>
          <DialogTitle>{t(DIALOG_TITLE_KEY[dialog.kind])}</DialogTitle>
          <DialogDescription>{t("files.dialog.nameLabel")}</DialogDescription>
        </DialogHeader>
        <input
          data-testid="files-dialog-input"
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
          <Button variant="outline" data-testid="files-dialog-cancel" onClick={() => setDialog(null)}>
            {t("files.dialog.cancel")}
          </Button>
          <Button data-testid="files-dialog-confirm" disabled={dialogBusy} onClick={() => void runDialog()}>
            {t("files.dialog.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  ) : null;

  const menuNode = menu ? (
    <>
      {/* 全屏透明层：点外关闭（右键再次打开由下层行处理） */}
      <div
        data-testid="files-menu-overlay"
        className="fixed inset-0 z-50"
        onClick={() => setMenu(null)}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu(null);
        }}
      />
      <div
        role="menu"
        data-testid="files-context-menu"
        style={{ left: menu.x, top: menu.y }}
        className="fixed z-50 min-w-36 rounded-lg border bg-popover p-1 text-sm text-popover-foreground shadow-md"
      >
        {menu.isDir ? (
          <button
            type="button"
            role="menuitem"
            data-testid="files-menu-upload-here"
            onClick={() => {
              const path = menu.path;
              setMenu(null);
              openUploadPicker(path);
            }}
            className="w-full rounded px-2 py-1.5 text-left transition-colors hover:bg-muted"
          >
            {t("files.menu.uploadHere")}
          </button>
        ) : (
          <button
            type="button"
            role="menuitem"
            data-testid="files-menu-download"
            onClick={() => {
              const path = menu.path;
              setMenu(null);
              downloadEntry(path);
            }}
            className="w-full rounded px-2 py-1.5 text-left transition-colors hover:bg-muted"
          >
            {t("files.menu.download")}
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          data-testid="files-menu-rename"
          onClick={() => {
            const path = menu.path;
            setMenu(null);
            // files-ux-revamp 任务 9：行内原地重命名（只在发起面渲染输入框）
            setRenaming({ path, surface: menu.surface });
          }}
          className="w-full rounded px-2 py-1.5 text-left transition-colors hover:bg-muted"
        >
          {t("files.menu.rename")}
        </button>
        <button
          type="button"
          role="menuitem"
          data-testid="files-menu-move"
          onClick={() => {
            const path = menu.path;
            setMenu(null);
            // files-ux-revamp 任务 9：树形目录选择器替换 typed-path 输入
            setMoveDialog({ from: path });
          }}
          className="w-full rounded px-2 py-1.5 text-left transition-colors hover:bg-muted"
        >
          {t("files.menu.move")}
        </button>
        <button
          type="button"
          role="menuitem"
          data-testid="files-menu-delete"
          onClick={() => {
            const path = menu.path;
            const isDir = menu.isDir;
            setMenu(null);
            openDeleteConfirm(path, isDir);
          }}
          className="w-full rounded px-2 py-1.5 text-left transition-colors hover:bg-muted"
        >
          {t("files.menu.remove")}
        </button>
      </div>
    </>
  ) : null;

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
  // 快速打开（files-ux-revamp 任务 7 / IS-3）：与行点击同一条打开路径——
  // setDir(父目录) + setSelected + openSeq 自增（重按同一文件也推入窄栈预览）+
  // 树 reveal 逐段导航定位；编辑中且脏时先过守卫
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
  // 绝对目标 → 项目外模式；项目内目标仅在目标项目等于本页生效项目时处理，走快速打开同一路径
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

  const onListRowClick = (entry: FsTreeEntry) => {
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

  const breadcrumbs = useMemo(() => dir.split("/").filter(Boolean), [dir]);

  const projectSelect = (
    <select
      data-testid="files-project-select"
      aria-label={t("files.project.selectAria")}
      value={project ?? ""}
      onChange={(e) => changeProject(e.target.value)}
      className="h-8 max-w-48 rounded-lg border border-input bg-transparent px-2 text-sm outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      {projects.length === 0 && <option value="">{t("files.project.empty")}</option>}
      {projects.map((p) => (
        <option key={p.projectPath} value={p.projectPath}>
          {baseName(p.projectPath)}
        </option>
      ))}
    </select>
  );

  const treePane = (
    <div data-testid="files-tree-pane" className="flex min-h-0 flex-col overflow-y-auto" onContextMenu={onTreeContextMenu}>
      {project ? (
        <FileTree
          project={project}
          selectedPath={selected}
          onSelect={onSelectTreePath}
          onDirectoryOpen={onTreeDirectoryOpen}
          showHiddenDirs={showHiddenDirs}
          controller={treeController}
          renamingPath={renaming?.surface === "tree" ? renaming.path : null}
          onRenameCommit={commitRename}
          onRenameCancel={() => setRenaming(null)}
          onRowDrop={onTreeRowDrop}
        />
      ) : null}
    </div>
  );

  const toolbar = (
    <div data-testid="files-toolbar" className="mb-2 flex shrink-0 items-center gap-1.5">
      <Button variant="outline" size="sm" data-testid="files-toolbar-new-file" onClick={() => setDialog({ kind: "newFile", value: "" })}>
        {t("files.toolbar.newFile")}
      </Button>
      <Button variant="outline" size="sm" data-testid="files-toolbar-new-dir" onClick={() => setDialog({ kind: "newDir", value: "" })}>
        {t("files.toolbar.newDir")}
      </Button>
      <Button variant="outline" size="sm" data-testid="files-toolbar-upload" onClick={() => openUploadPicker(dir)}>
        <Upload className="size-4" aria-hidden />
        {t("files.toolbar.upload")}
      </Button>
      <Button variant="ghost" size="sm" data-testid="files-toolbar-refresh" aria-label={t("files.toolbar.refresh")} onClick={onToolbarRefresh}>
        <RefreshCw className="size-4" aria-hidden />
      </Button>
      <Button
        variant="ghost"
        size="sm"
        data-testid="files-toggle-hidden"
        aria-pressed={showHiddenDirs}
        aria-label={showHiddenDirs ? t("files.toolbar.hideHiddenDirs") : t("files.toolbar.showHiddenDirs")}
        title={showHiddenDirs ? t("files.toolbar.hideHiddenDirs") : t("files.toolbar.showHiddenDirs")}
        onClick={toggleShowHiddenDirs}
      >
        {showHiddenDirs ? <Eye className="size-4" aria-hidden /> : <EyeOff className="size-4" aria-hidden />}
      </Button>
      <QuickOpen project={project ?? ""} testId="files-quick-open" onOpen={onQuickOpenPath} />
    </div>
  );

  const uploadPanel =
    uploadQueue.length > 0 ? (
      <div data-testid="files-upload-queue" className="mb-2 rounded-lg border p-2 text-xs">
        <div className="mb-1 font-medium text-muted-foreground">{t("files.upload.queueTitle")}</div>
        {uploadQueue.map((it) => {
          const percent = it.total > 0 ? Math.min(100, Math.round((it.loaded / it.total) * 100)) : 0;
          return (
            <div key={it.id} data-testid={`files-upload-item-${it.name}`} data-status={it.status} className="py-1">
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


  const listPane = (
    <div data-testid="files-list-pane" className="flex min-h-0 flex-col">
      {uploadPanel}
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="border-b text-left text-xs text-muted-foreground">
            {(["name", "size", "mtime", "type"] as const).map((key) => (
              <th key={key} scope="col" className="py-1.5 pr-2 font-normal">
                <button
                  type="button"
                  data-testid={`files-sort-${key}`}
                  aria-label={t(sortLabelKey(key))}
                  onClick={() => toggleSort(key)}
                  className="flex items-center gap-0.5 rounded px-1 transition-colors hover:text-foreground"
                >
                  {t(LIST_KEY[key])}
                  {sort.key === key ? <span aria-hidden>{sort.dir === "asc" ? "↑" : "↓"}</span> : null}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {!sorted && !listError && project ? (
            <tr>
              <td colSpan={4} className="py-6 text-center text-muted-foreground">
                …
              </td>
            </tr>
          ) : null}
          {listError && project ? (
            <tr>
              <td data-testid="files-list-error" colSpan={4} className="py-6 text-center text-destructive">
                {t("files.list.loadFailed")}
              </td>
            </tr>
          ) : null}
          {sorted?.length === 0 ? (
            <tr>
              <td data-testid="files-list-empty" colSpan={4} className="py-6 text-center text-muted-foreground">
                {t("files.list.empty")}
              </td>
            </tr>
          ) : null}
          {sorted?.map((entry) => {
            const rowPath = joinRel(dir, entry.name);
            const isRenaming = renaming?.surface === "list" && renaming.path === rowPath;
            return (
              <tr key={entry.name} className="border-b border-border/40">
                <td className="py-1.5 pr-2">
                  {isRenaming ? (
                    <InlineRenameInput
                      initial={entry.name}
                      testId={`files-rename-input-${entry.name}`}
                      onCommit={(newName) => commitRename(rowPath, newName)}
                      onCancel={() => setRenaming(null)}
                    />
                  ) : (
                  <button
                    type="button"
                    data-testid={`files-row-${entry.name}`}
                    onClick={() => onListRowClick(entry)}
                    onContextMenu={(e) => openMenu(e, rowPath, entry.type === "directory", "list")}
                    className="w-full truncate rounded text-left transition-colors hover:text-primary"
                    title={entry.name}
                  >
                    {entry.type === "directory" ? <span className="mr-1" aria-hidden>▸</span> : null}
                    {entry.name}
                  </button>
                  )}
                </td>
                <td className="py-1.5 pr-2 text-muted-foreground">
                  {entry.size == null ? t("files.list.notAvailable") : formatSize(entry.size)}
                </td>
                <td className="py-1.5 pr-2 text-muted-foreground">
                  {entry.mtime == null ? t("files.list.notAvailable") : formatMtime(entry.mtime)}
                </td>
                <td className="py-1.5 pr-2 text-muted-foreground">{t(TYPE_KEY[entry.type])}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  /** 预览面板「编辑」钮（任务 8）：资格三条件不满足时置灰带原因提示 */
  const editAction = (data: FsFileResponse) => {
    const label = t("files.edit.button");
    if (!isEditableFile(data)) {
      const reason = t(editBlockReasonKey(data));
      return (
        <button
          type="button"
          data-testid="files-edit-button"
          data-ineligible="true"
          disabled
          title={reason}
          aria-label={`${label}：${reason}`}
          className="flex h-11 shrink-0 cursor-not-allowed items-center gap-1.5 rounded-lg border border-input px-3 text-xs text-muted-foreground"
        >
          <Pencil className="size-4" aria-hidden />
          {label}
        </button>
      );
    }
    return (
      <button
        type="button"
        data-testid="files-edit-button"
        onClick={() => {
          editDirtyRef.current = false;
          setEditingPath(selected);
        }}
        className="flex h-11 shrink-0 items-center gap-1.5 rounded-lg border border-input px-3 text-xs transition-colors hover:bg-muted/50"
      >
        <Pencil className="size-4" aria-hidden />
        {label}
      </button>
    );
  };

  const previewPane = (
    <div data-testid="files-preview-pane" className="flex min-h-0 flex-col overflow-y-auto">
      {inOutside ? (
        outsideSelected !== null ? (
          <FilePreview
            key={outsideSelected}
            path={outsideSelected}
            absolutePath={outsideSelected}
            renderActions={() => <OutsideDownloadAction path={outsideSelected ?? ""} />}
            enableImageInline
          />
        ) : (
          <div className="flex flex-1 items-center justify-center p-4 text-sm text-muted-foreground">
            {t("files.preview.empty")}
          </div>
        )
      ) : selected && project ? (
        editingPath === selected ? (
          <FileEditor key={selected} project={project} path={selected} dirtyRef={editDirtyRef} onBack={leaveEdit} onSave={saveEditingFile} />
        ) : (
          <FilePreview key={selected} project={project} path={selected} renderActions={editAction} enableImageInline />
        )
      ) : (
        <div className="flex flex-1 items-center justify-center p-4 text-sm text-muted-foreground">
          {t("files.preview.empty")}
        </div>
      )}
    </div>
  );

  // 当前路径面包屑：根（项目名）+ 逐段可点回跳（窄档经窄栈 breadcrumb 槽位渲染，
  // 仅 list/preview 两层可见；编辑层不带面包屑）；项目外模式换绝对路径面包屑
  const breadcrumbNav = inOutside ? (
    <OutsideBreadcrumb dir={outside.outside?.dir ?? "/"} onNavigate={outside.navigate} testId="files-outside" />
  ) : (
    <nav aria-label={t("files.list.heading")} data-testid="files-breadcrumb" className="flex h-9 shrink-0 items-center gap-0.5 overflow-x-auto border-b px-3 text-xs text-muted-foreground">
      <button
        type="button"
        data-testid="files-breadcrumb-root"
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

  // 项目外模式：列表换只读绝对路径列表、工具栏换返回项目；树照旧渲染当前项目
  const activeListPane = inOutside ? (
    <OutsideList
      dir={outside.outside?.dir ?? "/"}
      entries={outside.entries}
      listError={outside.listError}
      loading={outside.loading}
      onOpenEntry={outside.openEntry}
      testId="files-outside"
    />
  ) : (
    listPane
  );
  const activeToolbar = inOutside ? <OutsideToolbar onExit={outside.exit} onRefresh={outside.refresh} testId="files-outside" /> : toolbar;
  const stackSelectionKey = inOutside
    ? outsideSelected === null
      ? null
      : `${outsideSelected}#${fileRevealSeq}`
    : selected === null
      ? null
      : `${selected}#${openSeq}`;

  return (
    <div data-testid="files-page" className="fixed inset-0 z-50 flex flex-col bg-background" {...drop.dragHandlers}>
      <header className="flex h-14 shrink-0 items-center gap-2 border-b px-3">
        <Button
          variant="ghost"
          size="icon"
          className="size-11"
          aria-label={t("files.page.closeAria")}
          data-testid="files-page-close"
          onClick={() => {
            if (editingPath && !guardDirty()) return;
            setFilesPageOpen(false);
          }}
        >
          <X className="size-5" />
        </Button>
        <h1 className="text-base font-medium">{t("files.page.title")}</h1>
        <div className="ml-2 flex items-center gap-1.5">
          <span className="text-xs text-muted-foreground">{t("files.project.label")}</span>
          {projectSelect}
        </div>
      </header>
      {projectsError && projects.length === 0 ? (
        <div data-testid="files-projects-error" className="flex flex-1 items-center justify-center p-4 text-sm text-destructive">
          {t("files.error.projectsLoadFailed")}
        </div>
      ) : isMobile ? (
        // 窄档单列推入式（files-ux-revamp 任务 5）：list -> preview -> edit 三层由窄栈
        // 派生渲染，不再有三段切换钮；树不在窄档渲染。key={project} 保证切项目重挂载
        // （X1：dismissed 局部态不跨项目残留）；openSeq 每次打开自增驱动“重按同一文件
        // 再次推入”
        <NarrowStack
          key={project}
          testId="files-narrow-stack"
          breadcrumb={breadcrumbNav}
          toolbar={activeToolbar}
          list={activeListPane}
          preview={previewPane}
          editing={editingPath !== null && selected !== null}
          selectionKey={stackSelectionKey}
          onBackGuard={guardDirty}
        />
      ) : (
        <>
          {breadcrumbNav}
          <div
            className="relative grid min-h-0 flex-1"
            style={{ gridTemplateColumns: `${leftWidth}px 1fr ${rightWidth}px` }}
          >
            <div className="min-h-0 border-r p-2">{treePane}</div>
            <div className="min-h-0 overflow-y-auto p-3">{activeToolbar}{activeListPane}</div>
            <div className="min-h-0 border-l p-3">{previewPane}</div>
          {/* 两根拖宽手柄：骑跨栏缘边框（w-1.5 命中区，绝对定位），仅桌面渲染 */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t("files.resize.leftAriaLabel")}
            aria-valuenow={leftWidth}
            aria-valuemin={FILES_LEFT_MIN}
            aria-valuemax={FILES_LEFT_MAX}
            tabIndex={0}
            data-testid="files-resize-handle-left"
            onPointerDown={onLeftPointerDown}
            onPointerMove={onLeftPointerMove}
            onPointerUp={onLeftPointerUp}
            onPointerCancel={onLeftPointerCancel}
            onKeyDown={onLeftKeyDown}
            onDoubleClick={onLeftDoubleClick}
            style={{ left: leftWidth - 3 }}
            className="absolute inset-y-0 z-10 w-1.5 cursor-col-resize touch-none transition-colors hover:bg-primary/30 focus-visible:bg-primary/40 focus-visible:outline-none"
          />
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label={t("files.resize.rightAriaLabel")}
            aria-valuenow={rightWidth}
            aria-valuemin={FILES_RIGHT_MIN}
            aria-valuemax={FILES_RIGHT_MAX}
            tabIndex={0}
            data-testid="files-resize-handle-right"
            onPointerDown={onRightPointerDown}
            onPointerMove={onRightPointerMove}
            onPointerUp={onRightPointerUp}
            onPointerCancel={onRightPointerCancel}
            onKeyDown={onRightKeyDown}
            onDoubleClick={onRightDoubleClick}
            style={{ right: rightWidth - 3 }}
            className="absolute inset-y-0 z-10 w-1.5 cursor-col-resize touch-none transition-colors hover:bg-primary/30 focus-visible:bg-primary/40 focus-visible:outline-none"
          />
          </div>
        </>
      )}
      {/* 隐藏文件选择器（多选；目标目录由 openUploadPicker 预置） */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        data-testid="files-upload-input"
        className="hidden"
        onChange={(e) => void onFilesPicked(e.target.files)}
      />
      {/* 拖放覆盖层（任务 10）：仅提示用，pointer-events-none 让 drop 穿透到目录行 */}
      {drop.showOverlay ? (
        <div
          data-testid="files-dropzone"
          aria-hidden
          className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-background/70"
        >
          <div className="rounded-lg border border-dashed border-ring bg-background/90 px-6 py-4 text-sm text-foreground shadow-lg">
            {t("files.drop.overlayHint", { dir: dir || "/" })}
          </div>
        </div>
      ) : null}
      {menuNode}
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
