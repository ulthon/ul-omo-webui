// 会话树共用列表（分支体验第三批 T1，2026-12-18）：从全屏浮层抽出的扁平行派生、
// 虚拟列表/直铺、叶标记、兄弟排序、行渲染与加载/错误/空三态——浮层（modal 变体）与
// 右栏「分支」页签（panel 变体）共用；自带滚动容器（虚拟器依赖）。行为与口径与原
// 浮层内联实现一致（session-tree-overlay 既有测试不改断言）。
// 过滤（T6）：query/mode 经 filterTreeRows 作用在扁平行上；有查询词时不执行打开定位
// （定位到被滤掉的叶没有意义）。
import { useEffect, useMemo, useRef } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useT } from "@/i18n/i18n";
import { useUiStore } from "@/stores/ui";
import type { SessionTreeNode, SessionTreePayload } from "@/lib/api";
import { deriveTreeRows, filterTreeRows, type TreeFilterMode, type TreeRow } from "./session-tree-rows";

/** 虚拟列表启用门槛：扁平行数达到即走视口窗口渲染，不足则整列直铺（常见会话数十
 *  节点，直铺 DOM 更简单、测试环境（无布局、ResizeObserver 不回调）也能整列渲染） */
const VIRTUAL_MIN_ROWS = 200;

/** panel 变体缩进封顶（页签 320–384px，深分叉逐级 +16px 会挤塌内容区）：最多 3 级 */
const PANEL_DEPTH_CAP = 3;

export type SessionTreeListState = "loading" | "done" | "error";

/** 时间戳展示：无效/缺席时间戳渲染空串，不报错 */
function formatTimestamp(ts: string): string {
  if (!ts) return "";
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString();
}

export function SessionTreeList({
  payload,
  state,
  onPick,
  variant = "modal",
  query = "",
  mode = "all",
}: {
  payload: SessionTreePayload | null;
  state: SessionTreeListState;
  /** 可达节点点击（不可达节点在此处出轻提示、不回调）。传整个节点：调用点按 role 决定意图
   *  （2026-12-18 R1：树/页签点自己发的消息走 select 撤回回填，点 AI 回复走 resume 看分支） */
  onPick: (node: SessionTreeNode) => void;
  variant?: "modal" | "panel";
  /** T6 过滤：查询词（预览/角色包含，大小写不敏感）与档位 */
  query?: string;
  mode?: TreeFilterMode;
}) {
  const t = useT();
  const nodes = payload?.nodes ?? [];
  const unreachable = useMemo(() => new Set(payload?.unreachableIds ?? []), [payload]);
  const { rows: allRows, pathIds } = useMemo(() => deriveTreeRows(payload), [payload]);
  const filtering = query.trim().length > 0 || mode !== "all";
  const rows = useMemo(() => filterTreeRows(allRows, { query, mode }, pathIds), [allRows, query, mode, pathIds]);
  // 当前叶行（activeLeafId 在扁平行里的位置）：打开即定位到这里
  const leafId = payload?.activeLeafId ?? null;
  const leafIndex = useMemo(() => rows.findIndex((r) => r.node.id === leafId), [rows, leafId]);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const virtual = rows.length >= VIRTUAL_MIN_ROWS;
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
    if (state !== "done" || filtering || leafIndex < 0 || locatedForRef.current === payload) return;
    const el = bodyRef.current;
    if (!el || el.clientHeight === 0) return;
    locatedForRef.current = payload ?? null;
    if (virtual) virtualizer.scrollToIndex(leafIndex, { align: "end" });
    else el.querySelector(`[data-node-id="${leafId}"]`)?.scrollIntoView({ block: "end" });
  }, [state, filtering, leafIndex, leafId, payload, virtual, virtualizer]);

  // 行渲染（缺陷 G ① 扁平化）：预览/徽标/路径高亮/不可达口径与旧嵌套版一致
  //（视觉不变：缩进 marginLeft→paddingLeft，根行 8px 与 px-2 等宽）。当前叶行
  //（2026-12-01）边框实线 + 「当前位置」标注，与路径其余行的「当前分支」区分
  const renderButton = ({ node, depth }: TreeRow) => {
    const onPath = pathIds.has(node.id);
    const isLeaf = node.id === leafId;
    const isUnreachable = unreachable.has(node.id);
    const ts = formatTimestamp(node.timestamp);
    const indentDepth = variant === "panel" ? Math.min(depth, PANEL_DEPTH_CAP) : depth;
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
                className="shrink-0 whitespace-nowrap rounded-full bg-muted px-1.5 py-0.5 tabular-nums"
              >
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
    <div ref={bodyRef} className="min-h-0 flex-1 overflow-y-auto p-3" data-testid="session-tree-body">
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
    </div>
  );
}
