// 会话树共用列表（分支体验第三批 T1，2026-12-18）：从全屏浮层抽出的扁平行派生、
// 虚拟列表/直铺、叶标记、兄弟排序、行渲染与加载/错误/空三态——浮层（modal 变体）与
// 右栏「分支」页签（panel 变体）共用；自带滚动容器（虚拟器依赖）。行为与口径与原
// 浮层内联实现一致（session-tree-overlay 既有测试不改断言）。
// 过滤（T6）：query/mode 经 filterTreeRows 作用在扁平行上；有查询词时不执行打开定位
// （定位到被滤掉的叶没有意义）。
// 分支视图（2026-12-18 第二轮 R2）：embedded 变体 = 段行展开后的内嵌直铺列表（去滚动容器、
// 不定位、查询/档位不生效、不虚拟化）；nodeIds 范围限定只留这些节点的行（深度仍按全树）。
// 全部节点视图两处小改（V5）：当前位置之后仍有离径兄弟分支时底部固定一条提示可点（滚到
// 第一条）；分叉徽标加图标用主色。
import { useEffect, useMemo, useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { GitBranch } from "lucide-react";
import { useT } from "@/i18n/i18n";
import { useUiStore } from "@/stores/ui";
import type { SessionTreeNode, SessionTreePayload } from "@/lib/api";
import { deriveTreeRows, filterTreeRows, formatTimestamp, type TreeFilterMode, type TreeRow } from "./session-tree-rows";

/** 虚拟列表启用门槛：扁平行数达到即走视口窗口渲染，不足则整列直铺（常见会话数十
 *  节点，直铺 DOM 更简单、测试环境（无布局、ResizeObserver 不回调）也能整列渲染） */
const VIRTUAL_MIN_ROWS = 200;

/** panel/embedded 变体缩进封顶（页签 320–384px，深分叉逐级 +16px 会挤塌内容区）：最多 3 级 */
const PANEL_DEPTH_CAP = 3;

export type SessionTreeListState = "loading" | "done" | "error";

export function SessionTreeList({
  payload,
  state,
  onPick,
  variant = "modal",
  query = "",
  mode = "all",
  nodeIds,
}: {
  payload: SessionTreePayload | null;
  state: SessionTreeListState;
  /** 可达节点点击（不可达节点在此处出轻提示、不回调）。传整个节点：调用点按 role 决定意图
   *  （2026-12-18 R1：树/页签点自己发的消息走 select 撤回回填，点 AI 回复走 resume 看分支） */
  onPick: (node: SessionTreeNode) => void;
  /** modal = 全屏浮层；panel = 右栏页签（缩进封顶）；embedded = 分支视图段行展开后的内嵌直铺 */
  variant?: "modal" | "panel" | "embedded";
  /** T6 过滤：查询词（预览/角色包含，大小写不敏感）与档位；embedded 下一律不生效 */
  query?: string;
  mode?: TreeFilterMode;
  /** 范围限定（embedded）：只渲染这些节点的行 */
  nodeIds?: string[];
}) {
  const t = useT();
  const nodes = payload?.nodes ?? [];
  const unreachable = useMemo(() => new Set(payload?.unreachableIds ?? []), [payload]);
  const { rows: allRows, pathIds } = useMemo(() => deriveTreeRows(payload), [payload]);
  const scope = useMemo(() => (nodeIds ? new Set(nodeIds) : null), [nodeIds]);
  const scopedRows = useMemo(() => (scope ? allRows.filter((r) => scope.has(r.node.id)) : allRows), [allRows, scope]);
  const filtering = variant !== "embedded" && (query.trim().length > 0 || mode !== "all");
  const rows = useMemo(
    () => filterTreeRows(scopedRows, { query: filtering ? query : "", mode: filtering ? mode : "all" }, pathIds),
    [scopedRows, filtering, query, mode, pathIds],
  );
  // 当前叶行（activeLeafId 在扁平行里的位置）：打开即定位到这里
  const leafId = payload?.activeLeafId ?? null;
  const leafIndex = useMemo(() => rows.findIndex((r) => r.node.id === leafId), [rows, leafId]);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const virtual = variant !== "embedded" && rows.length >= VIRTUAL_MIN_ROWS;
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => bodyRef.current,
    estimateSize: () => 48,
    overscan: 8,
  });
  // 打开即定位到当前叶：每次拿到新树数据做一次（压缩重拉后重定位），同一份数据的
  // 重渲染不抢滚动位；过滤态不定位。未布局（高度 0）时无可滚，跳过。虚拟路径
  // scrollToIndex 自带测量后重对齐；直铺路径按行元素对齐底边
  const locatedForRef = useRef<SessionTreePayload | null>(null);
  useEffect(() => {
    if (variant === "embedded" || state !== "done" || filtering || leafIndex < 0 || locatedForRef.current === payload) return;
    const el = bodyRef.current;
    if (!el || el.clientHeight === 0) return;
    locatedForRef.current = payload ?? null;
    if (virtual) virtualizer.scrollToIndex(leafIndex, { align: "end" });
    else el.querySelector(`[data-node-id="${leafId}"]`)?.scrollIntoView({ block: "end" });
  }, [variant, state, filtering, leafIndex, leafId, payload, virtual, virtualizer]);

  // V5：当前位置之后（扁平行序里叶行之后）还挂着几条离径兄弟分支——当前路径节点的直接
  // 子节点、不在路径上；兄弟按路径优先排序后它们必然排在叶行之后。底部固定提示可点
  const moreBelow = useMemo(() => {
    if (variant === "embedded" || leafIndex < 0) return { count: 0, firstIndex: -1 };
    let count = 0;
    let firstIndex = -1;
    rows.forEach((r, i) => {
      if (i <= leafIndex) return;
      const pid = r.node.parentId;
      if (typeof pid === "string" && pathIds.has(pid) && !pathIds.has(r.node.id)) {
        count += 1;
        if (firstIndex < 0) firstIndex = i;
      }
    });
    return { count, firstIndex };
  }, [variant, leafIndex, rows, pathIds]);
  const scrollToMany = () => {
    const idx = moreBelow.firstIndex;
    if (idx < 0) return;
    if (virtual) virtualizer.scrollToIndex(idx, { align: "start" });
    else bodyRef.current?.querySelector(`[data-node-id="${rows[idx].node.id}"]`)?.scrollIntoView({ block: "start" });
  };

  // 行渲染（缺陷 G ① 扁平化）：预览/徽标/路径高亮/不可达口径与旧嵌套版一致
  //（视觉不变：缩进 marginLeft→paddingLeft，根行 8px 与 px-2 等宽）。当前叶行
  //（2026-12-01）边框实线 + 「当前位置」标注，与路径其余行的「当前分支」区分
  const renderButton = ({ node, depth }: TreeRow) => {
    const onPath = pathIds.has(node.id);
    const isLeaf = node.id === leafId;
    const isUnreachable = unreachable.has(node.id);
    const ts = formatTimestamp(node.timestamp);
    const indentDepth = variant !== "modal" ? Math.min(depth, PANEL_DEPTH_CAP) : depth;
    return (
      <button
        type="button"
        aria-disabled={isUnreachable}
        onClick={(e) => {
          // stopPropagation：切叶关闭不走遮罩关闭通道（防双重 onClose）
          e.stopPropagation();
          // 不可达（压缩剪除）点击出轻提示（task-10 缺陷 E-2：不再静默吞——
          // 禁用按钮的事件穿透只关浮层零反馈）；仍不导航不关浮层（F14 禁切不变）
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

  // 有底部提示时给滚动体留出等高的底 padding：打开定位（叶行对齐底边）与提示不重叠
  const bodyClass = variant === "embedded" ? "min-w-0 py-1" : `min-h-0 flex-1 overflow-y-auto p-3${moreBelow.count > 0 ? " pb-12" : ""}`;
  return (
    <div ref={bodyRef} className={bodyClass} data-testid="session-tree-body">
      {state === "loading" && <p className="p-4 text-sm text-muted-foreground">{t("chat.tree.loading")}</p>}
      {state === "error" && <p className="p-4 text-sm text-muted-foreground">{t("chat.tree.loadFailed")}</p>}
      {state === "done" && nodes.length === 0 && (
        <p className="p-4 text-sm text-muted-foreground">{t("chat.tree.empty")}</p>
      )}
      {state === "done" && nodes.length > 0 && rows.length === 0 && (
        <p className="p-4 text-sm text-muted-foreground">{t("chat.tree.noMatch")}</p>
      )}
      {state === "done" && rows.length > 0 && !virtual && (
        <ul className="flex flex-col gap-1">
          {rows.map((row) => (
            <li key={row.node.id} data-testid="session-tree-node" data-node-id={row.node.id}>
              {renderButton(row)}
            </li>
          ))}
        </ul>
      )}
      {state === "done" && rows.length > 0 && virtual && (
        <ul className="relative m-0 flex w-full flex-col p-0" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((vi) => {
            const row = rows[vi.index];
            if (!row) return null;
            return (
              <li
                key={row.node.id}
                data-testid="session-tree-node"
                data-node-id={row.node.id}
                data-index={vi.index}
                ref={virtualizer.measureElement}
                className="absolute left-0 w-full pb-1"
                style={{ transform: `translateY(${vi.start}px)` }}
              >
                {renderButton(row)}
              </li>
            );
          })}
        </ul>
      )}
      {moreBelow.count > 0 && (
        <div className="sticky bottom-0 flex items-center gap-2 border-t bg-background/95 px-3 py-2 text-xs text-muted-foreground backdrop-blur">
          <GitBranch className="size-3.5 shrink-0 text-primary" aria-hidden />
          <span className="min-w-0 flex-1 truncate">{t("chat.tree.moreBranchesBelow", { n: moreBelow.count })}</span>
          <button
            type="button"
            data-testid="session-tree-more-branches"
            onClick={scrollToMany}
            className="shrink-0 rounded-md border border-primary/40 px-2 py-0.5 text-primary transition-colors hover:bg-muted"
          >
            {t("chat.tree.moreBranchesView")}
          </button>
        </div>
      )}
    </div>
  );
}
