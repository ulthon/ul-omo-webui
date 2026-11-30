// 添加项目弹框（2026-11-29 改版，OpenChamber 式联动；替换旧"输入框 + 浏览按钮"两层弹框）：
// 输入框与单层目录列表联动——根路径输入以最后一段分隔符切分（之前 = 浏览目录、之后 = 过滤词），
// 非根路径输入 = 当前目录内过滤；列表首行"上一级"（手机上一点就走，不靠删输入框文字）。
// 单击一行 = 选中（底部按钮指向它，按钮上方一行写明目标目录），再点已选中的行 = 进入；
// ↑↓ 高亮、空格选中高亮行、回车进入高亮行（无行可进且目标是新建时 = 创建并添加）、
// Ctrl/Cmd+回车 = 添加、Ctrl/Cmd+↑ = 上一级。符号链接目录入列表（链条图标；链接到已添加
// 项目的显示"→ 项目名 已添加"）。底部按钮按目标状态命名（deriveTarget）：添加 /
// 创建并添加（路径不存在，服务端 mkdir -p）/ 开启会话（目标已是已添加项目）/ 权限不足禁用。
// 添加后：关弹框、刷新项目集合、侧栏定位分组、切到该项目并打开最近会话（没有就新建，
// openProjectWithLatestSession）。弹框体条件挂载（每次打开全新初始态，起始目录 =
// 最近活跃项目的上级目录）。数据源 GET /api/fs/browse（404 = 目录不存在）。
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronRight, Eye, EyeOff, Folder, FolderUp, Link2 } from "lucide-react";
import { api, ApiError, type FsBrowseEntry } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useUiStore } from "@/stores/ui";
import { useSessionsStore } from "@/stores/sessions";
import { useT } from "@/i18n/i18n";
import { apiErrorMessage } from "@/i18n/errors";
import {
  deriveTarget,
  filterEntries,
  initialBrowseDir,
  isRootedQuery,
  leafOf,
  parentDir,
  resolveBrowseQuery,
} from "./add-project-logic";
import { openProjectWithLatestSession } from "@/components/session-list/create-session";
import { locateProjectInSidebar, sessionActivityKey } from "@/components/session-list/global-list-data";

type ListingError = "eacces" | "not_found" | "other";
interface Listing {
  /** 本份结果对应的请求键（目录 + 重试令牌）；与当前键不同 = 过期/加载中，不在 effect 里同步置 loading */
  key: string;
  error: ListingError | null;
  /** error === "other" 时的服务端/网络错误文案 */
  message: string | null;
  entries: FsBrowseEntry[];
}

const NO_ENTRIES: FsBrowseEntry[] = [];

export function AddProjectDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* 条件挂载：每次打开全新初始态（起始目录按当时项目集合推导），重开不带残留选中 */}
      {open && (
        <DialogContent
          data-testid="add-project-dialog"
          className="top-0 left-0 flex h-dvh w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none p-0 sm:top-1/2 sm:left-1/2 sm:h-[min(34rem,80vh)] sm:max-h-[min(34rem,80vh)] sm:w-[calc(100%-2rem)] sm:max-w-2xl sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl"
        >
          <AddProjectBody onOpenChange={onOpenChange} />
        </DialogContent>
      )}
    </Dialog>
  );
}

function AddProjectBody({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
  const t = useT();
  const projects = useUiStore((s) => s.projects);
  const byProject = useSessionsStore((s) => s.byProject);
  const registered = useMemo(() => new Set(projects.map((p) => p.projectPath)), [projects]);
  const [startDir] = useState(() =>
    initialBrowseDir(
      projects
        .filter((p) => !p.hidden)
        .map((p) => {
          const latest = (byProject[p.projectPath] ?? []).reduce<string | null>((best, s) => {
            const key = sessionActivityKey(s);
            return best === null || key.localeCompare(best) > 0 ? key : best;
          }, null);
          return { project: p.projectPath, lastActive: latest };
        }),
    ),
  );
  const [query, setQuery] = useState(startDir);
  const [folder, setFolder] = useState(startDir);
  const [showHidden, setShowHidden] = useState(false);
  /** 选中行（entry.path）；底部按钮优先指向它 */
  const [selected, setSelected] = useState<string | null>(null);
  const [highlight, setHighlight] = useState(0);
  const [listing, setListing] = useState<Listing>({ key: "", error: null, message: null, entries: NO_ENTRIES });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 重试令牌：同目录重新拉取（路径不变时 effect 不会重跑） */
  const [reloadSeq, setReloadSeq] = useState(0);
  const seqRef = useRef(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  const { dir, leaf } = useMemo(() => resolveBrowseQuery(query, folder), [query, folder]);
  const parent = parentDir(dir);
  const requestKey = `${dir}#${reloadSeq}`;
  const loading = listing.key !== requestKey;

  // 目录列表：seq 守卫丢弃过期响应；404 = 目录不存在（not_found，前端据此提供新建）；
  // EACCES 走 200 + error 字段；其余（403 越界/网络/5xx）记文案供行内展示
  useEffect(() => {
    const seq = ++seqRef.current;
    api
      .fsBrowse(dir)
      .then((res) => {
        if (seq !== seqRef.current) return;
        setListing({
          key: requestKey,
          error: res.error === "eacces" ? "eacces" : null,
          message: null,
          entries: res.entries,
        });
      })
      .catch((err: unknown) => {
        if (seq !== seqRef.current) return;
        if (err instanceof ApiError && err.status === 404) {
          setListing({ key: requestKey, error: "not_found", message: null, entries: NO_ENTRIES });
          return;
        }
        setListing({
          key: requestKey,
          error: "other",
          message: apiErrorMessage(err, "fileTree.tree.loadFailed"),
          entries: NO_ENTRIES,
        });
      });
  }, [dir, requestKey]);

  const rows = useMemo(() => (loading ? NO_ENTRIES : filterEntries(listing.entries, leaf, showHidden)), [loading, listing.entries, leaf, showHidden]);
  /** 高亮下标钳到当前行数（行数随过滤词变化，不另存状态） */
  const hi = rows.length === 0 ? 0 : Math.min(highlight, rows.length - 1);
  const selectedEntry = selected === null ? null : listing.entries.find((e) => e.path === selected) ?? null;
  const target = selected ?? (leaf === "" ? dir : dir + leaf);
  const targetState = deriveTarget({
    target,
    leaf: selected === null ? leaf : "",
    targetRealPath: selectedEntry?.realPath ?? null,
    registered,
    dirExists: listing.error === null || listing.error === "eacces",
    dirEntries: listing.entries,
    // 目录不存在（404）不算拒绝：目标可新建（服务端从最近存在祖先 mkdir -p）
    denied: listing.error === "eacces" || listing.error === "other",
    loading,
  });

  const navigate = useCallback((next: string) => {
    setSelected(null);
    setHighlight(0);
    setQuery(next);
    setFolder(next);
  }, []);

  const selectRow = useCallback((entry: FsBrowseEntry, index: number) => {
    setSelected(entry.path);
    setHighlight(index);
  }, []);

  const enterRow = useCallback(
    (entry: FsBrowseEntry) => navigate(`${entry.path}/`),
    [navigate],
  );

  const goParent = useCallback(() => {
    if (parent !== null) navigate(parent);
  }, [parent, navigate]);

  const submit = useCallback(async () => {
    if (busy || targetState.kind === "none") return;
    setBusy(true);
    setError(null);
    try {
      // 注册幂等（已添加项目再次 POST 只刷新 last_opened_at）；create = 目标不存在时 mkdir -p
      const res = await api.addProject(targetState.path, targetState.kind === "create");
      const project = res.project?.projectPath ?? targetState.path;
      const { projects: fresh } = await api.listProjects();
      useUiStore.getState().setProjects(fresh);
      onOpenChange(false);
      locateProjectInSidebar(project);
      await openProjectWithLatestSession(project);
    } catch (err) {
      setError(apiErrorMessage(err, "login.addProjectDialog.addFailed"));
    } finally {
      setBusy(false);
    }
  }, [busy, targetState, onOpenChange]);

  const onInputChange = (value: string) => {
    setQuery(value);
    setSelected(null);
    setHighlight(0);
    // 根路径输入自带目录部分：同步 folder，随后的非根路径输入在该目录内过滤
    if (isRootedQuery(value) && value.includes("/")) setFolder(resolveBrowseQuery(value, folder).dir);
  };

  const onInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === "Escape") return; // 交给 radix 关弹框
    if (e.key === "ArrowUp" && mod) {
      e.preventDefault();
      goParent();
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (rows.length === 0) return;
      const next = e.key === "ArrowDown" ? Math.min(rows.length - 1, hi + 1) : Math.max(0, hi - 1);
      setHighlight(next);
      listRef.current?.querySelector(`[data-index="${next}"]`)?.scrollIntoView({ block: "nearest" });
      return;
    }
    if (e.key === " ") {
      const row = rows[hi];
      if (leaf === "" && row) {
        e.preventDefault();
        selectRow(row, hi);
      }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (mod) {
        void submit();
        return;
      }
      const row = rows[hi];
      if (row) {
        enterRow(row);
        return;
      }
      // 无行可进：输入的是不存在的路径时回车 = 创建并添加；其余情况不动（防误加当前目录）
      if (targetState.kind === "create") void submit();
    }
  };

  const targetText = (() => {
    switch (targetState.kind) {
      case "open":
        return t("login.addProjectDialog.targetAdded", { path: target });
      case "create":
        return t("login.addProjectDialog.targetCreate", { path: target });
      case "none":
        return target;
      default:
        return t("login.addProjectDialog.targetAdd", { path: target });
    }
  })();
  const submitLabel = (() => {
    if (busy) return t("login.addProjectDialog.adding");
    switch (targetState.kind) {
      case "create":
        return t("login.addProjectDialog.createAndAdd");
      case "open":
        return t("login.addProjectDialog.openSession");
      default:
        return t("login.addProjectDialog.add");
    }
  })();

  const emptyText = (() => {
    if (listing.error === "not_found") {
      return targetState.kind === "create"
        ? t("login.addProjectDialog.willCreate", { name: leafOf(target) })
        : t("login.addProjectDialog.loadFailed");
    }
    if (targetState.kind === "create" && leaf !== "") {
      return t("login.addProjectDialog.willCreate", { name: leaf });
    }
    return leaf !== "" ? t("login.addProjectDialog.noMatch") : t("login.addProjectDialog.empty");
  })();

  return (
    <>
      <DialogHeader className="shrink-0 gap-1 px-4 pt-4">
        <DialogTitle>{t("login.addProjectDialog.title")}</DialogTitle>
        <DialogDescription className="sr-only">{t("login.addProjectDialog.description")}</DialogDescription>
      </DialogHeader>
      <div className="flex shrink-0 items-center gap-1 px-3 pt-1">
        <Input
          value={query}
          onChange={(e) => onInputChange(e.target.value)}
          onKeyDown={onInputKeyDown}
          placeholder={t("login.addProjectDialog.pathPlaceholder")}
          className="h-9 font-mono text-sm"
          data-testid="add-project-path"
          aria-label={t("login.addProjectDialog.pathAria")}
          autoComplete="off"
          spellCheck={false}
          autoFocus
        />
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-9 shrink-0 text-muted-foreground"
          aria-pressed={showHidden}
          aria-label={showHidden ? t("login.addProjectDialog.hideHidden") : t("login.addProjectDialog.showHidden")}
          title={showHidden ? t("login.addProjectDialog.hideHidden") : t("login.addProjectDialog.showHidden")}
          data-testid="add-project-show-hidden"
          onClick={() => setShowHidden((v) => !v)}
        >
          {showHidden ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
        </Button>
      </div>
      {error && (
        <p data-testid="add-project-error" className="shrink-0 px-4 pt-1 text-xs text-destructive">
          {error}
        </p>
      )}
      <div
        ref={listRef}
        role="listbox"
        aria-label={t("login.addProjectDialog.listAria")}
        data-testid="add-project-list"
        className="min-h-0 flex-1 overflow-auto px-2 py-1"
      >
        {parent !== null && (
          <div
            role="option"
            aria-selected={false}
            data-testid="add-project-up"
            data-track="add-project.up"
            onClick={goParent}
            className="flex h-9 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <FolderUp className="size-4 shrink-0" aria-hidden />
            <span className="flex-1">{t("login.addProjectDialog.upRow")}</span>
            <span className="max-w-[45%] truncate font-mono text-xs opacity-80">{parent}</span>
            <ChevronRight className="size-3.5 shrink-0" aria-hidden />
          </div>
        )}
        {loading ? (
          <Centered>{t("login.addProjectDialog.loading")}</Centered>
        ) : listing.error === "eacces" || listing.error === "other" ? (
          <Centered>
            <span className={listing.error === "other" ? "text-destructive" : undefined}>
              {listing.error === "eacces" ? t("login.addProjectDialog.notReadable") : listing.message}
            </span>
            <Button type="button" variant="outline" size="sm" data-testid="add-project-retry" onClick={() => setReloadSeq((n) => n + 1)}>
              {t("login.addProjectDialog.retry")}
            </Button>
          </Centered>
        ) : rows.length === 0 ? (
          <Centered data-testid="add-project-empty">{emptyText}</Centered>
        ) : (
          rows.map((entry, index) => (
            <Row
              key={entry.path}
              entry={entry}
              index={index}
              active={index === hi}
              selected={selected === entry.path}
              registered={registered.has(entry.realPath)}
              linkLabel={entry.symlink ? t("login.addProjectDialog.linkTo", { path: entry.realPath }) : undefined}
              addedLabel={t("login.addProjectDialog.addedBadge")}
              onHover={() => setHighlight(index)}
              onClick={() => {
                if (selected === entry.path) enterRow(entry);
                else selectRow(entry, index);
              }}
            />
          ))
        )}
      </div>
      <div className="flex shrink-0 flex-col gap-1.5 border-t px-4 pb-3 pt-2">
        <p data-testid="add-project-target" className="truncate font-mono text-xs text-muted-foreground">
          {targetText}
        </p>
        <div className="flex items-center justify-end gap-2">
          <span className="hidden flex-1 items-center gap-3 text-xs text-muted-foreground sm:flex">
            <span>{t("login.addProjectDialog.hintNav")}</span>
            <span>{t("login.addProjectDialog.hintSelect")}</span>
            <span>{t("login.addProjectDialog.hintEnter")}</span>
          </span>
          <Button type="button" variant="ghost" data-testid="add-project-cancel" data-track="add-project.cancel" onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </Button>
          <Button
            type="button"
            data-testid="add-project-submit"
          data-track="add-project.submit"
          data-track-detail={targetState.kind}
            disabled={busy || targetState.kind === "none"}
            onClick={() => void submit()}
          >
            {submitLabel}
          </Button>
        </div>
      </div>
    </>
  );
}

function Row({
  entry,
  index,
  active,
  selected,
  registered,
  linkLabel,
  addedLabel,
  onHover,
  onClick,
}: {
  entry: FsBrowseEntry;
  index: number;
  active: boolean;
  selected: boolean;
  registered: boolean;
  /** 悬停提示："链接到 <真实路径>"（仅符号链接） */
  linkLabel: string | undefined;
  addedLabel: string;
  onHover: () => void;
  onClick: () => void;
}) {
  return (
    <div
      role="option"
      aria-selected={selected}
      data-index={index}
      data-active={active || undefined}
      data-selected={selected || undefined}
      data-testid={`add-project-row-${entry.name}`}
      title={linkLabel}
      onMouseEnter={onHover}
      onClick={onClick}
      className={`flex h-9 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-sm transition-colors ${
        selected ? "bg-muted text-foreground ring-1 ring-ring" : active ? "bg-muted text-foreground" : "hover:bg-muted/60"
      }`}
    >
      {entry.symlink ? (
        <Link2 className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      ) : (
        <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      )}
      <span className="min-w-0 flex-1 truncate">{entry.name}</span>
      {entry.symlink && registered && (
        <span className="flex min-w-0 max-w-[45%] items-center gap-1 text-xs text-muted-foreground" title={linkLabel}>
          <span aria-hidden>→</span>
          <span className="truncate">{leafOf(entry.realPath)}</span>
        </span>
      )}
      {registered && <span className="shrink-0 text-xs text-muted-foreground">{addedLabel}</span>}
      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
    </div>
  );
}

function Centered({ children, "data-testid": testId }: { children: ReactNode; "data-testid"?: string }) {
  return (
    <div data-testid={testId} className="flex flex-col items-center gap-3 px-4 py-10 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}
