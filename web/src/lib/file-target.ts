// 文件定位目标（2026-12-01 聊天路径预览 / 面板定位）：聊天链接、快速预览层、侧面板与全屏文件页
// 之间的统一契约。两种目标：
//   project  —— 项目内相对路径（面板走既有能力：树定位、列表同步、预览、编辑、git 徽标）
//   absolute —— 任意绝对路径（面板项目外模式：只读预览 + 下载；服务端 /api/fs/abs/*）
// 归一规则（resolveFileTarget）：聊天里点绝对路径时，落在当前项目内的自动转 project 目标，
// 用户无感；相对路径里的 .. 段会先折叠，折叠后仍出项目的转 absolute（项目外）。
import type { PathKind } from "@/components/chat/path-detect";

export type FileTarget = { kind: "project"; project: string; path: string } | { kind: "absolute"; path: string };

/** 面板定位请求：seq 每次自增（同一路径连点两次也要重新定位），消费方按 seq 做 effect 依赖 */
export interface FileRevealRequest {
  target: FileTarget;
  seq: number;
}

/** 快速预览条目（2026-12-03 成组切换）：display 为聊天里显示的原文（面包屑/复制用），preview 决定渲染器档位；
 *  entryId 为所属消息条目 id（2026-12-04 跨消息切换：会话范围组按它对齐当前条目；笔记附件等非消息来源不带） */
export interface QuickPreviewItem {
  target: FileTarget;
  display: string;
  preview: "image" | "audio" | "video" | "pdf" | "text";
  entryId?: string;
  /** 来源（2026-12-19）："text" = 助手正文；工具名 = read/write/edit/multi_edit/ls 卡片；缺省按正文 */
  source?: string;
}

/** 一个范围（本消息 / 整个会话）的可切换条目与当前游标 */
export interface QuickPreviewGroup {
  items: QuickPreviewItem[];
  index: number;
}

/** 切换范围：message = 同一条回复内（聊天 DOM 收集）；session = 会话里已加载的全部助手回复（消息数据收集） */
export type QuickPreviewScope = "message" | "session";

/** 快速预览请求（2026-12-03 改为列表 + 索引；2026-12-04 双范围）：items/index 是当前范围（scope）组的
 *  视图，message/session 是两个范围各自的组与游标（切换范围时互换视图、按当前条目对齐游标）；
 *  session 为 null = 没有会话级数据（笔记附件、预览层内的 markdown 等）；context 为会话组的来源
 *  （预览层刷新会话组、判断更早的消息是否已加载用）；seq 每次打开自增驱动重挂载 */
export interface QuickPreviewRequest {
  items: QuickPreviewItem[];
  index: number;
  seq: number;
  scope: QuickPreviewScope;
  message: QuickPreviewGroup;
  session: QuickPreviewGroup | null;
  context: QuickPreviewContext | null;
  /** 来源（2026-12-19）：message = 聊天链接（本消息组 + 整表会话组，有“只看本消息”开关）；
   *  panel = 右栏列表 / 上次看到（范围 = 列表当时的筛选，刷新随列表）；tool = 工具卡片路径（整表，不受右栏开关影响） */
  origin: QuickPreviewOrigin;
  /** 预览框“只看正文”的本次初始态（2026-12-19）：从右栏打开时等于右栏的开关；预览框里改勾选后清掉 */
  textOnlyOverride?: boolean;
}

export type QuickPreviewOrigin = "message" | "panel" | "tool";

export interface QuickPreviewContext {
  sessionId: string;
  project: string | null;
}

const QUICK_PREVIEW_SCOPE_KEY = "ul_omo_quick_preview_scope";

/** 记住的切换范围（“只看本消息”复选框），缺省 message */
export function loadQuickPreviewScope(): QuickPreviewScope {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(QUICK_PREVIEW_SCOPE_KEY) === "session" ? "session" : "message";
  } catch {
    return "message";
  }
}

export function saveQuickPreviewScope(scope: QuickPreviewScope): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(QUICK_PREVIEW_SCOPE_KEY, scope);
  } catch {
    // 隐私模式等存储不可用：仅本次有效
  }
}

const clampIndex = (index: number, group: QuickPreviewGroup): number => Math.min(Math.max(0, index), Math.max(0, group.items.length - 1));

/** 组装请求：当前条目落在 current 上（message 组的当前游标），session 组游标按同一项对齐 */
export function makeQuickPreviewRequest(
  message: QuickPreviewGroup,
  session: QuickPreviewGroup | null,
  seq: number,
  scope: QuickPreviewScope = "message",
  context: QuickPreviewContext | null = null,
  origin: QuickPreviewOrigin = "message",
  textOnlyOverride?: boolean,
): QuickPreviewRequest {
  const effective: QuickPreviewScope = session === null ? "message" : scope;
  const cur = message.items[clampIndex(message.index, message)] ?? null;
  const sessionGroup = session === null ? null : { items: session.items, index: cur === null ? clampIndex(session.index, session) : alignGroupIndex(session, cur, session.index) };
  const active = effective === "session" && sessionGroup !== null ? sessionGroup : { items: message.items, index: clampIndex(message.index, message) };
  return {
    items: active.items,
    index: active.index,
    seq,
    scope: effective,
    message: { items: message.items, index: clampIndex(message.index, message) },
    session: sessionGroup,
    // context 与会话组解耦（2026-12-19）：没有会话组（数据未就绪 / 右栏列表单组打开）也带上会话 id，
    // 预览框靠它记“上次看到”与“看过”集合
    context: context ?? null,
    origin,
    ...(textOnlyOverride === undefined ? {} : { textOnlyOverride }),
  };
}

/** 在目标组里找与 current 同一项（entryId + display；无 entryId 时按 display；同路径多次出现按 fallback 游标就近），找不到则夹到范围内 */
export function alignGroupIndex(group: QuickPreviewGroup, current: QuickPreviewItem, fallback: number): number {
  const keyed = group.items.findIndex((it) => it.entryId !== undefined && it.entryId === current.entryId && it.display === current.display);
  if (keyed >= 0) return keyed;
  const same = group.items.map((it, i) => (it.display === current.display ? i : -1)).filter((i) => i >= 0);
  if (same.length === 0) return clampIndex(fallback, group);
  return same.reduce((best, i) => (Math.abs(i - fallback) < Math.abs(best - fallback) ? i : best), same[0]!);
}

/**
 * 条目的稳定身份（预览内容区的 React key 用）：所属消息 id + 路径 + 同一消息里同路径第几次出现。
 * 不能用组里的位置——会话范围随已加载窗口刷新时更早的条目往前提，位置会变，但当前项并没有换，
 * 位置当 key 会把正在播放的视频/音频整块重挂。
 */
export function quickPreviewItemKey(items: readonly QuickPreviewItem[], index: number): string {
  const it = items[index];
  if (it === undefined) return String(index);
  let occurrence = 0;
  for (let i = 0; i < index; i += 1) {
    const other = items[i]!;
    if (other.display === it.display && other.entryId === it.entryId) occurrence += 1;
  }
  return `${it.entryId ?? ""}|${it.display}|${occurrence}`;
}

/** 目标身份字符串（列表去重 / 看过集合的键）：项目内目标按项目 + 路径，绝对目标按路径 */
export function targetKeyOf(target: FileTarget): string {
  return target.kind === "project" ? `p|${target.project}|${target.path}` : `a|${target.path}`;
}

/** 折叠相对路径里的 . 与 .. 段；返回以 "/" 连接的段数组，开头的 ".." 表示出项目 */
export function collapseSegments(path: string): string[] {
  const out: string[] = [];
  for (const seg of path.replace(/\\/g, "/").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else out.push("..");
      continue;
    }
    out.push(seg);
  }
  return out;
}

/**
 * 聊天路径文本 → 定位目标。返回 null = 相对路径但没有活跃项目（调用方提示）。
 * - relative：折叠后无开头 ".." → project；有 → 拼回项目根转 absolute
 * - home / windows：一律 absolute（服务端按平台判定与 ~ 展开）
 * - absolute：落在项目内（前缀匹配，分隔符归一比较）→ project；否则 absolute
 */
export function resolveFileTarget(raw: string, kind: PathKind, project: string | null): FileTarget | null {
  const slashed = raw.replace(/\\/g, "/");
  if (kind === "relative") {
    if (project === null) return null;
    const segs = collapseSegments(slashed.replace(/\/+$/, ""));
    if (segs[0] !== "..") return { kind: "project", project, path: segs.join("/") };
    return { kind: "absolute", path: joinAbs(project, segs) };
  }
  if (kind === "home" || kind === "windows") return { kind: "absolute", path: raw };
  if (project !== null) {
    const projSlash = project.replace(/\\/g, "/").replace(/\/+$/, "");
    if (slashed === projSlash) return { kind: "project", project, path: "" };
    if (slashed.startsWith(projSlash + "/")) return { kind: "project", project, path: slashed.slice(projSlash.length + 1) };
  }
  return { kind: "absolute", path: raw };
}

function joinAbs(root: string, segs: string[]): string {
  const parts = root.replace(/\\/g, "/").split("/").filter(Boolean);
  for (const seg of segs) {
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return "/" + parts.join("/");
}

/** 目标的父目录与文件名（目录目标：父目录 = 自身去掉尾斜杠后的父级，文件名 = 末段） */
export function splitTarget(target: FileTarget): { parent: string; name: string } {
  const slashed = target.path.replace(/\\/g, "/");
  const trimmed = slashed.replace(/\/+$/, "");
  const name = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  const parent = trimmed.slice(0, Math.max(0, trimmed.lastIndexOf("/")));
  return { parent, name };
}
