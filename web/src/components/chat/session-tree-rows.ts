// 会话树扁平行派生与过滤（分支体验第三批 T1/T6，2026-12-18）：纯函数，浮层与右栏
// 「分支」页签共用；口径与原 session-tree-overlay 内联实现一致（行为零变化）。
import type { SessionTreeNode, SessionTreePayload } from "@/lib/api";

/** 扁平行：节点 + 展示深度（深度只在真分叉处 +1，单链不缩进） */
export interface TreeRow {
  node: SessionTreeNode;
  depth: number;
}

/** 时间戳展示：无效/缺席时间戳渲染空串，不报错（树列表与分支段行共用） */
export function formatTimestamp(ts: string): string {
  if (!ts) return "";
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
}

/** 扁平节点列表 → parentId 分组（孤儿/悬空 parentId 兜底挂根，绝不让节点消失：
 *  malformed 防护——空树/缺 activeLeafId 渲染空态提示，不白屏） */
export function groupByParent(nodes: SessionTreeNode[]): Map<string | null, SessionTreeNode[]> {
  const ids = new Set(nodes.map((n) => n.id));
  const groups = new Map<string | null, SessionTreeNode[]>();
  for (const node of nodes) {
    const key = typeof node.parentId === "string" && ids.has(node.parentId) ? node.parentId : null;
    const bucket = groups.get(key);
    if (bucket) bucket.push(node);
    else groups.set(key, [node]);
  }
  return groups;
}

/** 当前路径 id 集：从 activeLeafId 沿 parentId 回溯到根（visited 防环） */
export function pathIdsOf(nodes: SessionTreeNode[], activeLeafId: string | null): Set<string> {
  const path = new Set<string>();
  if (!activeLeafId) return path;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  let cur: SessionTreeNode | undefined = byId.get(activeLeafId);
  while (cur && !path.has(cur.id)) {
    path.add(cur.id);
    const pid = typeof cur.parentId === "string" ? cur.parentId : null;
    cur = pid ? byId.get(pid) : undefined;
  }
  return path;
}

/** 扁平行（缺陷 G ①）：DFS 先序展平，每行只含自身按钮——按钮 w-full 撑满整行命中盒。
 *  单链不缩进（2026-11-18）：深度只在真分叉（子数>1）处 +1。分叉点排序（2026-12-01）：
 *  含当前叶的兄弟排前（CLI 同款），当前路径自上而下连续可读，离径分支紧随其后。 */
export function deriveTreeRows(
  payload: Pick<SessionTreePayload, "nodes" | "activeLeafId"> | null | undefined,
): { rows: TreeRow[]; pathIds: Set<string> } {
  const nodes = payload?.nodes ?? [];
  const pathIds = pathIdsOf(nodes, payload?.activeLeafId ?? null);
  const groups = groupByParent(nodes);
  const rows: TreeRow[] = [];
  const walk = (list: SessionTreeNode[], depth: number) => {
    const ordered =
      list.length > 1 ? [...list.filter((n) => pathIds.has(n.id)), ...list.filter((n) => !pathIds.has(n.id))] : list;
    for (const n of ordered) {
      rows.push({ node: n, depth });
      const kids = groups.get(n.id) ?? [];
      if (kids.length > 0) walk(kids, kids.length > 1 ? depth + 1 : depth);
    }
  };
  walk(groups.get(null) ?? [], 0);
  return { rows, pathIds };
}

/** 浮层过滤档（T6 口径：树只下发 message 条目，只做三档） */
/** 筛选档：all 全部；noTools 不含工具结果（命令行版 /tree 的 no-tools 档，2026-12-19 对齐）；
 *  user 只看用户消息；path 只看当前路径（网页保留） */
export type TreeFilterMode = "all" | "noTools" | "user" | "path";

/** 筛选档循环顺序（命令行版 Ctrl+O 同款循环；网页缺 labeled-only） */
export const TREE_FILTER_ORDER: TreeFilterMode[] = ["all", "noTools", "user", "path"];

/** 按预览文本/角色即时过滤：大小写不敏感的包含匹配；mode 叠加在文本匹配之上。
 *  空查询 + all 原样返回（引用不变）。 */
export function filterTreeRows(
  rows: TreeRow[],
  opts: { query: string; mode: TreeFilterMode },
  pathIds: Set<string>,
): TreeRow[] {
  const q = opts.query.trim().toLowerCase();
  if (!q && opts.mode === "all") return rows;
  return rows.filter(({ node }) => {
    if (opts.mode === "noTools" && node.role === "toolResult") return false;
    if (opts.mode === "user" && node.role !== "user") return false;
    if (opts.mode === "path" && !pathIds.has(node.id)) return false;
    if (!q) return true;
    return (node.preview ?? "").toLowerCase().includes(q) || (node.role ?? "").toLowerCase().includes(q);
  });
}
