// 分支段列表（分支体验第二轮 R2 / V2–V4，2026-12-18）：把树折叠成"分支段"行——首轮/末轮预览、
// 轮数、时间范围、"分出 k 支"徽标、当前路径/当前位置/已压缩/待发送标记；行主体与展开箭头是
// 同一 flex 行里的两个兄弟按钮（不嵌套 button，沿树列表缺陷 G 模式）。点段行 = 切到该段
// 末尾（onPick(last)，调用点走 switchSibling raw resume，V3）；展开 = 段行下方内嵌直铺
// SessionTreeList（embedded + nodeIds），节点级点击规则不变（点自己消息撤回回填、点回复
// 看分支）。搜索（V4）：按首轮/末轮预览过滤，命中段自动展开、其余淡出。首轮/末轮预览
// 桌面并排（min-w 14rem + flex-wrap），390px 与右栏窄栏自然纵排；缩进封顶与页签同口径。
import { useMemo, useState } from "react";
import { ChevronDown, ChevronRight, GitBranch } from "lucide-react";
import { useT } from "@/i18n/i18n";
import { useUiStore } from "@/stores/ui";
import type { SessionTreeNode, SessionTreePayload } from "@/lib/api";
import { buildBranchSegments, filterSegments, flattenSegments, type BranchSegment } from "./branch-segments";
import { formatTimestamp } from "./session-tree-rows";
import { SessionTreeList, type SessionTreeListState } from "./session-tree-list";

/** 缩进封顶（与页签/内嵌列表同口径）：最多 3 级，更深的靠"分出 k 支"徽标与展开 */
const DEPTH_CAP = 3;

export function BranchSegmentsList({
  payload,
  state,
  onPick,
  onPickNode,
  query = "",
}: {
  payload: SessionTreePayload | null;
  state: SessionTreeListState;
  /** 段行点击：切到该段末尾（last 节点）；已压缩段在此处出轻提示、不回调 */
  onPick: (last: SessionTreeNode) => void;
  /** 展开后内嵌逐轮列表的节点级点击（规则与树列表一致，由调用点按 role 决定意图） */
  onPickNode: (node: SessionTreeNode) => void;
  /** 按首轮/末轮预览过滤；命中段自动展开、其余淡出 */
  query?: string;
}) {
  const t = useT();
  const nodes = useMemo(() => payload?.nodes ?? [], [payload]);
  const leafId = payload?.activeLeafId ?? null;
  const unreachable = useMemo(() => payload?.unreachableIds ?? [], [payload]);
  const rows = useMemo(() => flattenSegments(buildBranchSegments(nodes, leafId, unreachable)), [nodes, leafId, unreachable]);
  const searching = query.trim().length > 0;
  const hits = useMemo(
    () => (searching ? new Set(filterSegments(rows, query).map((r) => r.segment.first.id)) : null),
    [rows, searching, query],
  );
  // 手动展开集（按段首轮 id）；有搜索词时命中的段自动展开（与手动集取并集）
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const timeRange = (s: BranchSegment) => {
    const a = formatTimestamp(s.startTime);
    const b = formatTimestamp(s.endTime);
    if (!a && !b) return "";
    return a === b ? a : `${a} – ${b}`;
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-3" data-testid="branch-segments-body">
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
            const open = (searching && hits?.has(id) === true) || expanded.has(id);
            const canExpand = segment.nodeIds.length > 1;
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
                  <button
                    type="button"
                    data-testid="branch-segment-pick"
                    data-last-id={segment.last.id}
                    aria-disabled={segment.lastUnreachable}
                    // 悬停预览（IS-3）：首轮与末轮的服务端预览（160 字开头）
                    title={`${segment.first.preview || t("chat.tree.emptyPreview")}\n—\n${segment.last.preview || t("chat.tree.emptyPreview")}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (segment.lastUnreachable) {
                        useUiStore.getState().showToast(t("chat.tree.compactedBlocked"));
                        return;
                      }
                      onPick(segment.last);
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
                        toggle(id);
                      }}
                      className="mt-1 flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted"
                    >
                      {open ? <ChevronDown className="size-4" aria-hidden /> : <ChevronRight className="size-4" aria-hidden />}
                    </button>
                  )}
                </div>
                {open && canExpand && (
                  <div className="ml-3 mt-1 border-l pl-2" data-testid="branch-segment-nodes">
                    <SessionTreeList payload={payload} state={state} onPick={onPickNode} variant="embedded" nodeIds={segment.nodeIds} />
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
