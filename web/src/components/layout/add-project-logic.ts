// 添加项目弹框纯逻辑（2026-11-29 改版，OpenChamber 式联动）：输入解析（浏览目录 + 过滤词）、
// 列表过滤、上一级目录、目标目录状态推导。组件层（add-project-dialog）只做渲染与请求编排，
// 可测逻辑全部收敛在此。路径一律绝对形态（服务端不展开 ~，裁判在服务端）。
import type { FsBrowseEntry } from "@/lib/api";

/** 根路径输入形态：POSIX /、Windows 盘符 D:\ D:/、UNC \\server\share */
const ROOTED = /^(\/|[A-Za-z]:[\\/]|\\\\)/;

export function isRootedQuery(raw: string): boolean {
  return ROOTED.test(raw);
}

export interface BrowseQuery {
  /** 浏览目录（绝对路径，带尾分隔符） */
  dir: string;
  /** 过滤词（输入的最后一个路径段，空串 = 不过滤） */
  leaf: string;
}

/**
 * 输入 → 浏览目录 + 过滤词：
 * - 根路径输入：最后一段分隔符之前为目录、之后为过滤词（POSIX 只认 /；Windows 盘符/UNC
 *   形态把 \ 归一为 / 再切分——这类输入只可能出现在 win32 服务端）；
 * - 非根路径输入：当前目录内过滤（dir = folder，整段输入都是过滤词）。
 */
export function resolveBrowseQuery(query: string, folder: string): BrowseQuery {
  let q = query;
  // UNC 保留前导 \\（归一会把它变成 //，与 POSIX 根形态混淆）
  if (/^\\\\/.test(q)) q = "\\\\" + q.slice(2).replace(/\\/g, "/");
  else if (/^[A-Za-z]:[\\/]/.test(q)) q = q.replace(/\\/g, "/");
  const resolved = isRootedQuery(q) ? q : folder + q;
  const i = resolved.lastIndexOf("/");
  if (i < 0) return { dir: folder, leaf: resolved };
  return { dir: resolved.slice(0, i + 1), leaf: resolved.slice(i + 1) };
}

/** 路径最后一段（空 = 根） */
export function leafOf(path: string): string {
  const segs = path.split(/[\\/]/).filter(Boolean);
  return segs.length > 0 ? segs[segs.length - 1] : path;
}

/** 弹框起始目录：最近活跃项目的上级目录（活跃键由调用方按 sessionActivityKey 给出），
 *  没有项目或都没有活跃记录 → 文件系统根。打开即停在项目常待的位置，少点几层。 */
export function initialBrowseDir(activity: Array<{ project: string; lastActive: string | null }>): string {
  let best: { project: string; key: string } | null = null;
  for (const a of activity) {
    if (!a.lastActive) continue;
    if (!best || a.lastActive.localeCompare(best.key) > 0) best = { project: a.project, key: a.lastActive };
  }
  return best ? parentDir(best.project) ?? "/" : "/";
}

/** 上一级目录（带尾分隔符）；文件系统根 / Windows 盘根 / UNC 共享根无上一级 → null */
export function parentDir(dir: string): string | null {
  const trimmed = dir.replace(/[\\/]+$/, "");
  if (trimmed === "" || trimmed === "/" || /^[A-Za-z]:$/.test(trimmed)) return null;
  if (/^\\\\[^\\/]+[\\/][^\\/]+$/.test(trimmed)) return null;
  const i = trimmed.lastIndexOf("/");
  if (i < 0) return null;
  return trimmed.slice(0, i + 1);
}

/**
 * 列表过滤：过滤词前缀匹配（不分大小写）；隐藏目录仅在开关打开或过滤词以 . 开头时显示。
 * 服务端已按名称序返回，这里保持原序。
 */
export function filterEntries(entries: FsBrowseEntry[], leaf: string, showHidden: boolean): FsBrowseEntry[] {
  const f = leaf.toLowerCase();
  const includeHidden = showHidden || leaf.startsWith(".");
  return entries.filter((e) => e.name.toLowerCase().startsWith(f) && (includeHidden || !e.hidden));
}

export type TargetKind = "add" | "create" | "open" | "none";

export interface TargetState {
  kind: TargetKind;
  /** 操作目标的绝对路径（addProject 入参；服务端 create:true 时 mkdir -p） */
  path: string;
  /** 目标目录名（按钮与提示文案用） */
  name: string;
  /** 目标已是已添加项目：命中注册集合的是该真实路径（选中行的 realPath 或输入路径本身） */
  registeredPath: string | null;
}

/**
 * 目标状态推导（底部按钮与提示行的唯一真相源）：
 * - none：列表加载中，或当前目录不可读/加载失败且没有选中行（按钮禁用）；
 * - open：目标已是已添加项目（选中行按 realPath 比对；输入路径按字面比对）→ 开启会话；
 * - create：目标不存在。选中行必然存在；输入推导时：当前目录本身不存在（404）视为可建
 *   （服务端从最近存在祖先 mkdir -p），或过滤词在当前目录条目（含隐藏）里找不到；
 * - add：其余（存在且未添加）。leaf 为空 = 目标就是当前目录。
 */
export function deriveTarget(params: {
  target: string;
  /** 输入的过滤词（选中行时传空串） */
  leaf: string;
  targetRealPath: string | null;
  registered: ReadonlySet<string>;
  dirExists: boolean;
  dirEntries: FsBrowseEntry[];
  denied: boolean;
  loading: boolean;
}): TargetState {
  const { target, leaf, targetRealPath, registered, dirExists, dirEntries, denied, loading } = params;
  const name = leafOf(target);
  if (loading || denied) return { kind: "none", path: target, name, registeredPath: null };
  const registeredPath = targetRealPath !== null && registered.has(targetRealPath)
    ? targetRealPath
    : registered.has(target)
      ? target
      : null;
  if (registeredPath !== null) return { kind: "open", path: target, name, registeredPath };
  const exists = targetRealPath !== null || (dirExists && (leaf === "" || dirEntries.some((e) => e.name === leaf)));
  return { kind: exists ? "add" : "create", path: target, name, registeredPath: null };
}
