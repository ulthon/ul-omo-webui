// 分支段列表（分支体验第二轮 R2 / V2–V4，2026-12-18；第三轮对齐命令行版 P2/P4，2026-12-19）：
// 一棵可折叠的树——默认按分叉折叠成"分支段"行，展开箭头把这一段逐轮摊开（内嵌直铺
// SessionTreeList，embedded + nodeIds）。段行 = 同一 flex 行的几个兄弟按钮（不嵌套 button）：
// - 行主体（首轮 → 末轮预览 + 轮数/时间/"分出 k 支"/当前位置）= 切到这段末尾：叶段的末尾就是
//   分支终点（最新位置），分叉段的末尾是分叉节点本身（分叉之后属于子分支，各有自己的段行）
// - 「分叉点」小钮（根段没有）= 切到这段首轮之前那条，发送即从这里长新方向
// 展开记忆按会话记在 ui store（浮层与页签共享）；无分叉会话首次加载默认把唯一那段展开；
// 长段先摊最近 TAIL 条，更早的点一下再摊。搜索按首轮/末轮预览过滤，命中段自动展开、其余淡出；
// 筛选档只作用于展开后的逐轮行。打开定位到当前位置所在段。缩进封顶 3 级，预览窄栏自然纵排。
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, GitBranch } from "lucide-react";
import { useT } from "@/i18n/i18n";
import { useUiStore } from "@/stores/ui";
import type { SessionTreeNode, SessionTreePayload } from "@/lib/api";
import { buildBranchSegments, filterSegments, flattenSegments, type BranchSegment } from "./branch-segments";
import { formatTimestamp, type TreeFilterMode } from "./session-tree-rows";
import { SessionTreeList, type SessionTreeListState } from "./session-tree-list";

/** 缩进封顶（与页签/内嵌列表同口径）：最多 3 级，更深的靠"分出 k 支"徽标与展开 */
const DEPTH_CAP = 3;
/** 展开时先摊最近多少条（展开列表不虚拟化，几千节点的段一次摊开太重） */
const TAIL = 40;

export function BranchSegmentsList({
  sessionId,
  payload,
  state,
  onPickEnd,
  onPickStart,
  onPickNode,
  query = "",
  mode = "all",
}: {
  sessionId: string;
  payload: SessionTreePayload | null;
  state: SessionTreeListState;
  /** 行主体点击：切到这段末尾；已压缩段在此处出轻提示、不回调 */
  onPickEnd: (last: SessionTreeNode) => void;
  /** 「分叉点」小钮：切到这段首轮之前那条（根段没有这个小钮） */
  onPickStart: (fork: SessionTreeNode) => void;
  /** 展开后内嵌逐轮列表的节点级点击（命令行版 Enter 规则，由调用点决定意图） */
  onPickNode: (node: SessionTreeNode) => void;
  /** 按首轮/末轮预览过滤；命中段自动展开、其余淡出 */
  query?: string;
  /** 筛选档，只作用于展开后的逐轮行 */
  mode?: TreeFilterMode;
}) {
  const t = useT();
  const nodes = useMemo(() => payload?.nodes ?? [], [payload]);
  const leafId = payload?.activeLeafId ?? null;
  const unreachable = useMemo(() => payload?.unreachableIds ?? [], [payload]);
  const segments = useMemo(() => buildBranchSegments(nodes, leafId, unreachable), [nodes, leafId, unreachable]);
  const rows = useMemo(() => flattenSegments(segments), [segments]);
  const searching = query.trim().length > 0;
  const hits = useMemo(
    () => (searching ? new Set(filterSegments(rows, query).map((r) => r.segment.first.id)) : null),
    [rows, searching, query],
  );
  // 展开记忆：按会话在 ui store（浮层与页签共享）；无分叉会话首次加载默认展开唯一那段
  const expandedIds = useUiStore((s) => s.treeExpandedBySession[sessionId]);
  useEffect(() => {
    if (state !== "done" || !payload) return;
    const noFork = !nodes.some((n) => n.childCount > 1);
    useUiStore.getState().ensureTreeExpanded(sessionId, noFork ? segments.map((s) => s.first.id) : []);
  }, [state, payload, nodes, segments, sessionId]);
  // 长段「展开更早」：段内全摊开的集合（组件内 state，关浮层即回默认只摊最近 TAIL 条）
  const [showAll, setShowAll] = useState<ReadonlySet<string>>(() => new Set());
  // 打开定位到当前位置所在段（每份树数据定位一次；有搜索词时不定位）
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const locatedForRef = useRef<SessionTreePayload | null>(null);
  const leafSegId = segments.find((s) => s.hasLeaf)?.first.id ?? null;
  useEffect(() => {
    if (state !== "done" || searching || locatedForRef.current === payload || !payload) return;
    locatedForRef.current = payload;
    if (!leafSegId) return;
    const el = bodyRef.current;
    if (!el || el.clientHeight === 0) return;
    el.querySelector(`[data-segment-id="${leafSegId}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [state, searching, payload, leafSegId]);

  const timeRange = (s: BranchSegment) => {
    const a = formatTimestamp(s.startTime);
    const b = formatTimestamp(s.endTime);
    if (!a && !b) return "";
    return a === b ? a : `${a} – ${b}`;
  };
  // 已压缩（压缩剪除）的落点：不回调，只出轻提示（与树列表"已压缩"口径一致）
  const guard = (node: SessionTreeNode, blocked: boolean, pick: (n: SessionTreeNode) => void) => {
    if (blocked) {
      useUiStore.getState().showToast(t("chat.tree.compactedBlocked"));
      return;
    }
    pick(node);
  };

  return (
    <div ref={bodyRef} className="min-h-0 flex-1 overflow-y-auto p-3" data-testid="branch-segments-body">
      {state === "loading" && <p className="p-4 text-sm text-muted-foreground">{t("chat.tree.loading")}</p>}
      {state === "error" && <p className="p-4 text-sm text-muted-foreground">{t("chat.tree.loadFailed")}</p>}
      {state === "done" && rows.length === 0 && <p className="p-4 text-sm text-muted-foreground">{t("chat.tree.empty")}</p>}
      {state === "done" && searching && hits && hits.size === 0 && (
        <p className="p-4 text-sm text-muted-foreground" data-testid="branch-segments-no-match">
          {t("chat.tree.segNoMatch")}
        </p>
      )}
      {state === "done" && rows.length > 0 && !(searching && hits && hits.size === 0) && (
        <ul className="flex flex-col gap-1">
          {rows.map(({ segment, depth }) => {
            const id = segment.first.id;
            const dimmed = searching && hits ? !hits.has(id) : false;
            const open = (searching && hits?.has(id) === true) || (expandedIds?.includes(id) ?? false);
            // 任何段都能展开（单节点段展开成一行：逐轮行才是 CLI Enter 的落点，点自己消息撤回回填）
            const canExpand = segment.nodeIds.length > 0;
            const truncated = canExpand && !showAll.has(id) && segment.nodeIds.length > TAIL;
            const nodeIds = truncated ? segment.nodeIds.slice(-TAIL) : segment.nodeIds;
            return (
              <li
                key={id}
                data-testid="branch-segment"
                data-segment-id={id}
                data-depth={depth}
                style={{ marginLeft: Math.min(depth, DEPTH_CAP) * 16 }}
              >
                <div
                  className={`flex items-start gap-1 rounded-lg border transition-colors ${
                    segment.hasLeaf ? "border-primary bg-muted" : segment.onPath ? "border-primary/50 bg-muted/60" : "border-transparent"
                  } ${!segment.onPath && !segment.lastUnreachable ? "opacity-50" : ""} ${dimmed ? "opacity-40" : ""}`}
                >
                  {segment.fork && (
                    <button
                      type="button"
                      data-testid="branch-segment-start"
                      data-fork-id={segment.fork.id}
                      aria-disabled={unreachable.includes(segment.fork.id)}
                      title={`${t("chat.tree.segForkPoint")}：${segment.fork.preview || t("chat.tree.emptyPreview")}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        guard(segment.fork!, unreachable.includes(segment.fork!.id), onPickStart);
                      }}
                      className="mt-1.5 flex shrink-0 items-center gap-0.5 rounded-full border px-1.5 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                    >
                      <GitBranch className="size-3" aria-hidden />
                      {t("chat.tree.segForkPoint")}
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="branch-segment-end"
                    data-last-id={segment.last.id}
                    aria-disabled={segment.lastUnreachable}
                    // 悬停预览（IS-3）：首轮与末轮的服务端预览（160 字开头）
                    title={`${segment.first.preview || t("chat.tree.emptyPreview")}\n—\n${segment.last.preview || t("chat.tree.emptyPreview")}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      guard(segment.last, segment.lastUnreachable, onPickEnd);
                    }}
                    className={`flex min-w-0 flex-1 flex-col gap-1 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted ${
                      segment.lastUnreachable ? "cursor-not-allowed" : ""
                    }`}
                  >
                    <span className="flex flex-wrap items-start gap-x-3 gap-y-0.5">
                      <span className="min-w-[14rem] flex-1 overflow-hidden text-foreground">
                        <span className="line-clamp-2 break-words">{segment.first.preview || t("chat.tree.emptyPreview")}</span>
                      </span>
                      {segment.last.id !== segment.first.id && (
                        <span className="flex min-w-[14rem] flex-1 items-start gap-1 text-muted-foreground">
                          <span aria-hidden className="shrink-0 leading-4">
                            →
                          </span>
                          <span className="min-w-0 line-clamp-1 break-words">{segment.last.preview || t("chat.tree.emptyPreview")}</span>
                        </span>
                      )}
                    </span>
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-muted-foreground">
                      {segment.children.length > 1 && (
                        <span
                          data-testid="branch-segment-forks"
                          className="flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-full border border-primary/40 bg-muted px-1.5 py-0.5 text-primary tabular-nums"
                        >
                          <GitBranch className="size-3" aria-hidden />
                          {t("chat.tree.segForks", { n: segment.children.length })}
                        </span>
                      )}
                      <span className="shrink-0 whitespace-nowrap tabular-nums">{t("chat.tree.segTurns", { n: segment.turns })}</span>
                      {timeRange(segment) && <span className="whitespace-nowrap tabular-nums">{timeRange(segment)}</span>}
                      {segment.pendingReply && <span className="shrink-0 whitespace-nowrap">{t("chat.tree.segPending")}</span>}
                      {segment.hasLeaf && (
                        <span data-testid="branch-segment-leaf" className="shrink-0 whitespace-nowrap font-medium text-primary">
                          {t("chat.tree.leafHere")}
                        </span>
                      )}
                      {segment.onPath && !segment.hasLeaf && (
                        <span className="shrink-0 whitespace-nowrap text-primary">{t("chat.tree.currentLeaf")}</span>
                      )}
                      {segment.lastUnreachable && <span className="shrink-0 whitespace-nowrap">{t("chat.tree.compacted")}</span>}
                    </span>
                  </button>
                  {canExpand && (
                    <button
                      type="button"
                      data-testid="branch-segment-toggle"
                      aria-expanded={open}
                      aria-label={open ? t("chat.tree.segCollapse") : t("chat.tree.segExpand")}
                      onClick={(e) => {
                        e.stopPropagation();
                        useUiStore.getState().toggleTreeExpanded(sessionId, id);
                      }}
                      className="mt-1 flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted"
                    >
                      {open ? <ChevronDown className="size-4" aria-hidden /> : <ChevronRight className="size-4" aria-hidden />}
                    </button>
                  )}
                </div>
                {open && canExpand && (
                  <div className="ml-3 mt-1 border-l pl-2" data-testid="branch-segment-nodes">
                    {truncated && (
                      <button
                        type="button"
                        data-testid="branch-segment-show-earlier"
                        onClick={() => setShowAll((prev) => new Set(prev).add(id))}
                        className="my-1 rounded-md border px-2 py-0.5 text-[10px] text-muted-foreground transition-colors hover:bg-muted"
                      >
                        {t("chat.tree.segShowEarlier", { n: segment.nodeIds.length - TAIL })}
                      </button>
                    )}
                    <SessionTreeList payload={payload} state={state} onPick={onPickNode} nodeIds={nodeIds} mode={mode} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
