// 段内逐轮列表（分支体验第二轮 R2 的 embedded 变体，2026-12-18；第三轮模式合一后只剩这一形态，
// 2026-12-19）：分支段行展开后在段行下方内嵌直铺的逐轮节点列表——去滚动容器、不定位、不虚拟化
// （长段由 BranchSegmentsList 先摊最近 N 条）、筛选档生效、查询词不生效（搜索作用于段行）。
// 行渲染口径与原全部节点视图一致：预览/徽标/路径高亮/不可达；缩进封顶 3 级；当前叶行边框实线 +
// 「当前位置」，路径其余行「当前分支」；分叉徽标带图标用主色。不可达（压缩剪除）点击出轻提示
// 不回调。数据口径：服务端 projectMessageTree 已重链 parentId 与重计 childCount。
import { useMemo } from "react";
import { GitBranch } from "lucide-react";
import { useT } from "@/i18n/i18n";
import { useUiStore } from "@/stores/ui";
import type { SessionTreeNode, SessionTreePayload } from "@/lib/api";
import { deriveTreeRows, filterTreeRows, formatTimestamp, type TreeFilterMode, type TreeRow } from "./session-tree-rows";

/** 缩进封顶（320–384px 栏宽，深分叉逐级 +16px 会挤塌内容区）：最多 3 级 */
const DEPTH_CAP = 3;

export type SessionTreeListState = "loading" | "done" | "error";

export function SessionTreeList({
  payload,
  state,
  onPick,
  nodeIds,
  mode = "all",
}: {
  payload: SessionTreePayload | null;
  state: SessionTreeListState;
  /** 可达节点点击（不可达节点在此处出轻提示、不回调）。传整个节点：调用点按 CLI Enter 规则决定意图
   *  （点自己消息撤回回填、点助手条目停该条） */
  onPick: (node: SessionTreeNode) => void;
  /** 范围限定：只渲染这些节点的行（深度与路径高亮仍按全树算） */
  nodeIds?: string[];
  /** 筛选档：不含工具 / 只看用户消息 / 只看当前路径 */
  mode?: TreeFilterMode;
}) {
  const t = useT();
  const unreachable = useMemo(() => new Set(payload?.unreachableIds ?? []), [payload]);
  const { rows: allRows, pathIds } = useMemo(() => deriveTreeRows(payload), [payload]);
  const scope = useMemo(() => (nodeIds ? new Set(nodeIds) : null), [nodeIds]);
  const scopedRows = useMemo(() => (scope ? allRows.filter((r) => scope.has(r.node.id)) : allRows), [allRows, scope]);
  const rows = useMemo(() => filterTreeRows(scopedRows, { query: "", mode }, pathIds), [scopedRows, mode, pathIds]);

  // 行渲染（缺陷 G ① 扁平化）：预览/徽标/路径高亮/不可达口径与原嵌套版一致（缩进 paddingLeft，
  // 根行 8px 与 px-2 等宽）。当前叶行边框实线 + 「当前位置」标注，与路径其余行的「当前分支」区分
  const renderButton = ({ node, depth }: TreeRow) => {
    const onPath = pathIds.has(node.id);
    const isLeaf = node.id === payload?.activeLeafId;
    const isUnreachable = unreachable.has(node.id);
    const ts = formatTimestamp(node.timestamp);
    const indentDepth = Math.min(depth, DEPTH_CAP);
    return (
      <button
        type="button"
        aria-disabled={isUnreachable}
        onClick={(e) => {
          // stopPropagation：切叶关闭不走遮罩关闭通道（防双重 onClose）
          e.stopPropagation();
          // 不可达（压缩剪除）点击出轻提示（task-10 缺陷 E-2：不再静默吞）；仍不导航不关浮层
          if (isUnreachable) {
            useUiStore.getState().showToast(t("chat.tree.compactedBlocked"));
            return;
          }
          onPick(node);
        }}
        className={`flex w-full items-start gap-2 rounded-lg border px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted ${
          isLeaf ? "border-primary bg-muted" : onPath ? "border-primary/50 bg-muted/60" : "border-transparent"
        } ${!onPath && !isUnreachable ? "opacity-50" : ""} ${
          isUnreachable ? "cursor-not-allowed opacity-40" : ""
        }`}
        style={{ paddingLeft: 8 + indentDepth * 16 }}
      >
        <span className="shrink-0 rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
          {node.role}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block line-clamp-2 break-words text-foreground">
            {node.preview || t("chat.tree.emptyPreview")}
          </span>
          <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-muted-foreground">
            {ts && <span className="whitespace-nowrap tabular-nums">{ts}</span>}
            {node.childCount > 1 && (
              <span
                data-testid="session-tree-branch-count"
                className="flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-full border border-primary/40 bg-muted px-1.5 py-0.5 text-primary tabular-nums"
              >
                <GitBranch className="size-3" aria-hidden />
                {t("chat.tree.branchCount", { n: node.childCount })}
              </span>
            )}
            {isLeaf && <span className="shrink-0 whitespace-nowrap font-medium text-primary">{t("chat.tree.leafHere")}</span>}
            {onPath && !isLeaf && <span className="shrink-0 whitespace-nowrap text-primary">{t("chat.tree.currentLeaf")}</span>}
            {isUnreachable && <span className="shrink-0 whitespace-nowrap">{t("chat.tree.compacted")}</span>}
          </span>
        </span>
      </button>
    );
  };

  return (
    <div className="min-w-0 py-1" data-testid="session-tree-body">
      {state === "loading" && <p className="p-4 text-sm text-muted-foreground">{t("chat.tree.loading")}</p>}
      {state === "error" && <p className="p-4 text-sm text-muted-foreground">{t("chat.tree.loadFailed")}</p>}
      {state === "done" && rows.length === 0 && <p className="px-2 py-1 text-xs text-muted-foreground">{t("chat.tree.noMatch")}</p>}
      {state === "done" && rows.length > 0 && (
        <ul className="flex flex-col gap-1">
          {rows.map((row) => (
            <li key={row.node.id} data-testid="session-tree-node" data-node-id={row.node.id}>
              {renderButton(row)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
