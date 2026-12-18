// 消息流内 ‹n/m› 分支切换器（session-branching todo 5，IS-3）：路径上有多条兄弟的
// 条目在气泡下缘显示 ‹k/n›，左右箭头切到前/后一个兄弟。数据（SiblingPosition）由
// chat-view 从已加载窗口内的 entries 一次派生（deriveSiblingPositions）后逐层下传，本组件
// 不读 store、不发网络——切换动作只经 onSwitchSibling 回调交叶切换编排（todo 6
// 的 switchLeaf/navigateAndRefresh 接线位）。
// 分支体验第三批 T4（2026-12-18）：悬停（桌面）/ 长按（触控）箭头预览相邻兄弟的内容
// （文本 160 字 + 时间，SiblingPosition.prevPreview/nextPreview 由 chat-view 随序位一次
// 派生、数据源是树缓存）——翻之前知道翻过去是什么。预览经 anchored-panel（仓库无
// tooltip 组件；窄视口 <640px 走其 bottom sheet 档）。树未加载时序位无预览字段：不渲染
// 预览，首次悬停经 onNeedPreview 触发加载（chat-view 注入 loadTree）。长按后紧随的
// click 不再切换（suppress），touchmove / 滚动取消长按。
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useRef, useState, type PointerEvent as ReactPointerEvent, type MouseEvent as ReactMouseEvent } from "react";
import { useT } from "@/i18n/i18n";
import { AnchoredPanel } from "@/components/ui/anchored-panel";
import type { SiblingPosition, SiblingPreview } from "./branch-path-data";

/** 触控长按阈值（ms）：与移动端长按习惯一致 */
const LONG_PRESS_MS = 450;

export function BranchPager({
  position,
  disabled,
  onSwitchSibling,
  onNeedPreview,
  onViewAll,
}: {
  position: SiblingPosition | null;
  disabled?: boolean;
  onSwitchSibling?: (entryId: string) => void;
  /** 预览数据缺席时（树未加载）首次悬停/长按触发加载（chat-view 注入 loadTree） */
  onNeedPreview?: () => void;
  /** T5：「查看全部分支」入口（分叉点旁）：桌面切右栏分支页签、手机开浮层，由 chat-view 按档分流 */
  onViewAll?: () => void;
}) {
  const t = useT();
  const [preview, setPreview] = useState<{ side: "prev" | "next"; anchor: HTMLButtonElement; data: SiblingPreview } | null>(null);
  // 树未加载时的首次悬停/长按：记下意图，数据随缓存到达后自动弹出（用户不用再悬第二次）。
  // 渲染期派生（不走 effect）：pending 侧的预览字段一到即视同已打开
  const [pending, setPending] = useState<{ side: "prev" | "next"; anchor: HTMLButtonElement } | null>(null);
  const longPressRef = useRef<{ timer: ReturnType<typeof setTimeout>; fired: boolean } | null>(null);
  const suppressClickRef = useRef(false);
  const cancelLongPress = () => {
    if (longPressRef.current?.timer) clearTimeout(longPressRef.current.timer);
    longPressRef.current = null;
  };
  if (!position || position.count < 2) return null;
  const { index, count, prevId, nextId } = position;
  const lockedProps = disabled === true ? { "aria-disabled": true } : {};
  const arrowClass =
    "flex h-11 w-11 items-center justify-center rounded-md transition-colors hover:bg-muted disabled:pointer-events-none disabled:opacity-40 aria-disabled:opacity-40";
  const show = (side: "prev" | "next", anchor: HTMLButtonElement) => {
    const data = side === "prev" ? position.prevPreview : position.nextPreview;
    if (!data) {
      setPending({ side, anchor });
      onNeedPreview?.();
      return;
    }
    setPreview({ side, anchor, data });
  };
  const hoverProps = (side: "prev" | "next", has: boolean) =>
    has
      ? {
          onMouseEnter: (e: ReactMouseEvent<HTMLButtonElement>) => show(side, e.currentTarget),
          onMouseLeave: () => {
            setPreview(null);
            setPending(null);
          },
        }
      : {};
  const pressProps = (side: "prev" | "next", has: boolean) =>
    has
      ? {
          onPointerDown: (e: ReactPointerEvent<HTMLButtonElement>) => {
            if (e.pointerType !== "touch") return;
            suppressClickRef.current = false;
            const anchor = e.currentTarget;
            const timer = setTimeout(() => {
              if (longPressRef.current) longPressRef.current.fired = true;
              suppressClickRef.current = true;
              show(side, anchor);
            }, LONG_PRESS_MS);
            longPressRef.current = { timer, fired: false };
          },
          onPointerUp: cancelLongPress,
          onPointerCancel: cancelLongPress,
          onPointerLeave: cancelLongPress,
          onTouchMove: cancelLongPress,
          onWheel: cancelLongPress,
        }
      : {};
  const guardedSwitch = (id: string) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    onSwitchSibling?.(id);
  };
  // 实际展示的预览：已点亮的，或 pending 侧数据已到的（首次悬停后自动弹出）
  const pendingData = pending ? (pending.side === "prev" ? position.prevPreview : position.nextPreview) : undefined;
  const shown: { side: "prev" | "next"; anchor: HTMLButtonElement; data: SiblingPreview } | null =
    preview ?? (pending && pendingData ? { ...pending, data: pendingData } : null);
  const label = shown ? t(shown.side === "prev" ? "chat.tree.previewPrev" : "chat.tree.previewNext") : "";
  const previewTs = shown?.data.timestamp ? new Date(shown.data.timestamp) : null;
  return (
    <div
      data-testid="branch-pager"
      role="group"
      aria-label={t("chat.branch.switchToSibling")}
      className="inline-flex items-center gap-0.5 rounded-lg border bg-muted/40 px-1 py-0.5 text-xs text-muted-foreground"
    >
      <button
        type="button"
        data-testid="branch-pager-prev"
        aria-label={t("chat.branch.prevSibling")}
        disabled={prevId === null}
        {...lockedProps}
        onClick={() => {
          if (prevId !== null) guardedSwitch(prevId);
        }}
        {...hoverProps("prev", prevId !== null)}
        {...pressProps("prev", prevId !== null)}
        className={arrowClass}
      >
        <ChevronLeft className="size-4" aria-hidden />
      </button>
      <span data-testid="branch-pager-position" aria-live="polite" className="min-w-8 select-none text-center tabular-nums">
        {index + 1}/{count}
      </span>
      <button
        type="button"
        data-testid="branch-pager-next"
        aria-label={t("chat.branch.nextSibling")}
        disabled={nextId === null}
        {...lockedProps}
        onClick={() => {
          if (nextId !== null) guardedSwitch(nextId);
        }}
        {...hoverProps("next", nextId !== null)}
        {...pressProps("next", nextId !== null)}
        className={arrowClass}
      >
        <ChevronRight className="size-4" aria-hidden />
      </button>
      {onViewAll && (
        <button
          type="button"
          data-testid="branch-pager-view-all"
          data-track="branch.viewAll"
          onClick={(e) => {
            e.stopPropagation();
            onViewAll();
          }}
          className="ml-1 h-11 rounded-md px-2 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground lg:h-8 lg:text-xs"
        >
          {t("chat.tree.viewAll")}
        </button>
      )}
      <AnchoredPanel
        anchor={shown?.anchor ?? null}
        open={shown !== null}
        onClose={() => {
          setPreview(null);
          setPending(null);
        }}
        data-testid="branch-pager-preview"
        className="w-72 max-w-[calc(100vw-16px)] rounded-lg border bg-popover p-3 text-popover-foreground shadow-md"
        maxHeight={160}
      >
        {shown && (
          <div className="flex flex-col gap-1 text-xs">
            <span className="text-[10px] uppercase tracking-wide text-muted-foreground">
              {label}
              {shown.data.role ? ` · ${shown.data.role}` : ""}
            </span>
            <span className="line-clamp-4 break-words">{shown.data.text || t("chat.tree.emptyPreview")}</span>
            {previewTs && !Number.isNaN(previewTs.getTime()) && (
              <span className="text-[10px] tabular-nums text-muted-foreground">{previewTs.toLocaleString()}</span>
            )}
          </div>
        )}
      </AnchoredPanel>
    </div>
  );
}
