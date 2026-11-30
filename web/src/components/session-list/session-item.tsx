// oxlint-disable react/only-export-components -- buildForkIndexes/formatRelative 纯函数随组件同文件导出（W3 todo 10 单列表契约，todo-panel 先例）
// 会话列表行（W3 todo 10 单列表重构）：状态点（运行中/等待权限/空闲/出错，SSE runStates 优先、
// 引擎探询 active 兜底）+ 标题（fork 行带「(fork #N)」后缀，编号 = 同父兄弟按 sessionPath 序，
// 列表加载时由 session-list 经 buildForkIndexes 一次算好传入）+ 来源标识（fork 子会话 GitFork
// 徽标；人工创建不显标，docs08-r3 C14 紧凑化）+ 标签徽标（todo 11，最多 1 + N、孤儿灰显可清理）
// + 未读徽标 + 相对时间（docs08-r5 任务 11 紧凑格式：Ns/Nm/Nh/Nd/M/D，跨年 YY/M/D，对标 OC 不汉化）
// + 元数据操作菜单（置顶/重命名/生成标题/归档/复制会话 ID/复制标题/导出 HTML/标签/删除——
// 重命名与删除弹窗由父级单例托管，标签走锚定下拉（docs08-r3 任务 13，锚点=行菜单钮））。
import { useRef, useState } from "react";
import { CalendarClock, Copy, Download, GitFork, Hash, Loader2, MoreVertical, Pin, Sparkles, SquarePen, SquareCheckBig, Square, Tag, Trash2, Archive, ArchiveRestore, PinOff } from "lucide-react";
import { api } from "@/lib/api";
import type { SessionListItem } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { useSessionsStore, type SessionRunState } from "@/stores/sessions";
import { useUiStore } from "@/stores/ui";
import { useT, type MessageKey } from "@/i18n/i18n";
import { apiErrorMessage } from "@/i18n/errors";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { TagBadges } from "./tag-badge";
import type { TagDefs } from "./tag-data";

/** 紧凑相对时间（docs08-r5 任务 11 对标 OC：数字+字母不汉化——汉字占宽大）：<60s → Ns；
 *  <60m → Nm；<24h → Nh；<30d → Nd；≥30d → M/D（跨年 YY/M/D）。未来时间（时钟偏移）
 *  按 0s 钳制；非法 ISO 返回空串。导出供全档位单测（task-11）。 */
export function formatRelative(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(diff)) return "";
  const date = new Date(iso);
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${Math.max(s, 0)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d`;
  const year = date.getFullYear();
  if (year !== new Date().getFullYear()) return `${String(year).slice(-2)}/${date.getMonth() + 1}/${date.getDate()}`;
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

function StatusDot({
  runState,
  server,
  active,
}: {
  runState: SessionRunState | null;
  server: SessionRunState | null;
  active: boolean | null;
}) {
  // 权威链（docs08-r6 任务 11）：SSE runStates 一旦有值即权威（SSE 见过事件）；缺席才
  // 回落服务端行 runState（水合探询/列表刷新下发——提问回合刷新页面即显 waiting 不闪
  // idle）；再缺席才回落引擎探询 active（不回落，仅初始参考）
  const effective = runState ?? server;
  const t = useT();
  let cls = "bg-muted-foreground/30";
  let title = t("sessionList.item.statusIdle");
  if (effective === "waiting") {
    // 忙碌呼吸（docs08-r7 任务 13）：busy-pulse 步进 300ms，替代通用 animate-pulse；
    // reduced-motion 降为静态实心点，颜色与 title 仍可辨
    cls = "bg-amber-500 animate-busy-pulse";
    title = t("sessionList.item.statusWaiting");
  } else if (effective === "background_running") {
    // 第四态（任务 12）：后台任务已派发未终局——紫点呼吸与 running 天蓝区分
    cls = "bg-violet-500 animate-busy-pulse";
    title = t("sessionList.item.statusBackground");
  } else if (effective === "error") {
    cls = "bg-destructive";
    title = t("sessionList.item.statusError");
  } else if (effective === "running" || (effective === null && active === true)) {
    cls = "bg-sky-500 animate-busy-pulse";
    title = t("sessionList.item.statusRunning");
  }
  return <span className={`size-1.5 shrink-0 rounded-full ${cls}`} title={title} />;
}

/** 来源标识（W3 todo 10 改名；docs08-r3 C14 紧凑化删「人工」分支——仅 fork 子会话显标，
 * 人工创建无徽标，行内不再有恒显的来源噪音）。 */
function SourceBadge({ session }: { session: SessionListItem }) {
  const t = useT();
  if (!session.parentSessionPath) return null;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-0.5 rounded border bg-muted px-1 py-px text-[11px] leading-none text-muted-foreground"
      title={t("sessionList.item.forkedFrom", { path: session.parentSessionPath })}
    >
      <GitFork className="size-2.5" />
      fork
    </span>
  );
}

/**
 * fork 编号（W3 todo 10）：fork 会话标题后缀「(fork #N)」的 N = 同父兄弟中按 sessionPath
 * 升序的位次（sessionPath 文件名以 ISO 时间戳开头，≈ 创建顺序）。列表加载时对整份数据
 * 算一次并缓存（session-list useMemo），避免每次渲染重排导致编号抖动。
 * 键取会话 path（血缘身份，id 在占位换名场景会变）。非 fork 会话不进表。
 */
export function buildForkIndexes(sessions: SessionListItem[]): Map<string, number> {
  const byParent = new Map<string, SessionListItem[]>();
  for (const s of sessions) {
    if (!s.parentSessionPath) continue;
    const list = byParent.get(s.parentSessionPath);
    if (list) list.push(s);
    else byParent.set(s.parentSessionPath, [s]);
  }
  const out = new Map<string, number>();
  for (const siblings of byParent.values()) {
    siblings
      .slice()
      .sort((a, b) => a.path.localeCompare(b.path))
      .forEach((s, i) => out.set(s.path, i + 1));
  }
  return out;
}

export interface SessionItemProps {
  session: SessionListItem;
  /** fork 编号表（W3 todo 10）：列表加载时由 session-list 经 buildForkIndexes 一次算好传入；
   * fork 行查到编号即渲染标题后缀「(fork #N)」，缺表/未命中（如搜索结果不在主列表数据集）不显示后缀 */
  forkIndexes?: Map<string, number>;
  /** 搜索模式下显示来源项目名（basename） */
  projectLabel?: string;
  /** 打开重命名/删除弹窗（父级单例托管）；"标签" 打开锚定下拉（父级接线，任务 13；
   *  anchor = 行菜单钮元素，供父级把 TagDropdown 锚定到本行） */
  onDialog: (kind: "rename" | "delete" | "tags" | "schedule", session: SessionListItem, anchor?: HTMLElement) => void;
  /** 两源定义键集（todo 11 徽标孤儿判定；null = 定义未就绪不渲染徽标） */
  definedKeys?: Set<string> | null;
  /** 两源定义集（todo 20 v2 色源与 display 覆盖判定；null = 定义未就绪视为无覆盖） */
  defs?: TagDefs | null;
  /** 选中行为覆盖（todo 10 跨项目统一 handler）：缺省仅 select + 收抽屉；
   * 全局视图下由 session-list 传入共享 handler（跨项目轻量切换 + 应用偏好） */
  onSelect?: (session: SessionListItem) => void;
  /** 元数据/删除成功后回调（父级刷新列表与搜索结果） */
  onChanged: () => void;
  /** 批量模式（todo 25）：行首渲染选择框，勾选集合提升到 session-list 容器 */
  selectable?: boolean;
  checked?: boolean;
  onToggleCheck?: (session: SessionListItem) => void;
  /** 置顶切换显隐（排序三模式 2026-11-09）：仅 pin 档展示（auto 档置顶不参与排序、
   * manual 档顺序完全自定义，两档下菜单项隐藏）；缺省 true（旧调用面/单测兼容）。 */
  showPinToggle?: boolean;
  /** manual 档键盘兜底（上移/下移菜单项）：onMove 由父级按组内序实现；canUp/canDown
   * 控制边界禁用。缺省不渲染（非 manual 档不出现）。 */
  manualMove?: { onMove: (session: SessionListItem, delta: -1 | 1) => void; canUp: boolean; canDown: boolean };
}

export function SessionItem({ session, forkIndexes, projectLabel, onDialog, onSelect, onChanged, selectable, checked, onToggleCheck, definedKeys, defs, showPinToggle = true, manualMove }: SessionItemProps) {
  const runState = useSessionsStore((s) => s.runStates[session.id] ?? null);
  const selected = useSessionsStore((s) => s.selectedId === session.id);
  const select = useSessionsStore((s) => s.select);
  const showToast = useUiStore((s) => s.showToast);
  const pushGlobalError = useUiStore((s) => s.pushGlobalError);

  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [generatingTitle, setGeneratingTitle] = useState(false);
  // 行菜单钮（"标签"锚定下拉的锚点元素；菜单项 onSelect 时菜单已关、按钮仍挂载，矩形稳定）
  const menuBtnRef = useRef<HTMLButtonElement | null>(null);
  const t = useT();

  const patch = async (p: { pinned?: boolean; archived?: boolean }) => {
    if (busy) return;
    setBusy(true);
    try {
      await api.patchSessionMeta(session.id, p);
      useSessionsStore.getState().patchSession(session.id, {
        ...(p.pinned !== undefined ? { pinned: p.pinned } : {}),
        ...(p.archived !== undefined ? { archivedAt: p.archived ? new Date().toISOString() : null } : {}),
      });
      onChanged();
    } catch (err) {
      pushGlobalError(apiErrorMessage(err, "sessionList.item.operationFailed"));
    } finally {
      setBusy(false);
    }
  };

  const handleSelect = () => {
    if (onSelect) {
      onSelect(session);
      return;
    }
    select(session.id);
    // todo 26 走查修复：抽屉态（lg 以下）选中会话后自动收起——390 宽下 w-72 抽屉遮住主区，
    // 不收起时用户看到的还是抽屉；桌面抽屉常驻此调用无视觉效果。
    useUiStore.getState().setDrawerOpen(false);
  };

  /** 单会话导出 HTML（todo 25）：GET /:id/export attachment 下载，文件名由服务端给出 */
  const exportHtml = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      await api.exportSession(session.id, session.title);
      showToast("已导出 HTML");
    } catch (err) {
      pushGlobalError(apiErrorMessage(err, "sessionList.item.exportFailed"));
    } finally {
      setExporting(false);
    }
  };

  /** 手动生成标题（W3 todo 12）：成功写 renamedTitle 并同步 patch 行 title（title 是服务端
   * 合并值 renamedTitle ?? name ?? firstMessage，只 patch renamedTitle 行显示会滞留旧值）；
   * 失败 toast 原因（502 message）。菜单项 onSelect preventDefault 保持打开以显示请求中
   * Loader 态，完成后 toast 反馈、点外关闭。 */
  const generateTitle = async () => {
    if (generatingTitle) return;
    setGeneratingTitle(true);
    try {
      const { title } = await api.generateTitle(session.id);
      useSessionsStore.getState().patchSession(session.id, { title, renamedTitle: title });
      showToast("标题已生成");
      onChanged();
    } catch (err) {
      pushGlobalError(apiErrorMessage(err, "sessionList.item.titleGenFailed"));
    } finally {
      setGeneratingTitle(false);
    }
  };

  // fork 标题后缀（W3 todo 10）：编号表命中才显示（搜索结果不在主列表数据集时自然缺省）
  const forkIndex = session.parentSessionPath ? forkIndexes?.get(session.path) : undefined;

  /** 复制会话 ID / 标题（A8）：一律走降级助手（纯 HTTP 非安全源 navigator.clipboard 恒 undefined，
   * 禁止裸用 clipboard API），按返回布尔 toast。复制的是点击时刻的 props 快照值——
   * 菜单打开期间会话被重命名不影响本次复制结果（stale 即语义）。
   * 任务11 键化：成功 toast 文案由调用方传键（zh/en 各自出「已复制…」句），失败走 copyFailed 键。 */
  const copyField = async (text: string, copiedKey: MessageKey) => {
    const ok = await copyText(text);
    showToast(ok ? t(copiedKey) : t("sessionList.item.copyFailed"), ok ? undefined : "error");
  };

  return (
    <div>
      {/* 行密度第三轮（docs08-2026-10-22 批次任务 10，新增字号维度）：py-1/lg:py-2 →
          py-0.5/lg:py-1.5 收紧，文字主导行高：手机 = py-0.5 + 行内子件 32px → 36px 行
          （整行触控带 ≥36px 预算，子件 ≥32px 不再降）；桌面 = lg:py-1.5 + 标题行高 20px →
          32px 行（OC pitch 30-32 下沿取稳）；标题 text-base(16px/24px) +
          lg:text-[15px] lg:leading-5（桌面 15px/20px）；时间 12px；徽标 11px。
          行间距仍为零（相邻 div 贴排）；菜单钮桌面仍绝对定位脱离文档流，不参与行高。 */}
      <div
        className={`group relative flex items-center gap-1 rounded-md px-1.5 py-0.5 text-sm lg:py-1.5 ${
          selected ? "bg-primary/10" : "hover:bg-accent/50"
        }`}
      >
        {/* 选中态双信号之二：行首 2px primary 竖条（C13）。inset-y-1 + rounded-full
            做圆角补偿——竖条圆头收进行圆角内，不与 rounded-md 行角打架；与
            hover:bg-accent/50（无竖条无 primary 底）彻底拉开。 */}
        {selected && <span aria-hidden className="absolute inset-y-1 left-0 w-0.5 rounded-full bg-primary" />}
        {/* 批量选择框（行首；勾选集合提升到 session-list） */}
        {selectable && (
          <button
            type="button"
            role="checkbox"
            aria-checked={!!checked}
            aria-label={t("sessionList.item.selectSession", { title: session.title })}
            className="flex size-8 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground lg:size-5"
            onClick={(e) => {
              e.stopPropagation();
              onToggleCheck?.(session);
            }}
          >
            {checked ? <SquareCheckBig className="size-3.5 text-primary" /> : <Square className="size-3.5" />}
          </button>
        )}
        <StatusDot runState={runState} server={session.runState ?? null} active={session.active} />

        <button type="button" className="flex min-w-0 flex-1 items-center gap-1.5 text-left" onClick={handleSelect} data-track="session.select">
          {/* min-w-9：极端挤压（超长标题+多徽标窄行）下标题保底 2 字符宽，
              防止 truncate 的 flex 收缩极值把标题压成 0 宽（overflow hidden 使
              min-width:auto 失效，无此下限会整段消失） */}
          <span className={`min-w-9 truncate text-base leading-6 lg:text-[15px] lg:leading-5 ${session.archivedAt ? "text-muted-foreground" : ""}`} title={session.title}>
            {session.pinned && <Pin className="mr-1 inline size-3 shrink-0 align-[-1px] text-muted-foreground" />}
            {forkIndex ? `${session.title} (fork #${forkIndex})` : session.title}
          </span>
          <SourceBadge session={session} />
          <TagBadges session={session} definedKeys={definedKeys ?? null} defs={defs ?? null} />
          {session.archivedAt && (
            <span className="shrink-0 rounded bg-muted px-1 py-px text-[11px] leading-none text-muted-foreground">
              {t("sessionList.item.archivedBadge")}
            </span>
          )}
          {projectLabel && (
            <span className="shrink min-w-0 truncate rounded bg-muted px-1 py-px text-[11px] leading-none text-muted-foreground" title={session.project}>
              {projectLabel}
            </span>
          )}
          {/* 相对时间（紧凑格式，docs08-r5 任务 11）双端常显；桌面 hover 时隐藏，行尾菜单钮
              绝对定位叠加到同一槽位（时间隐/菜单显，回收菜单常占宽度）；菜单打开期间
              （data-state=open）保持隐藏——invisible 保布局零跳版，min-w-0 truncate 收缩
              防线与未读 shrink-0 保位不变 */}
          <span className="ml-auto shrink min-w-0 truncate text-xs text-muted-foreground/70 lg:group-hover:invisible lg:group-has-[[data-state=open]]:invisible">{formatRelative(session.modified)}</span>
          {session.unreadCount > 0 && (
            <span className="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[11px] font-medium leading-none text-primary-foreground">
              {session.unreadCount > 99 ? "99+" : session.unreadCount}
            </span>
          )}
        </button>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            {/* 手机常显（无 hover 可言）；触控目标 32px（2026-10-15 密度对标由 44px 收窄——
                选中主目标=整行全宽（第三轮后 36px），菜单是次要动作，OC 同款量级；
                行高不再被按钮撑到 52px）。
                桌面（docs08-r5 任务 11 对标 OC）：absolute 定位到行尾时间同一槽位，group-hover
                交换显隐（时间隐/菜单显），回收 32px 常占宽度；菜单打开（data-state=open）与
                键盘 focus-visible 时不随 hover 消失。行高改由 lg:py-1.5 维持（见行容器注释） */}
            <Button
              ref={menuBtnRef}
              variant="ghost"
              size="icon"
              className="size-8 shrink-0 opacity-100 transition-opacity focus-visible:opacity-100 data-[state=open]:opacity-100 lg:absolute lg:right-1.5 lg:top-1/2 lg:-translate-y-1/2 lg:opacity-0 lg:group-hover:opacity-100"
              aria-label={t("sessionList.item.sessionActions")}
            >
              <MoreVertical className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-40">
            {manualMove && (
              <>
                <DropdownMenuItem disabled={!manualMove.canUp} onSelect={() => manualMove.onMove(session, -1)}>
                  {t("sessionList.item.moveUp")}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={!manualMove.canDown} onSelect={() => manualMove.onMove(session, 1)}>
                  {t("sessionList.item.moveDown")}
                </DropdownMenuItem>
              </>
            )}
            {showPinToggle && (
              <DropdownMenuItem disabled={busy} onSelect={() => void patch({ pinned: !session.pinned })}>
                {session.pinned ? <PinOff className="mr-2 size-4" /> : <Pin className="mr-2 size-4" />}
                {session.pinned ? t("sessionList.item.unpin") : t("sessionList.item.pin")}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem disabled={busy} onSelect={() => onDialog("rename", session)}>
              <SquarePen className="mr-2 size-4" />
              {t("sessionList.item.rename")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={generatingTitle}
              data-testid="item-generate-title"
              onSelect={(e) => {
                e.preventDefault();
                void generateTitle();
              }}
            >
              {generatingTitle ? <Loader2 className="mr-2 size-4 animate-spin" /> : <Sparkles className="mr-2 size-4" />}
              {generatingTitle ? t("sessionList.item.generating") : t("sessionList.item.generateTitle")}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={busy} onSelect={() => void patch({ archived: !session.archivedAt })}>
              {session.archivedAt ? <ArchiveRestore className="mr-2 size-4" /> : <Archive className="mr-2 size-4" />}
              {session.archivedAt ? t("sessionList.item.unarchive") : t("sessionList.item.archive")}
            </DropdownMenuItem>
            <DropdownMenuItem data-testid="item-copy-id" onSelect={() => void copyField(session.id, "sessionList.item.copiedId")}>
              <Hash className="mr-2 size-4" />
              {t("sessionList.item.copyId")}
            </DropdownMenuItem>
            <DropdownMenuItem data-testid="item-copy-title" onSelect={() => void copyField(session.title, "sessionList.item.copiedTitle")}>
              <Copy className="mr-2 size-4" />
              {t("sessionList.item.copyTitle")}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={exporting} onSelect={() => void exportHtml()}>
              {exporting ? <Loader2 className="mr-2 size-4 animate-spin" /> : <Download className="mr-2 size-4" />}
              {t("sessionList.item.exportHtml")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={busy}
              onSelect={() => onDialog("tags", session, menuBtnRef.current ?? undefined)}
              data-testid="item-tags"
            >
              <Tag className="mr-2 size-4" />
              {t("sessionList.item.tags")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={busy}
              onSelect={() => onDialog("schedule", session)}
              data-testid="item-schedule"
            >
              <CalendarClock className="mr-2 size-4" />
              {t("sessionList.item.schedule")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={busy} className="text-destructive focus:text-destructive" onSelect={() => onDialog("delete", session)}>
              <Trash2 className="mr-2 size-4" />
              {t("common.delete")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

    </div>
  );
}
