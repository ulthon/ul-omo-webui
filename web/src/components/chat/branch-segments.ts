// 分支视图折叠（分支体验第二轮 R2 / V1，2026-12-18）：把会话树按分叉折叠成"分支段"。
// 一段 = 从某个起点（根或分叉点的某个子节点）沿单子链走到链尾或分叉点为止的节点序列；
// 分叉点本身是父段的末节点，它的每个子节点各起一段。段行只展示首轮/末轮预览、轮数、
// 时间范围、子分支数、是否当前路径与当前位置是否在段内——有分叉的会话首屏就能看出
// 树的形状，行数等于分叉数加一段，不再是几千行平铺。
// 数据口径：服务端 projectMessageTree 已做 parentId 重链与 childCount 重计，这里直接用
// parentId 建树，不再做 effectiveParentId 归一（审查核实）；timestamp 可为空串需容空。
import type { SessionTreeNode } from "@/lib/api";
import { groupByParent, pathIdsOf } from "./session-tree-rows";

export interface BranchSegment {
  /** 段内节点 id（路径序：靠根在前） */
  nodeIds: string[];
  /** 首轮（段内第一个节点）与末轮（段内最后一个节点） */
  first: SessionTreeNode;
  last: SessionTreeNode;
  /** 轮数：段内 user 消息数（一问一答算一轮） */
  turns: number;
  /** 末轮是 user 消息且无回复（刚"从此处分支"还没发，或回复被剪除） */
  pendingReply: boolean;
  startTime: string;
  endTime: string;
  /** 段末（分叉点）分出的子段，当前路径优先、其余保持服务端序 */
  children: BranchSegment[];
  /** 段在当前路径上（activeLeaf 的祖先链经过本段） */
  onPath: boolean;
  /** 当前位置（叶）在本段 */
  hasLeaf: boolean;
  /** 末轮节点被压缩剪除：不可切（与树浮层"已压缩"口径一致） */
  lastUnreachable: boolean;
  /** 分叉点：本段首轮的父节点（根段为 null）——段行"分叉点"小钮的落点，发送即从这里长新方向。
   *  段行主体的落点始终是 last：叶段的 last 就是分支终点；分叉段的 last 是分叉节点本身
   *  （分叉之后属于子分支，各有自己的段行），不另解析"子树最深"（那在多条子分支间是任意的） */
  fork: SessionTreeNode | null;
}

/** 渲染用扁平行：嵌套段按先序展平，depth 只在真分叉处 +1（与树列表单链不缩进同口径） */
export interface SegmentRow {
  segment: BranchSegment;
  depth: number;
}

/**
 * 折叠：每个节点的子数由 parentId 分组得出（孤儿/悬空 parent 挂根，与树列表同口径，
 * groupByParent/pathIdsOf 复用）；单子链一直走到链尾或分叉点；分叉点的子节点各起一段并递归。
 */
export function buildBranchSegments(
  nodes: SessionTreeNode[],
  activeLeafId: string | null,
  unreachableIds: ReadonlyArray<string> = [],
): BranchSegment[] {
  const groups = groupByParent(nodes);
  const path = pathIdsOf(nodes, activeLeafId);
  const unreachable = new Set(unreachableIds);
  const byId = new Map<string, SessionTreeNode>();
  for (const n of nodes) byId.set(n.id, n);

  const walk = (start: SessionTreeNode): BranchSegment => {
    const nodeIds: string[] = [];
    let turns = 0;
    let cur: SessionTreeNode = start;
    // 沿单子链前进：子数 0 → 链尾；子数 ≥2 → 分叉点，cur 留在本段末尾，子节点各起一段
    for (;;) {
      nodeIds.push(cur.id);
      if (cur.role === "user") turns += 1;
      const kids = groups.get(cur.id) ?? [];
      if (kids.length !== 1) break;
      cur = kids[0];
    }
    const kids = groups.get(cur.id) ?? [];
    const ordered = kids.length > 1 ? [...kids.filter((k) => path.has(k.id)), ...kids.filter((k) => !path.has(k.id))] : kids;
    const children = ordered.map(walk);
    const first = start;
    const last = cur;
    return {
      nodeIds,
      first,
      last,
      turns,
      pendingReply: last.role === "user" && kids.length === 0,
      startTime: first.timestamp ?? "",
      endTime: last.timestamp ?? "",
      children,
      onPath: nodeIds.some((id) => path.has(id)),
      hasLeaf: activeLeafId !== null && nodeIds.includes(activeLeafId),
      lastUnreachable: unreachable.has(last.id),
      fork: typeof first.parentId === "string" ? (byId.get(first.parentId) ?? null) : null,
    };
  };

  const roots = groups.get(null) ?? [];
  const orderedRoots = roots.length > 1 ? [...roots.filter((r) => path.has(r.id)), ...roots.filter((r) => !path.has(r.id))] : roots;
  return orderedRoots.map(walk);
}

/** 段树先序展平成渲染行：深度只在真分叉处 +1（段要么无子段要么 ≥2 个子段，单链不分段，
 *  所以子段恒比父段深一级就是分叉口径） */
export function flattenSegments(segments: BranchSegment[]): SegmentRow[] {
  const out: SegmentRow[] = [];
  const walk = (list: BranchSegment[], depth: number) => {
    list.forEach((segment) => {
      out.push({ segment, depth });
      walk(segment.children, depth + 1);
    });
  };
  walk(segments, 0);
  return out;
}

/** 过滤：首轮或分支终点预览包含查询词（大小写不敏感）；空查询全部保留 */
export function filterSegments(rows: SegmentRow[], query: string): SegmentRow[] {
  const q = query.trim().toLowerCase();
  if (!q) return rows;
  return rows.filter(({ segment }) => {
    const hay = `${segment.first.preview ?? ""}\n${segment.last.preview ?? ""}`.toLowerCase();
    return hay.includes(q);
  });
}
