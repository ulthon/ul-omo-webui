// 项目外模式（2026-12-01 聊天路径预览）：侧面板 / 全屏文件页的"按绝对路径打开"能力——树仍是
// 当前项目，中列表与预览切到 /api/fs/abs/* 数据源，只读（下载/复制，无编辑/重命名/删除/上传）。
// 本文件把两处面板共用的状态与渲染收敛：useOutsideFiles（状态 + 聊天定位消费 + 列表加载）与
// OutsideToolbar / OutsideBreadcrumb / OutsideList / outsideDownloadAction。
import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, ChevronRight, Download, RefreshCw } from "lucide-react";
import { api, type FsAbsListEntry } from "@/lib/api";
import { splitTarget, type FileRevealRequest } from "@/lib/file-target";
import { useT } from "@/i18n/i18n";
import { useUiStore } from "@/stores/ui";
import { baseName, formatBytes } from "@/components/file-tree/file-tree-logic";
import { Button } from "@/components/ui/button";

export interface OutsideState {
  /** 当前列出的绝对目录 */
  dir: string;
  /** 选中的绝对文件路径（null = 只列目录） */
  selected: string | null;
}

const TYPE_KEY = {
  directory: "files.type.directory",
  file: "files.type.file",
  symlink: "files.type.symlink",
  other: "files.type.other",
} as const;

const ICON_BTN =
  "flex size-7 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground";

export function joinAbs(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

function sortEntries(entries: FsAbsListEntry[]): FsAbsListEntry[] {
  return [...entries].sort((a, b) => {
    const dirDelta = Number(b.type === "directory") - Number(a.type === "directory");
    return dirDelta !== 0 ? dirDelta : a.name.localeCompare(b.name);
  });
}

export function useOutsideFiles() {
  const t = useT();
  const showToast = useUiStore((s) => s.showToast);
  const [outside, setOutside] = useState<OutsideState | null>(null);
  const [list, setList] = useState<{ key: string; entries: FsAbsListEntry[] | null; error: boolean }>({
    key: "",
    entries: null,
    error: false,
  });
  const [reloadSeq, setReloadSeq] = useState(0);

  const load = useCallback((dir: string) => {
    api
      .fsAbsList(dir)
      .then((res) => setList({ key: dir, entries: res.entries, error: false }))
      .catch(() => setList({ key: dir, entries: null, error: true }));
  }, []);
  const dir = outside?.dir;
  useEffect(() => {
    if (dir !== undefined) load(dir);
  }, [dir, reloadSeq, load]);

  const navigate = useCallback((next: string) => setOutside({ dir: next || "/", selected: null }), []);
  const exit = useCallback(() => {
    setOutside(null);
    setList({ key: "", entries: null, error: false });
  }, []);
  const refresh = useCallback(() => setReloadSeq((n) => n + 1), []);

  /** 聊天定位请求 → 项目外模式：stat 判文件/目录（文件 → 列父目录并选中）；不存在 → toast。
   *  返回 true = 已按绝对路径接管（调用方不再按项目内处理）。 */
  const reveal = useCallback(
    (req: FileRevealRequest): boolean => {
      if (req.target.kind !== "absolute") return false;
      const path = req.target.path;
      api
        .fsAbsStat(path)
        .then((st) => {
          if (st.kind === "directory") {
            setOutside({ dir: st.path, selected: null });
            return;
          }
          if (st.kind === "file") {
            const { parent } = splitTarget({ kind: "absolute", path: st.path });
            setOutside({ dir: parent || "/", selected: st.path });
            return;
          }
          showToast(t("filePath.preview.notFound", { path }), "error");
        })
        .catch(() => showToast(t("filePath.preview.notFound", { path }), "error"));
      return true;
    },
    [showToast, t],
  );

  const openEntry = useCallback((entry: FsAbsListEntry) => {
    setOutside((cur) => {
      if (cur === null) return cur;
      const full = joinAbs(cur.dir, entry.name);
      if (entry.type === "directory") return { dir: full, selected: null };
      return { ...cur, selected: full };
    });
  }, []);

  const current = outside !== null && list.key === outside.dir;
  const entries = current && !list.error && list.entries ? sortEntries(list.entries) : null;
  return {
    outside,
    entries,
    listError: current && list.error,
    loading: outside !== null && !current,
    reveal,
    navigate,
    exit,
    refresh,
    openEntry,
  };
}

/** 项目外模式工具栏：返回项目 + 刷新 + 只读提示（新建/上传/快速打开一律不出现） */
export function OutsideToolbar({ onExit, onRefresh, testId }: { onExit: () => void; onRefresh: () => void; testId: string }) {
  const t = useT();
  return (
    <div data-testid={`${testId}-toolbar`} className="flex shrink-0 items-center gap-1 border-b px-2 py-1.5">
      <Button variant="outline" size="sm" data-testid={`${testId}-back`} data-track="files.outside.back" onClick={onExit}>
        <ArrowLeft className="size-4" aria-hidden />
        {t("filePath.panel.backToProject")}
      </Button>
      <Button variant="ghost" size="sm" data-testid={`${testId}-refresh`} aria-label={t("files.toolbar.refresh")} onClick={onRefresh}>
        <RefreshCw className="size-4" aria-hidden />
      </Button>
      <span className="ml-auto truncate text-[11px] text-muted-foreground" title={t("filePath.panel.readOnlyHint")}>
        {t("filePath.panel.readOnlyHint")}
      </span>
    </div>
  );
}

/** 绝对路径面包屑：「项目外」徽标（testId-badge）+ / + 逐段可点回跳 */
export function OutsideBreadcrumb({
  dir,
  onNavigate,
  testId,
}: {
  dir: string;
  onNavigate: (dir: string) => void;
  testId: string;
}) {
  const t = useT();
  const segs = dir.split("/").filter(Boolean);
  return (
    <nav
      aria-label={t("files.list.heading")}
      data-testid={`${testId}-breadcrumb`}
      className="flex h-8 shrink-0 items-center gap-0.5 overflow-x-auto border-b px-2 text-xs text-muted-foreground"
    >
      <span
        data-testid={`${testId}-badge`}
        className="shrink-0 rounded border border-amber-500/50 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-400"
      >
        {t("filePath.panel.outsideProject")}
      </span>
      <button
        type="button"
        data-testid={`${testId}-breadcrumb-root`}
        data-track="files.outside.navigate"
        onClick={() => onNavigate("/")}
        className="rounded px-1 transition-colors hover:text-foreground"
        title="/"
      >
        /
      </button>
      {segs.map((seg, i) => (
        <span key={`${i}-${seg}`} className="flex items-center">
          <ChevronRight className="size-3" aria-hidden />
          <button
            type="button"
            data-track="files.outside.navigate"
            onClick={() => onNavigate("/" + segs.slice(0, i + 1).join("/"))}
            className="rounded px-1 transition-colors hover:text-foreground"
          >
            {seg}
          </button>
        </span>
      ))}
    </nav>
  );
}

/** 项目外目录列表（只读）：目录进入、文件选中；文件行只有下载，无重命名/移动/删除/上传 */
export function OutsideList({
  dir,
  entries,
  listError,
  loading,
  onOpenEntry,
  testId,
}: {
  dir: string;
  entries: FsAbsListEntry[] | null;
  listError: boolean;
  loading: boolean;
  onOpenEntry: (entry: FsAbsListEntry) => void;
  testId: string;
}) {
  const t = useT();
  if (listError) {
    return (
      <div data-testid={`${testId}-list-error`} className="py-3 text-center text-xs text-destructive">
        {t("filePath.panel.listLoadFailed")}
      </div>
    );
  }
  if (entries === null) {
    return loading ? (
      <div data-testid={`${testId}-list-loading`} className="py-3 text-center text-xs text-muted-foreground">
        {t("common.loading")}
      </div>
    ) : null;
  }
  if (entries.length === 0) {
    return (
      <div data-testid={`${testId}-list-empty`} className="py-3 text-center text-xs text-muted-foreground">
        {t("files.list.empty")}
      </div>
    );
  }
  return (
    <>
      {entries.map((entry) => {
        const full = joinAbs(dir, entry.name);
        const isDir = entry.type === "directory";
        return (
          <div key={entry.name} data-testid={`${testId}-row-${entry.name}`} className="flex items-center gap-1 border-b border-border/40 py-0.5">
            <button
              type="button"
              data-testid={`${testId}-row-name-${entry.name}`}
              data-track="files.outside.entry"
              data-track-detail={isDir ? "dir" : "file"}
              onClick={() => onOpenEntry(entry)}
              className="min-w-0 flex-1 truncate rounded text-left text-sm transition-colors hover:text-primary"
              title={full}
            >
              {isDir ? <span className="mr-1" aria-hidden>▸</span> : null}
              {entry.name}
            </button>
            <span className="shrink-0 text-xs text-muted-foreground">
              {entry.size == null ? t(TYPE_KEY[entry.type]) : formatBytes(entry.size)}
            </span>
            {isDir ? null : (
              <button
                type="button"
                data-testid={`${testId}-download-${entry.name}`}
                data-track="files.outside.download"
                aria-label={t("files.menu.download")}
                title={t("files.menu.download")}
                onClick={() => downloadAbs(full)}
                className={ICON_BTN}
              >
                <Download className="size-3.5" aria-hidden />
              </button>
            )}
          </div>
        );
      })}
    </>
  );
}

export function downloadAbs(path: string): void {
  const a = document.createElement("a");
  a.href = api.fsAbsRawUrl(path);
  a.download = baseName(path);
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** 项目外预览头部的下载动作（面板传 renderActions={() => <OutsideDownloadAction path={p} />}） */
export function OutsideDownloadAction({ path }: { path: string }) {
  const t = useT();
  return (
    <button
      type="button"
      data-testid="files-outside-download"
      data-track="files.outside.download"
      onClick={() => downloadAbs(path)}
      className="flex h-9 shrink-0 items-center gap-1.5 rounded-lg border border-input px-3 text-xs transition-colors hover:bg-muted/50"
    >
      <Download className="size-4" aria-hidden />
      {t("filePath.preview.download")}
    </button>
  );
}
