// 设置独立全屏页（r9 2026-10-26 批次任务 9）：顶栏设置弹层退役，全部现有设置项迁入
// 本页。settings-page-nav 批次（2026-11-04）：页体改五组导航单组渲染——
// SETTINGS_GROUPS 注册表表达归组，一次只渲染当前组（ui store settingsGroup，
// 关开不重置）；导航单套 DOM：lg 以下页头下 sticky 横滑 chips，lg 以上左侧竖排。
// 页面由 shell 依据 ui store settingsPageOpen 条件渲染（fixed 全屏覆盖层，shell 本体
// 保持挂载：SSE 连接与引导状态不因进设置页中断），返回按钮回原视图。
// 各分区实现自 topbar.tsx 原样迁移（含确认对话框与既有 data-testid），行为不变。
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { ArrowLeft } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { PASTE_IMAGE_MODE_KV, SITE_NAME_KV, THINKING_EXPANDED_KV, TAG_DISPLAY_MODE_KV, useUiStore, type PasteImageMode, FILE_ATTACHMENT_MAX_MB_KV, IMAGE_INLINE_MAX_MB_KV, TEXT_PASTE_MAX_MB_KV, UPLOAD_LIMIT_MB_MAX, UPLOAD_LIMIT_MB_MIN } from "@/stores/ui";
import { LANGUAGE_KV, useLocaleStore, useT, type Locale, type MessageKey } from "@/i18n/i18n";
import type { SettingsGroupId } from "@/stores/ui";
import { apiErrorMessage } from "@/i18n/errors";
import { useSessionsStore, useActiveProject, projectOfSession } from "@/stores/sessions";
import { PROJECT_SORT_KV, SESSION_SORT_KV, type ProjectSortMode, type SessionSortMode } from "@/components/session-list/global-list-data";
import { ModelsDiscoverSection } from "@/components/models/models-discover-section";
import { RebindSection } from "@/components/settings/rebind-section";
import { ToolsSection } from "@/components/settings/tools-section";
import { SendModeSection } from "@/components/settings/send-mode-section";
import { TrafficSection } from "@/components/stats/traffic-section";
import { ExtensionsSection } from "@/components/extensions/extensions-section";
import { AuthSection } from "@/components/settings/auth-section";
import { ScheduleSection } from "@/components/schedule/schedule-section";
import { TipsSection } from "@/components/layout/tips-section";
import { DiagnosticsSection } from "@/components/settings/diagnostics-section";
import { NotificationsSection } from "@/components/settings/notifications-section";
import { EngineSection } from "@/components/settings/engine-section";
import { UpdateSection } from "@/components/settings/update-section";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

function basename(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : path;
}

/** 项目权限预设合法档位（镜像引擎包 @code-yeongyu/senpi 的 PERMISSION_PRESET_NAMES，
 * 2026.10.10 版 bundle 实证；各档描述按引擎 PERMISSION_PRESET_RULES 如实转述）。
 * 空值 = 无预设 = 引擎默认行为（full-access 全部自动放行）。 */
const PERMISSION_PRESET_OPTIONS: ReadonlyArray<{ value: string; labelKey: MessageKey }> = [
  { value: "full-access", labelKey: "login.topbar.presetFullAccess" },
  { value: "workspace", labelKey: "login.topbar.presetWorkspace" },
  { value: "accept-edits", labelKey: "login.topbar.presetAcceptEdits" },
  { value: "auto", labelKey: "login.topbar.presetAuto" },
  { value: "read-only", labelKey: "login.topbar.presetReadOnly" },
  { value: "ask", labelKey: "login.topbar.presetAsk" },
];

/** 设置页项目区：权限预设下拉（选中即 PATCH 落服务端 kv）+ 重启引擎按钮。
 * 目标项目由页内显式选择器（SettingsPage，todo 9）经 props 下发，区块为给定项目
 * 的纯函数，不再读全局当前项目。
 * 预设是引擎 spawn 参数级配置，变更后需重启项目引擎生效（按钮即生效口）。
 * 重启期间浏览器与服务端的 SSE 不受影响（事件流由服务端发出，引擎重建会推
 * engine_reclaimed 等事件，断线自动重连/心跳为既有通道，无需额外兜底）。 */
export function ProjectPermissionSection({ projectPath }: { projectPath?: string | null }) {
  const project = projectPath ?? null;
  const preset = useUiStore((s) => (project === null ? null : s.projects.find((p) => p.projectPath === project)?.permissionPreset ?? null));
  const [saving, setSaving] = useState(false);
  const [restartOpen, setRestartOpen] = useState(false);
  const [restarting, setRestarting] = useState(false);

  const t = useT();
  /** 错误 toast 统一出口（任务11）：401 静默（登录态由全局跳转接管）；其余经 apiErrorMessage——
   * 命中错误码映射出词典文案，未命中透传服务端原文，纯 Error/非 Error 走兜底键。 */
  const showError = (err: unknown, fallbackKey: MessageKey) => {
    if (err instanceof ApiError && err.status === 401) return;
    useUiStore.getState().pushGlobalError(apiErrorMessage(err, fallbackKey));
  };

  const changePreset = async (value: string) => {
    if (!project || saving) return;
    const next = value === "" ? null : value;
    if (next === preset) return;
    setSaving(true);
    try {
      await api.patchProjectMeta({ path: project, permissionPreset: next });
      const ui = useUiStore.getState();
      ui.setProjects(ui.projects.map((p) => (p.projectPath === project ? { ...p, permissionPreset: next } : p)));
      ui.showToast(t("login.topbar.presetSaved"), "info");
    } catch (err) {
      showError(err, "login.topbar.presetSaveFailed");
    } finally {
      setSaving(false);
    }
  };

  const restart = async () => {
    if (!project || restarting) return;
    setRestarting(true);
    try {
      await api.restartProject(project);
      setRestartOpen(false);
      useUiStore.getState().showToast(t("login.topbar.engineRestarted"), "info");
    } catch (err) {
      showError(err, "login.topbar.restartFailed");
    } finally {
      setRestarting(false);
    }
  };

  return (
    <div className="border-t pt-1">
      <div className="space-y-1.5">
        <label htmlFor="settings-permission-preset" className="text-sm font-medium">
          {t("login.topbar.presetLabel")}{project && <span className="ml-1.5 font-normal text-muted-foreground" title={project}>{basename(project)}</span>}
        </label>
        {project ? (
          <select
            id="settings-permission-preset"
            data-testid="permission-preset-select"
            value={preset ?? ""}
            disabled={saving}
            onChange={(e) => void changePreset(e.target.value)}
            className="h-9 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <option value="">{t("login.topbar.presetDefault")}</option>
            {PERMISSION_PRESET_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {t(opt.labelKey)}
              </option>
            ))}
          </select>
        ) : (
          <p className="text-sm text-muted-foreground">{t("login.topbar.noProjectSelected")}</p>
        )}
        <p className="text-xs text-muted-foreground">{t("login.topbar.presetEngineNote")}</p>
      </div>
      <div className="mt-3 flex justify-end">
        <Button
          type="button"
          variant="outline"
          data-testid="restart-engine-button"
          disabled={!project || restarting}
          onClick={() => setRestartOpen(true)}
        >
          {restarting ? t("login.topbar.restarting") : t("login.topbar.restartEngine")}
        </Button>
      </div>

      <Dialog
        open={restartOpen}
        onOpenChange={(open) => {
          if (!restarting) setRestartOpen(open);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("login.topbar.restartTitle")}</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-1.5 text-left">
                <p>
                  {t("login.topbar.restartDesc", { name: project ? basename(project) : "" })}
                </p>
                <p>{t("login.topbar.restartRecoverNote")}</p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-4">
            <Button type="button" variant="outline" disabled={restarting} onClick={() => setRestartOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button type="button" disabled={restarting} data-testid="restart-engine-confirm" onClick={() => void restart()}>
              {restarting ? t("login.topbar.restarting") : t("login.topbar.confirmRestart")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** 项目管理区（W1 缺陷 #1）：列出全部已注册项目（ui store projects，bootstrap 预载 +
 * 注销后 refetch 刷新），死项目（GET /api/projects missing 字段）带「已丢失」徽标。
 * 每行「移除」按钮（44px 触控）弹确认对话框；确认后 DELETE /api/projects（只删注册行，
 * 会话数据与会话 meta 原样保留）→ refetch projects；移除的是选中会话所属项目时清选中会话
 * （回到空会话状态，URL 随 select 清参），否则不动选中。项目切换下拉保持纯切换语义，
 * 管理动作只在本区提供（设置 = 管理心智）。
 * A2（docs08-r3 任务 10）：顶部"正常/已隐藏"筛选分段控件 + 每行「隐藏/取消隐藏」按钮
 * （PUT /api/projects/hidden 软标记，注册行与会话 meta 保留）；隐藏的是选中会话所属
 * 项目时清选中（判定同移除）；hidden 行不加额外徽标（筛选视图本身即可见性，missing 徽标沿用现状）。 */
export function ProjectManagementSection() {
  const projects = useUiStore((s) => s.projects);
  const activeProject = useActiveProject();
  const [pending, setPending] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [view, setView] = useState<"normal" | "hidden">("normal");
  const [pendingHide, setPendingHide] = useState<string | null>(null);
  const [hiding, setHiding] = useState(false);

  const t = useT();
  const remove = async () => {
    const target = pending;
    if (!target || removing) return;
    setRemoving(true);
    try {
      await api.removeProject(target);
      setPending(null);
      // refetch 权威口径刷新列表（顺带吸收并发变化），再按需清理选中态
      const res = await api.listProjects();
      useUiStore.getState().setProjects(res.projects);
      // 判定改选中会话派生（t10B）：选中会话所属项目即被移除目标时清选中（select 自持
      // URL 清参），否则选中不动；不再写全局项目字段。
      const sessions = useSessionsStore.getState();
      if (projectOfSession(sessions.byProject, sessions.selectedId) === target) {
        sessions.select(null);
      }
      useUiStore.getState().showToast(t("login.topbar.removedToast"), "info");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      useUiStore.getState().pushGlobalError(apiErrorMessage(err, "login.topbar.removeFailed"));
    } finally {
      setRemoving(false);
    }
  };

  /** 隐藏/取消隐藏（A2）：软标记 PUT 后 refetch 权威刷新；隐藏的是选中会话所属项目时
   * 才清选中（判定同移除，t10B 改选中会话派生），否则不动选中。 */
  const setHidden = async (target: string, hidden: boolean) => {
    if (hiding) return;
    setHiding(true);
    try {
      await api.putProjectHidden(target, hidden);
      setPendingHide(null);
      const res = await api.listProjects();
      useUiStore.getState().setProjects(res.projects);
      const sessions = useSessionsStore.getState();
      if (hidden && projectOfSession(sessions.byProject, sessions.selectedId) === target) {
        sessions.select(null);
      }
      useUiStore.getState().showToast(hidden ? t("login.topbar.hiddenToast") : t("login.topbar.unhiddenToast"), "info");
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return;
      useUiStore.getState().pushGlobalError(apiErrorMessage(err, "login.topbar.operationFailed"));
    } finally {
      setHiding(false);
    }
  };

  const hiddenCount = projects.filter((p) => p.hidden === true).length;
  const visible = projects.filter((p) => (view === "hidden") === (p.hidden === true));

  const hideButtonOf = (p: (typeof projects)[number]) =>
    p.hidden === true ? (
      <Button
        type="button"
        variant="outline"
        className="min-h-11 shrink-0 px-3"
        data-testid="project-unhide-button"
        disabled={hiding}
        onClick={() => void setHidden(p.projectPath, false)}
      >
        {t("login.topbar.unhide")}
      </Button>
    ) : (
      <Button
        type="button"
        variant="outline"
        className="min-h-11 shrink-0 px-3"
        data-testid="project-hide-button"
        disabled={hiding}
        onClick={() =>
          p.projectPath === activeProject ? setPendingHide(p.projectPath) : void setHidden(p.projectPath, true)
        }
      >
        {t("login.topbar.hide")}
      </Button>
    );

  return (
    <div className="border-t pt-1">
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm font-medium">{t("login.topbar.management")}</p>
          <div className="flex shrink-0 items-center gap-1.5">
            {/* 正常/已隐藏筛选（A2）：页面内临时视图态（不持久化），计数即容量提示 */}
            <div className="flex shrink-0 items-center rounded-md border p-0.5" role="tablist" aria-label={t("login.topbar.visibilityFilter")} data-testid="project-visibility-filter">
            <button
              type="button"
              role="tab"
              aria-selected={view === "normal"}
              data-testid="project-filter-normal"
              className={`min-h-7 rounded px-2 text-xs ${view === "normal" ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground"}`}
              onClick={() => setView("normal")}
            >
              {t("login.topbar.filterNormal", { n: projects.length - hiddenCount })}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === "hidden"}
              data-testid="project-filter-hidden"
              className={`min-h-7 rounded px-2 text-xs ${view === "hidden" ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground"}`}
              onClick={() => setView("hidden")}
            >
              {t("login.topbar.filterHidden", { n: hiddenCount })}
            </button>
            </div>
          </div>
        </div>
        {projects.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("login.topbar.noProjects")}</p>
        ) : visible.length === 0 ? (
          <p className="text-sm text-muted-foreground">{view === "hidden" ? t("login.topbar.noHiddenProjects") : t("login.topbar.allHidden")}</p>
        ) : (
          <ul className="space-y-1">
            {visible.map((p) => (
              <li
                key={p.projectPath}
                className="flex items-center justify-between gap-2"
                data-testid="project-management-row"
              >
                <span className="flex min-w-0 items-center gap-1.5" title={p.projectPath}>
                  <span className="truncate text-sm">{basename(p.projectPath)}</span>
                  {p.missing && (
                    <span
                      className="inline-flex shrink-0 items-center rounded border bg-muted px-1 py-px text-[10px] leading-none text-muted-foreground"
                      title={t("login.topbar.missingTitle")}
                    >
                      {t("login.topbar.missingBadge")}
                    </span>
                  )}
                  {p.projectPath === activeProject && (
                    <span className="shrink-0 text-[10px] leading-none text-muted-foreground">{t("login.topbar.currentBadge")}</span>
                  )}
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {hideButtonOf(p)}
                  <Button
                    type="button"
                    variant="destructive"
                    className="min-h-11 shrink-0 px-3"
                    data-testid="project-remove-button"
                    onClick={() => setPending(p.projectPath)}
                  >
                    {t("login.topbar.remove")}
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <Dialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!removing) setPending(open ? pending : null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("login.topbar.removeTitle")}</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-1.5 text-left">
                <p>{t("login.topbar.removeDesc", { name: pending ? basename(pending) : "" })}</p>
                <p>{t("login.topbar.removeDescNote")}</p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-4">
            <Button type="button" variant="outline" disabled={removing} onClick={() => setPending(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={removing}
              data-testid="project-remove-confirm"
              onClick={() => void remove()}
            >
              {removing ? t("login.topbar.removing") : t("login.topbar.confirmRemove")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 隐藏当前项目确认（A2）：清选中（回空会话）是可感知变化，确认弹层防误触；非当前项目直接隐藏不弹 */}
      <Dialog
        open={pendingHide !== null}
        onOpenChange={(open) => {
          if (!hiding) setPendingHide(open ? pendingHide : null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("login.topbar.hideTitle")}</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-1.5 text-left">
                <p>{t("login.topbar.hideDesc", { name: pendingHide ? basename(pendingHide) : "" })}</p>
                <p>{t("login.topbar.hideDescNote")}</p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-4">
            <Button type="button" variant="outline" disabled={hiding} onClick={() => setPendingHide(null)}>
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={hiding}
              data-testid="project-hide-confirm"
              onClick={() => pendingHide && void setHidden(pendingHide, true)}
            >
              {hiding ? t("login.topbar.hiding") : t("login.topbar.confirmHide")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** 设置页"侧栏"分区（C16 docs08-r3 todo 9）：项目排序三档单选（活动/添加/手动拖拽）。
 * 档位存 meta_kv sidebar.projectSort（走既有 PUT /api/settings，跨设备一致，不落
 * localStorage）；改档即存即生效（session-list 从 ui store 读档位派生分组顺序）。
 * added 档对存量项目（迁移前注册，createdAt 同为迁移时刻）退化为最近打开时间稳定序，
 * 文案如实注明。手动档的拖拽/上移下移交互在侧栏分组头（session-list.tsx）。 */
const PROJECT_SORT_OPTIONS: ReadonlyArray<{ value: ProjectSortMode; labelKey: MessageKey }> = [
  { value: "activity", labelKey: "login.topbar.sortActivity" },
  { value: "added", labelKey: "login.topbar.sortAdded" },
  { value: "manual", labelKey: "login.topbar.sortManual" },
];

export function SidebarSortSection() {
  const projectSort = useUiStore((s) => s.projectSort);
  const [saving, setSaving] = useState(false);

  const t = useT();
  const changeSort = async (mode: ProjectSortMode) => {
    if (mode === projectSort || saving) return;
    setSaving(true);
    try {
      await api.putSettings({ [PROJECT_SORT_KV]: mode });
      useUiStore.getState().setProjectSort(mode);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        useUiStore.getState().pushGlobalError(apiErrorMessage(err, "login.topbar.sortSaveFailed"));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="border-t pt-1">
      <div className="space-y-1.5">
        <p className="text-sm font-medium">{t("login.topbar.sidebarHeading")}</p>
        <p className="text-xs text-muted-foreground">{t("login.topbar.projectSort")}</p>
        <div role="radiogroup" aria-label={t("login.topbar.projectSort")} data-testid="project-sort-group" className="space-y-1">
          {PROJECT_SORT_OPTIONS.map((opt) => (
            <label key={opt.value} className="flex min-h-11 items-center gap-2 rounded-md px-1 text-sm hover:bg-accent/50 lg:min-h-7" data-testid={`project-sort-option-${opt.value}`}>
              <input
                type="radio"
                name="project-sort"
                value={opt.value}
                checked={projectSort === opt.value}
                disabled={saving}
                onChange={() => void changeSort(opt.value)}
                className="size-4 accent-primary"
              />
              {t(opt.labelKey)}
            </label>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">
          {t("login.topbar.sortNote")}
        </p>
      </div>
    </div>
  );
}

/** 设置页"会话排序"分区（排序三模式 2026-11-09）：auto/pin/manual 三档单选。
 * 档位存 meta_kv sidebar.sessionSort（走既有 PUT /api/settings，跨设备一致）；
 * 改档即存即生效（session-list 从 ui store 读档位派生组内序）。手动顺序的拖拽/
 * 上移下移交互在侧栏组内行（session-list.tsx），设置页只管档位。 */
const SESSION_SORT_OPTIONS: ReadonlyArray<{ value: SessionSortMode; labelKey: MessageKey }> = [
  { value: "auto", labelKey: "login.topbar.sessionSortAuto" },
  { value: "pin", labelKey: "login.topbar.sessionSortPin" },
  { value: "manual", labelKey: "login.topbar.sessionSortManual" },
];

export function SessionSortSection() {
  const sessionSort = useUiStore((s) => s.sessionSort);
  const [saving, setSaving] = useState(false);

  const t = useT();
  const changeSort = async (mode: SessionSortMode) => {
    if (mode === sessionSort || saving) return;
    setSaving(true);
    try {
      await api.putSettings({ [SESSION_SORT_KV]: mode });
      useUiStore.getState().setSessionSort(mode);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        useUiStore.getState().pushGlobalError(apiErrorMessage(err, "login.topbar.sortSaveFailed"));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="border-t pt-1">
      <div className="space-y-1.5">
        <p className="text-sm font-medium">{t("login.topbar.sessionSort")}</p>
        <div role="radiogroup" aria-label={t("login.topbar.sessionSort")} data-testid="session-sort-group" className="space-y-1">
          {SESSION_SORT_OPTIONS.map((opt) => (
            <label key={opt.value} className="flex min-h-11 items-center gap-2 rounded-md px-1 text-sm hover:bg-accent/50 lg:min-h-7" data-testid={`session-sort-option-${opt.value}`}>
              <input
                type="radio"
                name="session-sort"
                value={opt.value}
                checked={sessionSort === opt.value}
                disabled={saving}
                onChange={() => void changeSort(opt.value)}
                className="size-4 accent-primary"
              />
              {t(opt.labelKey)}
            </label>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">{t("login.topbar.sessionSortNote")}</p>
      </div>
    </div>
  );
}

/** 设置页"站点名"分区（小修 A）：覆盖服务端 env 注入的站点名（UL_OMO_WEBUI_SITE_NAME
 * 降为部署默认）。存 meta_kv ui.siteName（走既有 PUT /api/settings，跨设备一致）；
 * 留空保存即清除覆盖（消费端 resolveSiteName 退回 env 注入默认）。改后顶栏小字/标签页
 * 标题即时生效（顶栏响应式订阅 store），登录页副标题因 kv 登录前不可达仍用 env 值。 */
function SiteNameSection() {
  const siteName = useUiStore((s) => s.siteName);
  const [name, setName] = useState(siteName ?? "");
  const [saving, setSaving] = useState(false);
  const t = useT();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const next = name.trim();
    if (next === (siteName ?? "")) return;
    setSaving(true);
    try {
      await api.putSettings({ [SITE_NAME_KV]: next });
      useUiStore.getState().setSiteName(next || null);
      useUiStore.getState().showToast(t("login.settingsPage.saved"), "info");
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        useUiStore.getState().pushGlobalError(apiErrorMessage(err, "login.topbar.saveFailed"));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="border-t pt-1">
      <form onSubmit={submit} className="space-y-1.5">
        <label htmlFor="settings-site-name" className="text-sm font-medium">
          {t("login.topbar.siteNameHeading")}
        </label>
        <Input
          id="settings-site-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={t("login.topbar.siteNamePlaceholder")}
          data-testid="site-name-input"
        />
        <p className="text-xs text-muted-foreground">{t("login.topbar.siteNameNote")}</p>
        <div className="flex justify-end">
          <Button type="submit" disabled={saving} data-testid="site-name-save">
            {saving ? t("login.topbar.saving") : t("common.save")}
          </Button>
        </div>
      </form>
    </div>
  );
}

/** 设置页"标签"分区（docs08-r7 任务 20）：标签展示模式二档单选（文字/色格）。
 * 档位存 meta_kv tags.displayMode（走既有 PUT /api/settings，跨设备一致，不落
 * localStorage）；改档即存即生效（TagBadges 从 ui store 读档渲染，行级标签 display
 * 覆盖之上才是全局档；筛选/选择/管理面永远文字+色点不受影响）。导出供单测。 */
const TAG_DISPLAY_OPTIONS: ReadonlyArray<{ value: "text" | "grid"; labelKey: MessageKey }> = [
  { value: "text", labelKey: "login.topbar.tagDisplayText" },
  { value: "grid", labelKey: "login.topbar.tagDisplayGrid" },
];

export function TagDisplaySection() {
  const tagDisplayMode = useUiStore((s) => s.tagDisplayMode);
  const [saving, setSaving] = useState(false);

  const t = useT();
  const changeMode = async (mode: "text" | "grid") => {
    if (mode === tagDisplayMode || saving) return;
    setSaving(true);
    try {
      await api.putSettings({ [TAG_DISPLAY_MODE_KV]: mode });
      useUiStore.getState().setTagDisplayMode(mode);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        useUiStore.getState().pushGlobalError(apiErrorMessage(err, "login.topbar.tagDisplaySaveFailed"));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="border-t pt-1">
      <div className="space-y-1.5">
        <p className="text-sm font-medium">{t("login.topbar.tagsHeading")}</p>
        <div role="radiogroup" aria-label={t("login.topbar.tagDisplayMode")} data-testid="tag-display-mode-group" className="space-y-1">
          {TAG_DISPLAY_OPTIONS.map((opt) => (
            <label
              key={opt.value}
              className="flex min-h-11 items-center gap-2 rounded-md px-1 text-sm hover:bg-accent/50 lg:min-h-7"
              data-testid={`tag-display-mode-option-${opt.value}`}
            >
              <input
                type="radio"
                name="tag-display-mode"
                value={opt.value}
                checked={tagDisplayMode === opt.value}
                disabled={saving}
                onChange={() => void changeMode(opt.value)}
                className="size-4 accent-primary"
              />
              {t(opt.labelKey)}
            </label>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">{t("login.topbar.tagDisplayNote")}</p>
      </div>
    </div>
  );
}

/** 设置页"输入"分区（任务 20）：粘贴图片发送方式三档单选（自动分流/总是附件/总是内联）。
 * 档位存 meta_kv composer.pasteImageMode（走既有 PUT /api/settings，跨设备一致）；
 * 改档即存即生效（composer onPaste 从 ui store 读档路由，图片 chip 徽标同步）。导出供单测。 */
const PASTE_IMAGE_OPTIONS: ReadonlyArray<{ value: PasteImageMode; labelKey: MessageKey }> = [
  { value: "auto", labelKey: "login.topbar.pasteImageAuto" },
  { value: "attach", labelKey: "login.topbar.pasteImageAttach" },
  { value: "inline", labelKey: "login.topbar.pasteImageInline" },
];

export function PasteImageModeSection() {
  const pasteImageMode = useUiStore((s) => s.pasteImageMode);
  const [saving, setSaving] = useState(false);

  const t = useT();
  const changeMode = async (mode: PasteImageMode) => {
    if (mode === pasteImageMode || saving) return;
    setSaving(true);
    try {
      await api.putSettings({ [PASTE_IMAGE_MODE_KV]: mode });
      useUiStore.getState().setPasteImageMode(mode);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        useUiStore.getState().pushGlobalError(apiErrorMessage(err, "login.topbar.pasteImageSaveFailed"));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="border-t pt-1">
      <div className="space-y-1.5">
        <p className="text-sm font-medium">{t("login.topbar.pasteImageHeading")}</p>
        <p className="text-xs text-muted-foreground">{t("login.topbar.pasteImageMode")}</p>
        <div role="radiogroup" aria-label={t("login.topbar.pasteImageMode")} data-testid="paste-image-mode-group" className="space-y-1">
          {PASTE_IMAGE_OPTIONS.map((opt) => (
            <label
              key={opt.value}
              className="flex min-h-11 items-center gap-2 rounded-md px-1 text-sm hover:bg-accent/50 lg:min-h-7"
              data-testid={`paste-image-mode-option-${opt.value}`}
            >
              <input
                type="radio"
                name="paste-image-mode"
                value={opt.value}
                checked={pasteImageMode === opt.value}
                disabled={saving}
                onChange={() => void changeMode(opt.value)}
                className="size-4 accent-primary"
              />
              {t(opt.labelKey)}
            </label>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">{t("login.topbar.pasteImageNote")}</p>
      </div>
    </div>
  );
}

/** 设置页"上传上限"分区（2026-11-20）：三条 composer 上传上限（文件附件/图片内联/
 * 大段文本粘贴，MB 整数 1..1024）改档即存即生效——meta_kv composer.*MaxMb，
 * 服务端逐请求读 kv 强制（文本/二进制通道），前端预检值经 ui store 同 kv 同源。
 * 导出供单测。 */
function UploadLimitRow(props: {
  testid: string;
  labelKey: MessageKey;
  kvKey: string;
  field: "fileAttachmentMaxMb" | "imageInlineMaxMb" | "textPasteMaxMb";
  value: number;
}) {
  const { testid, labelKey, kvKey, field, value } = props;
  const t = useT();
  const [draft, setDraft] = useState(String(value));
  const [invalid, setInvalid] = useState(false);
  const [saving, setSaving] = useState(false);

  // 失焦/回车提交：非法（非整数/越界）行内提示不落库；合法且变化才 PUT
  const commit = async () => {
    const n = Number(draft);
    if (!Number.isInteger(n) || n < UPLOAD_LIMIT_MB_MIN || n > UPLOAD_LIMIT_MB_MAX) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (n === value || saving) return;
    setSaving(true);
    try {
      await api.putSettings({ [kvKey]: String(n) });
      useUiStore.getState().setUploadLimits({ [field]: n });
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        useUiStore.getState().pushGlobalError(apiErrorMessage(err, "login.topbar.uploadLimitSaveFailed"));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-1" data-testid={testid}>
      <div className="flex min-h-11 items-center justify-between gap-3 lg:min-h-7">
        <label htmlFor={`upload-limit-${testid}`} className="text-sm">
          {t(labelKey)}
        </label>
        <Input
          id={`upload-limit-${testid}`}
          type="number"
          inputMode="numeric"
          min={UPLOAD_LIMIT_MB_MIN}
          max={UPLOAD_LIMIT_MB_MAX}
          step={1}
          value={draft}
          disabled={saving}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => void commit()}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
          className="w-28 text-right"
          aria-label={t(labelKey)}
        />
      </div>
      {invalid && <p className="text-xs text-destructive">{t("login.topbar.uploadLimitInvalid")}</p>}
    </div>
  );
}

export function UploadLimitsSection() {
  const fileAttachmentMaxMb = useUiStore((s) => s.fileAttachmentMaxMb);
  const imageInlineMaxMb = useUiStore((s) => s.imageInlineMaxMb);
  const textPasteMaxMb = useUiStore((s) => s.textPasteMaxMb);
  const t = useT();

  return (
    <div className="border-t pt-1">
      <div className="space-y-1.5">
        <p className="text-sm font-medium">{t("login.topbar.uploadLimitsHeading")}</p>
        <UploadLimitRow
          testid="upload-limit-file"
          labelKey="login.topbar.uploadLimitFileLabel"
          kvKey={FILE_ATTACHMENT_MAX_MB_KV}
          field="fileAttachmentMaxMb"
          value={fileAttachmentMaxMb}
        />
        <UploadLimitRow
          testid="upload-limit-image"
          labelKey="login.topbar.uploadLimitImageLabel"
          kvKey={IMAGE_INLINE_MAX_MB_KV}
          field="imageInlineMaxMb"
          value={imageInlineMaxMb}
        />
        <UploadLimitRow
          testid="upload-limit-text"
          labelKey="login.topbar.uploadLimitTextLabel"
          kvKey={TEXT_PASTE_MAX_MB_KV}
          field="textPasteMaxMb"
          value={textPasteMaxMb}
        />
        <p className="text-xs text-muted-foreground">{t("login.topbar.uploadLimitNote")}</p>
      </div>
    </div>
  );
}

/** 设置页"对话"分区（docs08-r5 任务 13）：思考块默认展开开关。
 * 布尔存 meta_kv chat.thinkingDefaultExpanded（"true"/"false" 字符串，走既有
 * PUT /api/settings，跨设备一致）；改档即存即生效（ThinkingBlock 挂载时读 ui store
 * 快照，已挂载块不受影响——展开/折叠仍是会话内瞬态）。导出供单测。 */
export function ConversationSection() {
  const thinkingDefaultExpanded = useUiStore((s) => s.thinkingDefaultExpanded);
  const [saving, setSaving] = useState(false);

  const t = useT();
  const changeExpanded = async (expanded: boolean) => {
    if (expanded === thinkingDefaultExpanded || saving) return;
    setSaving(true);
    try {
      await api.putSettings({ [THINKING_EXPANDED_KV]: expanded ? "true" : "false" });
      useUiStore.getState().setThinkingDefaultExpanded(expanded);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        useUiStore.getState().pushGlobalError(apiErrorMessage(err, "login.topbar.chatSaveFailed"));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="border-t pt-1">
      <div className="space-y-1.5">
        <p className="text-sm font-medium">{t("login.topbar.chatHeading")}</p>
        <label className="flex min-h-11 items-center gap-2 rounded-md px-1 text-sm hover:bg-accent/50 lg:min-h-7" data-testid="thinking-default-expanded-option">
          <input
            type="checkbox"
            checked={thinkingDefaultExpanded}
            disabled={saving}
            onChange={(e) => void changeExpanded(e.target.checked)}
            className="size-4 accent-primary"
          />
          {t("login.topbar.thinkingExpanded")}
        </label>
        <p className="text-xs text-muted-foreground">
          {t("login.topbar.thinkingNote")}
        </p>
      </div>
    </div>
  );
}

/** 语言档位选项：标签用各语言自我称谓入字典（login.topbar.langZh/langEn，两档同值） */
const LANGUAGE_OPTIONS: ReadonlyArray<{ value: Locale; labelKey: MessageKey }> = [
  { value: "zh-CN", labelKey: "login.topbar.langZh" },
  { value: "en", labelKey: "login.topbar.langEn" },
];

/** 设置页"语言"分区（任务2）：界面语言二档单选（中文/English），档位存 meta_kv
 * ui.language（字符串值契约），改档即 PUT；PUT 成功后 setLocale（同步 document.lang
 * 与 localStorage 镜像）。kv 为权威存储，localStorage 仅作登录页先行值缓存。 */
export function LanguageSection() {
  const locale = useLocaleStore((s) => s.locale);
  const [saving, setSaving] = useState(false);

  const t = useT();
  const changeLocale = async (next: Locale) => {
    if (next === locale || saving) return;
    setSaving(true);
    try {
      await api.putSettings({ [LANGUAGE_KV]: next });
      useLocaleStore.getState().setLocale(next);
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        useUiStore.getState().pushGlobalError(apiErrorMessage(err, "login.topbar.langSaveFailed"));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="border-t pt-1">
      <div className="space-y-1.5">
        <p className="text-sm font-medium">{t("login.topbar.languageHeading")}</p>
        <div role="radiogroup" aria-label={t("login.topbar.uiLanguage")} data-testid="language-group" className="space-y-1">
          {LANGUAGE_OPTIONS.map((opt) => (
            <label
              key={opt.value}
              className="flex min-h-11 items-center gap-2 rounded-md px-1 text-sm hover:bg-accent/50 lg:min-h-7"
              data-testid={`language-option-${opt.value}`}
            >
              <input
                type="radio"
                name="ui-language"
                value={opt.value}
                checked={locale === opt.value}
                disabled={saving}
                onChange={() => void changeLocale(opt.value)}
                className="size-4 accent-primary"
              />
              {t(opt.labelKey)}
            </label>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">{t("login.topbar.langNote")}</p>
      </div>
    </div>
  );
}

/** 外链地址分区（todo 26 自弹层迁移）：kv 键 external-git-url / external-files-url，
 * 留空即隐藏对应入口。反代按路径挂载的自托管工具（cgit/filebrowser），web 只做入口
 * 不做页面。 */
function ExternalLinksSection() {
  const gitUrl = useUiStore((s) => s.externalLinks.gitUrl);
  const filesUrl = useUiStore((s) => s.externalLinks.filesUrl);
  const [git, setGit] = useState(gitUrl ?? "");
  const [files, setFiles] = useState(filesUrl ?? "");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const t = useT();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const next = { gitUrl: git.trim(), filesUrl: files.trim() };
      await api.putSettings({ "external-git-url": next.gitUrl, "external-files-url": next.filesUrl });
      useUiStore.getState().setExternalLinks({ gitUrl: next.gitUrl || null, filesUrl: next.filesUrl || null });
      useUiStore.getState().showToast(t("login.settingsPage.saved"), "info");
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t("login.topbar.saveFailed"));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="border-t pt-1">
      <form onSubmit={submit} className="space-y-3">
        <p className="text-sm font-medium">{t("login.topbar.settingsDesc")}</p>
        <div className="space-y-1.5">
          <label htmlFor="settings-git-url" className="text-sm font-medium">
            {t("login.topbar.gitUrlLabel")}
          </label>
          <Input
            id="settings-git-url"
            value={git}
            onChange={(e) => setGit(e.target.value)}
            placeholder={t("login.topbar.gitUrlPlaceholder")}
            inputMode="url"
          />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="settings-files-url" className="text-sm font-medium">
            {t("login.topbar.filesUrlLabel")}
          </label>
          <Input
            id="settings-files-url"
            value={files}
            onChange={(e) => setFiles(e.target.value)}
            placeholder={t("login.topbar.filesUrlPlaceholder")}
            inputMode="url"
          />
        </div>
        {error && <p className="text-sm text-destructive">{error}</p>}
        <div className="flex justify-end">
          <Button type="submit" disabled={submitting}>
            {submitting ? t("login.topbar.saving") : t("common.save")}
          </Button>
        </div>
      </form>
    </div>
  );
}

/** 设置页五组归组表（settings-page-nav）：组内顺序与改造前页面顺序一致；分区统一可收
 * 页内项目选择器（todo 9）下发的目标项目 props，项目组三区块消费之，其余分区忽略。 */
const SETTINGS_GROUPS: ReadonlyArray<{
  id: SettingsGroupId;
  labelKey: MessageKey;
  sections: ReadonlyArray<React.ComponentType<{ projectPath?: string | null }>>;
}> = [
  {
    id: "project",
    labelKey: "login.settingsPage.group.project",
    sections: [ProjectPermissionSection, ToolsSection, ProjectManagementSection, RebindSection],
  },
  {
    id: "model",
    labelKey: "login.settingsPage.group.model",
    sections: [ModelsDiscoverSection, EngineSection],
  },
  {
    id: "appearance",
    labelKey: "login.settingsPage.group.appearance",
    sections: [SiteNameSection, SidebarSortSection, SessionSortSection, TagDisplaySection, PasteImageModeSection, SendModeSection, UploadLimitsSection, ConversationSection, TipsSection, LanguageSection],
  },
  {
    id: "integration",
    labelKey: "login.settingsPage.group.integration",
    sections: [ExternalLinksSection, AuthSection, ExtensionsSection, ScheduleSection],
  },
  {
    id: "system",
    labelKey: "login.settingsPage.group.system",
    sections: [TrafficSection, DiagnosticsSection, NotificationsSection, UpdateSection],
  },
];

/** 设置独立全屏页：fixed 覆盖层（shell 本体保持挂载，SSE 不中断），头部返回钮 +
 * 标题，五组导航单组渲染（settings-page-nav）：lg 以下导航为页头下 sticky 横滑
 * chips，lg 以上利用 max-w-2xl 左侧空白竖排；切组正文滚动归顶。 */
export function SettingsPage() {
  const t = useT();
  const setSettingsPageOpen = useUiStore((s) => s.setSettingsPageOpen);
  const settingsGroup = useUiStore((s) => s.settingsGroup);
  const setSettingsGroup = useUiStore((s) => s.setSettingsGroup);
  const rootRef = useRef<HTMLDivElement>(null);
  const current = SETTINGS_GROUPS.find((g) => g.id === settingsGroup) ?? SETTINGS_GROUPS[0];

  // 页内显式项目选择器（todo 9）：挂载时以选中会话派生的活跃项目初始化一次，此后不
  // 跟随会话变化（设置目标是用户的显式选择，可指向任意已注册项目）；所选项目在注册
  // 表查无（如已被移除）时回落未选择，各分区走既有空态。
  const activeProject = useActiveProject();
  const [targetProject, setTargetProject] = useState<string | null>(activeProject);
  const projects = useUiStore((s) => s.projects);
  const effectiveProject =
    targetProject !== null && projects.some((p) => p.projectPath === targetProject) ? targetProject : null;

  // 切组滚动归顶：滚动容器是覆盖层根 div（overflow-y-auto），组切换即归零
  useEffect(() => {
    const el = rootRef.current;
    if (el) el.scrollTop = 0;
  }, [settingsGroup]);

  return (
    <div
      ref={rootRef}
      data-testid="settings-page"
      data-presentation="fullscreen-page"
      className="fixed inset-0 z-50 flex flex-col overflow-y-auto overscroll-contain bg-background"
    >
      <header className="sticky top-0 z-10 flex min-h-14 shrink-0 items-center gap-2 border-b bg-background px-3">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-11"
          aria-label={t("login.settingsPage.back")}
          data-testid="settings-back-button"
          onClick={() => setSettingsPageOpen(false)}
        >
          <ArrowLeft className="size-5" />
        </Button>
        <h1 className="text-base font-semibold">{t("login.topbar.settings")}</h1>
      </header>
      <div className="relative mx-auto w-full max-w-2xl px-4 pb-[max(env(safe-area-inset-bottom),16px)] pt-4">
        {/* 导航单套 DOM：lg 以下 sticky 横滑 chips，lg 以上左侧竖排（断点类切换，
            无桌面/手机两棵子树）；aria 口径照 project-visibility-filter 先例。 */}
        <nav
          aria-label={t("login.settingsPage.groupNav")}
          className="sticky top-14 z-10 -mx-4 bg-background px-4 pb-2 lg:absolute lg:right-[calc(100%+1rem)] lg:top-4 lg:ml-0 lg:w-44 lg:bg-transparent lg:px-0 lg:pb-0"
        >
          <div
            role="tablist"
            aria-label={t("login.settingsPage.groupNav")}
            className="flex gap-1 overflow-x-auto whitespace-nowrap lg:flex-col lg:gap-0.5 lg:overflow-visible"
          >
            {SETTINGS_GROUPS.map((group) => {
              const selected = group.id === current.id;
              return (
                <button
                  key={group.id}
                  type="button"
                  role="tab"
                  id={`settings-group-tab-${group.id}`}
                  aria-selected={selected}
                  data-testid={`settings-group-tab-${group.id}`}
                  className={`min-h-7 shrink-0 rounded px-2 text-left text-xs lg:w-full ${selected ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground"}`}
                  onClick={() => setSettingsGroup(group.id)}
                >
                  {t(group.labelKey)}
                </button>
              );
            })}
          </div>
        </nav>
        <div role="tabpanel" aria-labelledby={`settings-group-tab-${current.id}`}>
          {/* 页内项目选择器：项目组分区（权限预设/工具/导入旧目录）的公共设置目标 */}
          {current.id === "project" && (
            <div className="mb-3 space-y-1.5" data-testid="settings-project-target-row">
              <label htmlFor="settings-project-target" className="text-sm font-medium">
                {t("login.settingsPage.projectTarget")}
              </label>
              <select
                id="settings-project-target"
                data-testid="settings-project-target"
                value={effectiveProject ?? ""}
                onChange={(e) => setTargetProject(e.target.value === "" ? null : e.target.value)}
                className="h-9 w-full rounded-lg border border-input bg-transparent px-2.5 text-sm outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <option value="">{t("tools.noProject")}</option>
                {projects.map((p) => (
                  <option key={p.projectPath} value={p.projectPath} title={p.projectPath}>
                    {basename(p.projectPath)}
                  </option>
                ))}
              </select>
            </div>
          )}
          {current.sections.map((Section, i) => (
            <Section key={i} projectPath={effectiveProject} />
          ))}
        </div>
      </div>
    </div>
  );
}
