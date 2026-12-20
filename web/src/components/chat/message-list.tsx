// 虚拟化消息列表（todo 16）：TanStack Virtual 动态测量（measureElement + ResizeObserver），
// 长会话手机端只挂载可视区。自动跟随不经 React：直接订阅 store，在底部时 rAF 跟随滚动；
// 用户上滚即暂停跟随并浮出"回到底部"。在底部判定与恢复定位均按消息锚点（#26）：锚点=
// 流内最新条目 key（存 store），渲染窗覆盖锚点即"在底部"，恢复用 scrollToIndex(锚点)；
// 不再用 scrollHeight/scrollTop 像素比较（虚拟列表测量异步下不可靠）。顶部触顶触发增量同步；
// 列表矮于视口（没有可滚动高度）且还有更早历史时，滚动事件永远不会来，改为主动续拉并
// 给出顶部「加载更早的消息」入口（2026-12-07 报错重试淹没首载尾窗）。
// 记忆标记（docs08-r4 任务 13）：entries 中白名单 memory 条目经 mergeMemoryItems 并入 items，
// 标记块随虚拟化正常测量渲染。
import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { diag, logSlowMergeTiming, setDiagRenderSnapshotProvider } from "@/lib/diag";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Archive, ArrowDown, Bell, BookOpen, ChevronDown, CircleCheck, CirclePause, CircleAlert, Database, Lightbulb, BookCheck, Loader2, Pin, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useMessagesStore } from "@/stores/messages";
import { useQuestionsStore, type QuestionRequest, type QuestionResolvedSummary } from "@/stores/questions";
import type { MemoryMarker, MemoryMarkerKind } from "@/lib/memory-entries";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/i18n";
import { mergeMemoryItems, mergeQuestionCards, mergeSessionEventLines, mergeStreamErrors, isAnchorCoveredByRange, shouldShowStickyUser, stickyCandidateAboveViewport, ERROR_KIND_KEYS, withCompactingRow, type ChatListItem, type CompactionMarker, type ReflectionParkedNotice, type SessionEventLine, type StreamErrorItem, detectProjectionSwap } from "./message-items";
import { compactingTextKey } from "./compact-run";
import type { SiblingPosition } from "./branch-path-data";
import { classifyScrollSource, createRecordingScrollTo, decideFollowOnScroll, isUserDisengageKey, recordScrollWrite, type ScrollSource } from "./scroll-follow";
import { CustomMessageBubble, EntryBubble, LoopGuardGroupBubble, RestoreDigestLine, StreamingBubble } from "./message-bubble";
import { QuestionCard } from "./question-card";
import { TipCard } from "./tip-card";
import { NavRail } from "./nav-rail";
import { useNavRailJump } from "./use-nav-rail-jump";
import { flashPathInEntry } from "./path-flash";
import { useUiStore } from "@/stores/ui";
import { useActiveProject } from "@/stores/sessions";
import { isShortOfViewport, shouldAutoLoadEarlier } from "./reach-top";

/** 记忆标记块（docs08-r4 任务 13）：图标 + 一句话摘要 + 点击展开原文；折叠时不渲染原文
 *  （惰性展开，不影响消息流渲染）。样式与 thinking 块同族更轻（无边框细行）；权重分级：
 *  weak 弱标记 / weakest 极弱（projection-pin）/ notice 提示卡（kibitzer/memorian/notice/recall）。 */
const MARKER_ICONS: Record<MemoryMarkerKind, LucideIcon> = {
  sessionBinding: Database,
  acceptedTurns: BookCheck,
  projectionPin: Pin,
  kibitzerNudged: Lightbulb,
  memorianNudged: Lightbulb,
  memoryNotice: Bell,
  memoryRecall: BookOpen,
};

const MARKER_TONE: Record<MemoryMarker["weight"], string> = {
  weak: "text-xs text-muted-foreground",
  weakest: "text-[11px] text-muted-foreground/60",
  notice: "text-xs text-foreground/80",
};

export const MemoryMarkerBlock = memo(function MemoryMarkerBlock({ marker }: { marker: MemoryMarker }) {
  const [open, setOpen] = useState(false);
  const t = useT();
  const Icon = MARKER_ICONS[marker.kind];
  return (
    <div data-testid="memory-marker" data-kind={marker.kind} data-weight={marker.weight} className="my-0.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className={`inline-flex min-h-9 max-w-full items-center gap-1.5 rounded-md px-1.5 py-1 transition-colors hover:bg-muted lg:min-h-0 ${MARKER_TONE[marker.weight]}`}
      >
        <Icon className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">{t(marker.summary.key, marker.summary.vars)}</span>
        {marker.detail !== "" && (
          <ChevronDown className={`size-3 shrink-0 transition-transform ${open ? "rotate-180" : ""}`} aria-hidden />
        )}
      </button>
      {open && marker.detail !== "" && (
        <div className="mt-0.5 max-h-48 overflow-y-auto rounded-md border bg-muted/30 px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap break-words text-muted-foreground">
          {marker.detail}
        </div>
      )}
    </div>
  );
});

/** 压缩进行行（2026-12 压缩界面，替代消息流顶部的悬浮胶囊）：列表尾部的真实条目，
 *  跟随逻辑钉在它上面，刷新恢复后从页面加载起就在。转圈 + 按原因区分的灰字（命令行版
 *  CompactionStatusIndicator 同分工）；进度文字（引擎流式生成压缩摘要时回传）默认折叠
 *  三行、点击展开（收起态行高稳定，不扰动虚拟列表测量）。压缩结束行消失，compaction
 *  标记条目接替同一位置。样式与 CompactionMarkerBlock 同族（weak 弱标记）。 */
export const CompactingRow = memo(function CompactingRow({ reason, progress }: { reason: string | null; progress: string }) {
  const [open, setOpen] = useState(false);
  const t = useT();
  return (
    <div data-testid="compacting-row" className="my-0.5">
      <div className="flex min-h-9 items-center gap-1.5 px-1.5 text-xs text-muted-foreground lg:min-h-0">
        <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" aria-hidden />
        <span className="truncate">{t(compactingTextKey(reason))}</span>
      </div>
      {progress !== "" && (
        <div className="px-1.5">
          <div data-progress className={`whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground ${open ? "" : "line-clamp-3"}`}>
            {progress}
          </div>
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            className="mt-0.5 min-h-9 text-xs text-muted-foreground underline-offset-2 hover:underline lg:min-h-0"
          >
            {t(open ? "chat.compact.progressCollapse" : "chat.compact.progressExpand")}
          </button>
        </div>
      )}
    </div>
  );
});

/** 压缩摘要标记块（docs08-r6 任务 18 ③）：Archive 图标 +「上下文已压缩：摘要首行」
 *  常显，点击展开原文（summary 全文 + details JSON，details 缺失时仅全文）；
 *  tokensBefore 存在时尾部带压缩前水位。样式与记忆标记同族（weak 弱标记）。 */
export const CompactionMarkerBlock = memo(function CompactionMarkerBlock({ marker }: { marker: CompactionMarker }) {
  const [open, setOpen] = useState(false);
  const t = useT();
  return (
    <div data-testid="compaction-marker" className="my-0.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="inline-flex min-h-9 max-w-full items-center gap-1.5 rounded-md px-1.5 py-1 transition-colors hover:bg-muted lg:min-h-0 text-xs text-muted-foreground"
      >
        <Archive className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">{t("chat.compact.marker", { summary: marker.summaryFirstLine })}</span>
        {marker.detail !== "" && (
          <ChevronDown className={`size-3 shrink-0 transition-transform ${open ? "rotate-180" : ""}`} aria-hidden />
        )}
      </button>
      {open && marker.detail !== "" && (
        <div className="mt-0.5 max-h-48 overflow-y-auto rounded-md border bg-muted/30 px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap break-words text-muted-foreground">
          {marker.detail}
        </div>
      )}
    </div>
  );
});

/** acceptedTurns 同簇聚合块（docs08 2026-10-23/24 批次任务 14）：折叠态一行「本轮已计入
 *  记忆 ×N」；点击展开逐条渲染（复用 MemoryMarkerBlock，逐条自身仍可展开原文）。
 *  样式与记忆标记同族（weak 弱标记）；不删任何事件——折叠仅呈现层，全量 markers 携带。 */
export const AcceptedTurnsClusterBlock = memo(function AcceptedTurnsClusterBlock({
  markers,
}: {
  markers: MemoryMarker[];
}) {
  const [open, setOpen] = useState(false);
  const t = useT();
  return (
    <div data-testid="memory-cluster" data-count={markers.length} className="my-0.5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="inline-flex min-h-9 max-w-full items-center gap-1.5 rounded-md px-1.5 py-1 transition-colors hover:bg-muted lg:min-h-0 text-xs text-muted-foreground"
      >
        <BookCheck className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">{t("chat.memoryMarkers.acceptedTurnsCount", { count: markers.length })}</span>
        <span className="shrink-0 rounded-sm bg-muted px-1 py-px">×{markers.length}</span>
        <ChevronDown className={`size-3 shrink-0 transition-transform ${open ? "rotate-180" : ""}`} aria-hidden />
      </button>
      {open && (
        <div className="mt-0.5 space-y-0.5 pl-2">
          {markers.map((m) => (
            <MemoryMarkerBlock key={m.entryId} marker={m} />
          ))}
        </div>
      )}
    </div>
  );
});

/** 记忆停驻警示卡（docs08 2026-10-25 用户反馈）：CLI 内联同构——amber 警示色、
 * 图标 + 标题（连续失败次数）+ 建议行（检查路径 / 下次探针时刻 / /reflect 重试）。
 * 时间缺失仅少一行；retryable=false 时不提 /reflect。 */
const NoticeCardBlock = memo(function NoticeCardBlock({ notice }: { notice: ReflectionParkedNotice }) {
  const t = useT();
  const time = notice.nextProbeAtMs !== null ? new Date(notice.nextProbeAtMs).toLocaleTimeString() : null;
  return (
    <div
      data-testid="notice-card"
      className="my-1 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-400"
    >
      <div className="flex items-center gap-2 font-medium">
        <CirclePause className="size-4 shrink-0" aria-hidden />
        <span>{t("chat.notice.memoryReflectionPausedTitle", { n: notice.streak })}</span>
      </div>
      <div className="mt-1 space-y-0.5 pl-6 text-xs opacity-90">
        {notice.recommendation !== "" && (
          <div className="break-all">{t("chat.notice.memoryReflectionPausedWhy", { path: notice.recommendation })}</div>
        )}
        {time !== null && (
          <div>{t("chat.notice.memoryReflectionPausedProbe", { time })}</div>
        )}
        {notice.retryable && <div>{t("chat.notice.memoryReflectionPausedRetry")}</div>}
      </div>
    </div>
  );
});

/** 会话级事件行块（r10 todo 7）：排队交接/压缩完成/模型切换回执三类事件的流内系统行，
 *  哑色细行非交互（与记忆标记块同族更轻，无可展开原文）。事件行是回执而非内容，
 *  不设 data-kind 细分，断言以文案 key 为主。 */
export const SessionEventLineBlock = memo(function SessionEventLineBlock({ line }: { line: SessionEventLine }) {
  const t = useT();
  return (
    <div data-testid="session-event-line" className="my-0.5 flex min-h-7 items-center gap-1.5 px-1.5 py-1 text-xs text-muted-foreground">
      <span aria-hidden className="size-1 shrink-0 rounded-full bg-muted-foreground/50" />
      <span className="min-w-0 break-words">{t(line.summary.key, line.summary.vars)}</span>
    </div>
  );
});

/** 落定提问摘要行（r11 todo 6e）：question_resolved 后流内卡位替换的一行瞬态痕——
 *  仅内存（questions store resolvedSummaries，刷新即无）；outcome→文案映射在此（数据面不携 i18n）。 */
export const QuestionResolvedLineBlock = memo(function QuestionResolvedLineBlock({ summary }: { summary: QuestionResolvedSummary }) {
  const t = useT();
  const key =
    summary.outcome === "answered"
      ? "chat.questionCard.resolvedAnswered"
      : summary.outcome === "timed_out"
        ? "chat.questionCard.resolvedTimedOut"
        : summary.outcome === "cancelled"
          ? "chat.questionCard.resolvedCancelled"
          : "chat.questionCard.resolvedGeneric";
  return (
    <div
      data-testid="question-resolved-line"
      data-outcome={summary.outcome}
      className="my-0.5 flex min-h-7 items-center gap-1.5 px-1.5 py-1 text-xs text-muted-foreground"
    >
      <CircleCheck className="size-3.5 shrink-0 text-muted-foreground/60" aria-hidden />
      <span className="min-w-0 break-words">
        {t(key)}
        {summary.snippet !== "" ? `：${summary.snippet}` : ""}
      </span>
    </div>
  );
});

/** 流内错误卡（发送/建会话失败入流，对齐 CLI）：红系警示卡（同 notice-card 警示形，
 *  destructive 语义 token），常驻不自动消失，text + 小字时间 + 关闭钮。 */
export const StreamErrorCardBlock = memo(function StreamErrorCardBlock({ sessionId, error }: { sessionId: string; error: StreamErrorItem }) {
  const t = useT();
  return (
    <div
      data-testid="stream-error-card"
      className="my-1 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
    >
      <div className="flex items-start gap-2">
        <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="break-words">{error.text}</div>
          <div className="mt-0.5 text-xs opacity-70 tabular-nums">
            {/* 罗列收敛批 2026-11-21：同文重复计数（×N · 最近一次时间） */}
            {error.count > 1 ? `×${error.count} · ` : ""}
            {new Date(error.ts).toLocaleTimeString()}
          </div>
        </div>
        <button
          type="button"
          data-testid="stream-error-dismiss"
          aria-label={t("chat.streamError.dismiss")}
          onClick={() => useMessagesStore.getState().dismissError(sessionId, error.id)}
          className="shrink-0 rounded-sm p-0.5 opacity-70 transition-opacity hover:opacity-100"
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </div>
    </div>
  );
});

/** 连续纯错误消息折叠卡（罗列收敛批 2026-11-21）：引擎连续落库的同文失败回合
 *  （限流连发等）在 items 层折叠为单卡 ×N（message-items errorRun），对齐 CLI 不
 *  罗列的观感；归类标签读引擎现成结构化字段（errorCategoryOf），识别不出不贴。 */
export const ErrorRunCardBlock = memo(function ErrorRunCardBlock({
  item,
}: {
  item: Extract<ChatListItem, { kind: "errorRun" }>;
}) {
  const t = useT();
  return (
    <div
      data-testid="error-run-card"
      className="my-1 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive"
    >
      <div className="flex items-start gap-2">
        <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
        <div className="min-w-0 flex-1">
          <div className="whitespace-pre-wrap break-words">
            {item.category !== null ? <span className="font-medium">{t(ERROR_KIND_KEYS[item.category])} · </span> : null}
            {item.text}
            {item.count > 1 ? <span className="ml-1.5 font-medium tabular-nums">×{item.count}</span> : null}
          </div>
          {item.lastTs !== null && (
            <div className="mt-0.5 text-xs opacity-70 tabular-nums">{new Date(item.lastTs).toLocaleTimeString()}</div>
          )}
        </div>
      </div>
    </div>
  );
});

const Row = memo(function Row({
  item,
  sessionId,
  siblings,
  onSwitchSibling,
  onNeedPreview,
  onViewAll,
  switchDisabled,
}: {
  item: ChatListItem;
  sessionId: string;
  /** 分支切换器（session-branching todo 5）：兄弟序位 chat-view 在已加载窗口内派生后下传 */
  siblings?: Map<string, SiblingPosition>;
  /** 叶切换回调（todo 6 接线位，本层透传） */
  onSwitchSibling?: (entryId: string) => void;
  /** T4：预览数据缺席时首次悬停触发树加载（本层透传） */
  onNeedPreview?: () => void;
  /** T5：「查看全部分支」入口回调（本层透传） */
  onViewAll?: () => void;
  /** 切换禁用（与 Composer queueAvailable 同口径） */
  switchDisabled?: boolean;
}) {
  if (item.kind === "streaming") return <StreamingBubble sessionId={sessionId} />;
  if (item.kind === "compacting") return <CompactingRow reason={item.reason} progress={item.progress} />;
  if (item.kind === "memoryMarker") return <MemoryMarkerBlock marker={item.marker} />;
  if (item.kind === "customMessage") return <CustomMessageBubble sessionId={sessionId} entryId={item.entryId} />;
  if (item.kind === "restoreDigest") return <RestoreDigestLine digest={item.digest} />;
  if (item.kind === "loopGuardGroup")
    return <LoopGuardGroupBubble sessionId={sessionId} loopGuardKind={item.loopGuardKind} entryIds={item.entryIds} />;
  if (item.kind === "compactionMarker") return <CompactionMarkerBlock marker={item.marker} />;
  if (item.kind === "memoryMarkerCluster") return <AcceptedTurnsClusterBlock markers={item.markers} />;
  if (item.kind === "noticeCard") return <NoticeCardBlock notice={item.notice} />;
  if (item.kind === "sessionEvent") return <SessionEventLineBlock line={item.line} />;
  if (item.kind === "questionCard")
    return (
      <QuestionCard sessionId={sessionId} request={item.request} position={item.position} total={item.total} />
    );
  if (item.kind === "questionResolved") return <QuestionResolvedLineBlock summary={item.summary} />;
  if (item.kind === "streamError") return <StreamErrorCardBlock sessionId={sessionId} error={item.error} />;
  if (item.kind === "errorRun") return <ErrorRunCardBlock item={item} />;
  return (
    <EntryBubble
      sessionId={sessionId}
      entryId={item.entryId}
      interrupted={item.interrupted}
      model={item.model}
      sibling={siblings?.get(item.entryId) ?? null}
      onSwitchSibling={onSwitchSibling}
      onViewAll={onViewAll}
      onNeedPreview={onNeedPreview}
      switchDisabled={switchDisabled}
    />
  );
});

/** 触顶增量同步阈值（scrollTop 小于该值触发向上翻页） */
const BOTTOM_THRESHOLD = 80;

/** 滚动容器 py-4 上下内边距（各 16px）：粘性判定把测量缓存偏移换算到视口坐标、矮于
 *  视口判定给内容总高补上内边距，都用它 */
const STICKY_TOP_PAD = 16;

/** 空队列引用稳定值（订阅 selector 兑底，避免 memo 重算） */
const NO_QUESTIONS: QuestionRequest[] = [];
const NO_SUMMARIES: QuestionResolvedSummary[] = [];

/**
 * 用户输入直接解除流式跟随（fix 2026-11-11）：输出中/思考中用户向上滚动被程序滚动
 * 护栏拽回的修复。根因：scrollToAnchor 自触发的 scroll 事件在护栏窗内被忽略防误翻，
 * 用户恰在窗内上滚时其 scroll 事件同样被忽略，跟随态保持 true，下次流式变化再拽底。
 * 修法：用户输入信号（wheel 向上 / 触摸向下拖 / 回看键）直接解除跟随（不经 scroll 事件的
 * 来源分类）；滚回底部仍由既有 scroll 判定重新置 true。返回清理函数。
 */
export type UserDisengageSrc = "user-wheel" | "user-touch" | "user-key";
export function attachUserScrollDisengage(
  el: HTMLElement,
  onDisengage: (src: UserDisengageSrc) => void,
): () => void {
  // wheel：仅向上（deltaY<0）解除；向下不拦，滚回底部由 scroll 判定恢复跟随
  const onWheel = (e: WheelEvent): void => {
    if (e.deltaY < 0) onDisengage("user-wheel");
  };
  let touchStartY: number | null = null;
  let touchStartX: number | null = null;
  const onTouchStart = (e: TouchEvent): void => {
    const t = e.touches[0];
    touchStartY = t ? t.clientY : null;
    touchStartX = t ? t.clientX : null;
  };
  // 触摸：手指向下拖（clientY 增大，内容上滚=往回看）且主纵向位移超阈值才解除——
  // 与下拉刷新（手指向上）/横向轮播区分：以纵向为主轴且 |dy|>8px
  const onTouchMove = (e: TouchEvent): void => {
    if (touchStartY === null || touchStartX === null) return;
    const t = e.touches[0];
    if (!t) return;
    const dy = t.clientY - touchStartY;
    const dx = touchStartX - t.clientX;
    if (dy > 8 && dy > Math.abs(dx)) {
      onDisengage("user-touch");
      touchStartY = null;
      touchStartX = null;
    }
  };
  const onTouchEnd = (): void => {
    touchStartY = null;
    touchStartX = null;
  };
  // 键盘（全局回看键）：输入法/编辑场景（input/textarea/contenteditable）不解除，
  // 避免输入框里按 ArrowUp 编辑文本误关跟随
  const onKeyDown = (e: KeyboardEvent): void => {
    if (!isUserDisengageKey(e)) return;
    const target = e.target as HTMLElement | null;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    onDisengage("user-key");
  };
  el.addEventListener("wheel", onWheel, { passive: true });
  el.addEventListener("touchstart", onTouchStart, { passive: true });
  el.addEventListener("touchmove", onTouchMove, { passive: true });
  el.addEventListener("touchend", onTouchEnd, { passive: true });
  window.addEventListener("keydown", onKeyDown);
  return () => {
    el.removeEventListener("wheel", onWheel);
    el.removeEventListener("touchstart", onTouchStart);
    el.removeEventListener("touchmove", onTouchMove);
    el.removeEventListener("touchend", onTouchEnd);
    window.removeEventListener("keydown", onKeyDown);
  };
}

/** MessageList 命令句柄（r11 todo 6d）：待答提问提示条点击定位流内卡用 */
export interface MessageListHandle {
  /** 滚动定位流内提问卡；虚拟化窗外时先 scrollToIndex 挂载该行再定位 */
  scrollToQuestion(requestId: string): void;
}

export function MessageList({
  ref,
  items,
  sessionId,
  syncing,
  onReachTop,
  /** 分支切换器数据（session-branching todo 5）：entryId → 兄弟序位，chat-view 派生 */
  siblings,
  /** 叶切换回调（todo 6 接线位，本层透传） */
  onSwitchSibling,
  /** T4：预览数据缺席时首次悬停触发树加载（本层透传） */
  onNeedPreview,
  onViewAll,
  /** 切换禁用（与 Composer queueAvailable 同口径） */
  switchDisabled,
}: {
  /** React 19 ref-as-prop：命令句柄（scrollToQuestion，提示条点击定位用） */
  ref?: React.Ref<MessageListHandle>;
  items: ChatListItem[];
  sessionId: string;
  syncing: boolean;
  onReachTop: () => void;
  siblings?: Map<string, SiblingPosition>;
  onSwitchSibling?: (entryId: string) => void;
  /** T4：预览数据缺席时首次悬停触发树加载（本层透传） */
  onNeedPreview?: () => void;
  /** T5：「查看全部分支」入口回调（本层透传） */
  onViewAll?: () => void;
  switchDisabled?: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const followRef = useRef(true);
  // 滚动条按住标记（2026-11-28）：pointerdown 落在容器滚动条槽到 pointerup 为真，期间
  // scroll 事件一律用户来源（拖滚动条没有 wheel/touch/key 信号）
  const scrollbarDragRef = useRef(false);
  // 平滑回底在途标记：回底钮 smooth 滚动的中间帧位置对不上写入目标，按程序回读处理
  const smoothUntilRef = useRef(0);
  // 上一滚动事件的 scrollTop（2026-11-25）：判定位置是否真的往上走（用户回看）的依据
  // ——内容变高不改它、锚定补位只让它增大；切会话清空，首个事件不判方向
  const lastScrollTopRef = useRef<number | null>(null);
  // 落地滚动补偿（重取风暴任务 3，GAP-3）状态：首个可见 virtualItem 快照（key+内容位
  // start）、换代检测基线（store 整替序号 + 提交时条目数）、武装标志与未决补偿 rAF 句柄
  const swapFirstVisibleRef = useRef<{ key: string; start: number } | null>(null);
  const swapSeqRef = useRef(0);
  const swapItemsLenRef = useRef(0);
  const swapArmedRef = useRef(false);
  const swapRafRef = useRef(0);
  // 初始值空数组：真实值由检测 effect 每次提交顶部写入（rAF 读取前必有写入）
  const mergedItemsRef = useRef<ChatListItem[]>([]);
  const [showJump, setShowJump] = useState(false);

  // 白名单 memory 条目与 compaction 条目并入 items（docs08-r4 任务 13 / 任务 18 ③）：
  // entries 引用不变（流式 delta 只动 streamingMessage）时 memo 不重算，无标记会话
  // mergeMemoryItems 原样返回不建数组
  const entries = useMessagesStore((s) => s.bySession[sessionId]?.entries);
  // 会话级事件行（r10 todo 7）：store 每会话事件行尾部并入（切页可见、重取不冲），
  // 无事件行时 mergeSessionEventLines 原样返回不建数组
  const sessionEvents = useMessagesStore((s) => s.bySession[sessionId]?.sessionEvents);
  // 待答提问卡与落定摘要（r11 todo 6d/e）：questions store → 合成层在锚点 entry 后
  // 插入流内（每张 pending 卡各自渲染于各自锚点，不折叠收敛）；resolved 后原卡位替换
  // 为一行瞬态摘要。空队列引用稳定（NO_* 兑底），memo 不重算。
  const pendingQuestions = useQuestionsStore((s) => s.bySession[sessionId] ?? NO_QUESTIONS);
  const resolvedSummaries = useQuestionsStore((s) => s.resolvedSummaries[sessionId] ?? NO_SUMMARIES);
  // 流内错误卡（发送失败入流）：store 每会话错误尾部并入（重取不冲、带关闭钮），
  // 无错误时原样返回不建数组（mergeStreamErrors 内部口径）
  const streamErrors = useMessagesStore((s) => s.bySession[sessionId]?.errors);
  // 压缩进行态（docs08-r6 任务 18 ①）：compaction_start/progress 置位、end 消除（帧丢失由
  // store 兜底回落）。三个原始值分别订阅（对象选择器每次返回新引用会触发重渲）；
  // 2026-12 压缩界面起由列表尾部的压缩进行行呈现，不再用顶部悬浮胶囊
  const compacting = useMessagesStore((s) => s.bySession[sessionId]?.compacting ?? false);
  const compactionReason = useMessagesStore((s) =>
    s.bySession[sessionId]?.compacting ? (s.bySession[sessionId]?.compactionReason ?? null) : null,
  );
  const compactionProgress = useMessagesStore((s) =>
    s.bySession[sessionId]?.compacting ? (s.bySession[sessionId]?.compactionProgress ?? "") : "",
  );
  const mergedItems = useMemo(() => {
    // 耗时打点（2026-11-25 排查批）：整条合并链单次耗时，超帧预算时记入诊断日志
    const t0 = performance.now();
    const out = mergeStreamErrors(
      mergeSessionEventLines(
        mergeQuestionCards(mergeMemoryItems(items, entries ?? []), entries ?? [], pendingQuestions, resolvedSummaries),
        sessionEvents ?? [],
        entries ?? [],
      ),
      streamErrors ?? [],
    );
    logSlowMergeTiming(performance.now() - t0, entries?.length ?? 0, out.length);
    return withCompactingRow(out, compacting ? { reason: compactionReason, progress: compactionProgress } : null);
  }, [items, entries, sessionEvents, pendingQuestions, resolvedSummaries, streamErrors, compacting, compactionReason, compactionProgress]);

  // 粘性用户条（docs08-r7 任务 11 建；r9 wave1 改视口锚定）：虚拟化行绝对定位，纯 CSS
  // sticky 不可行；判定复用既有 scroll 通道（不新增监听），几何用 TanStack 测量缓存
  // （窗外行可判，同 NavRail；未测行落估算值）。候选随滚动实时反查（见 handleScroll）；
  // 回底消失：atBottom 恒隐藏，回底钮滚底后随之消失。
  const [stickyUser, setStickyUser] = useState<{ key: string; text: string } | null>(null);

  // 程序写入记账（2026-11-28）：虚拟列表所有写入（我们的滚锚、3.19 在途命令的重对准、
  // 行高补偿）都经 scrollToFn，记账目标位置后 handleScroll 把紧随的 scroll 事件判为程序
  // 回读而不是用户上滚（见 scroll-follow.ts）
  const recordWriteScrollTo = useMemo(() => createRecordingScrollTo(), []);
  const virtualizer = useVirtualizer({
    count: mergedItems.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 120,
    overscan: 6,
    getItemKey: (index) => mergedItems[index].key,
    scrollToFn: recordWriteScrollTo,
  });

  // 滚动跟随锚点（#26）：跟随态锚定到流内最新一条条目（key 存 store 每会话槽）。
  // 在底部判定 = 渲染窗覆盖锚点下标（isAnchorCoveredByRange），不再用像素高度比较；
  // 恢复/切会话/回前台用 scrollToIndex(锚点) 对齐。锚点随 mergedItems 尾部变化同步写入。
  const anchorId = useMessagesStore((s) => s.followAnchors[sessionId] ?? null);
  const setFollowAnchor = useMessagesStore((s) => s.setFollowAnchor);
  const lastItemKey = mergedItems.length > 0 ? mergedItems[mergedItems.length - 1].key : null;
  useEffect(() => {
    if (lastItemKey !== null && lastItemKey !== anchorId) setFollowAnchor(sessionId, lastItemKey);
  }, [lastItemKey, anchorId, sessionId, setFollowAnchor]);
  const anchorIndex = useMemo(() => {
    if (lastItemKey === null) return -1;
    if (anchorId === null) return mergedItems.length - 1;
    const idx = mergedItems.findIndex((it) => it.key === anchorId);
    return idx >= 0 ? idx : mergedItems.length - 1;
  }, [mergedItems, anchorId, lastItemKey]);

  // 用户输入解除跟随（fix 2026-11-11）：用户 wheel 向上/触摸向下拖/回看键/拖滚动条，以及
  // 用户发起的导航（提问卡定位、导航栏跳转）直接解除；同时取消虚拟列表在途命令
  // （3.19：scrollToIndex 后最长 5 秒内测量一变就重新对准，iOS 手指按下期间排队、抬手
  // 才写入），否则解除后仍会被它拽回底部。
  const disengageFollow = useCallback(
    (src: UserDisengageSrc | "nav") => {
      if (!followRef.current) return;
      diag.info("scroll", "follow_flip", { from: true, to: false, src, anchorIndex, items: mergedItems.length });
      followRef.current = false;
      virtualizer.cancelScroll();
      diag.info("scroll", "cancel_command", { src });
      setShowJump(true);
    },
    [anchorIndex, mergedItems.length, virtualizer],
  );
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    return attachUserScrollDisengage(el, disengageFollow);
  }, [disengageFollow]);
  // 滚动条按住检测（2026-11-28）：按下目标是容器自身（内容区按下的目标是子元素）且落点
  // 在滚动条槽（offsetWidth - clientWidth）内即视为拖滚动条；松开/取消归零。叠加式滚动条
  // （手机）无槽，走触摸通道。
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onPointerDown = (e: PointerEvent): void => {
      if (e.target !== el) return;
      const gutter = el.offsetWidth - el.clientWidth;
      if (gutter <= 0 || e.clientX < el.getBoundingClientRect().right - gutter) return;
      scrollbarDragRef.current = true;
    };
    const onRelease = (): void => {
      scrollbarDragRef.current = false;
    };
    el.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointerup", onRelease);
    window.addEventListener("pointercancel", onRelease);
    return () => {
      el.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onRelease);
      window.removeEventListener("pointercancel", onRelease);
      scrollbarDragRef.current = false;
    };
  }, []);

  // 待答提问卡定位（r11 todo 6d）：提示条点击 → 流内卡 scrollIntoView；虚拟化窗外
  // （未挂载）先 scrollToIndex 挂载该行，下一帧再定位
  const scrollToQuestion = useCallback(
    (requestId: string) => {
      // 用户发起的导航：先解除跟随（定位卡的 scrollIntoView 是原生写入不经记账，不解除
      // 会被下一个增量拽回底部）
      disengageFollow("nav");
      const selector = `[data-question-card-id="${requestId}"]`;
      const el = scrollRef.current?.querySelector(selector);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }
      const idx = mergedItems.findIndex((it) => it.kind === "questionCard" && it.request.id === requestId);
      if (idx < 0) return;
      virtualizer.scrollToIndex(idx, { align: "center" });
      requestAnimationFrame(() => {
        scrollRef.current?.querySelector(selector)?.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    },
    [mergedItems, virtualizer, disengageFollow],
  );
  useImperativeHandle(ref, () => ({ scrollToQuestion }), [scrollToQuestion]);

  // 右栏路径列表“定位到消息”（2026-12-20）：ui store messageJump 自增 → 滚到该条目并闪一下（与导航栏刻度
  // 同一套）；条目不在已加载范围时只提示，不自动往回拉（界面只展示最近数据的口径）
  const jumpToEntryKey = useNavRailJump(scrollRef, virtualizer, () => disengageFollow("nav"));
  const activeProject = useActiveProject();
  const messageJumpSeq = useUiStore((s) => s.messageJump?.seq ?? 0);
  useEffect(() => {
    if (messageJumpSeq === 0) return;
    const req = useUiStore.getState().messageJump;
    if (req === null || req.seq !== messageJumpSeq) return;
    const idx = mergedItems.findIndex((it) => it.key === req.entryId);
    if (idx < 0) {
      useUiStore.getState().showToast(t("chat.messageList.locateUnloaded"), "info");
      return;
    }
    jumpToEntryKey(req.entryId, idx);
    // 请求带了路径（右栏列表定位）→ 把该条目里对应的路径链接点亮，多个路径时区分得出
    if (req.path !== undefined) flashPathInEntry(scrollRef.current, req.entryId, req.path.target, req.path.display, activeProject);
  }, [messageJumpSeq]);

  // 滚动对齐锚点（#26）：跟随/恢复/回底统一走 scrollToIndex(锚点, align:end)，不再
  // scrollTo(scrollHeight)——虚拟列表测量异步完成时 scrollHeight 是旧值，#26 停在旧
  // 位置的直接根因。锚点缺席（空列表/未同步）兑底直接滚底。smooth 路径保留落点校验环
  //（手机档测量涨高补滚，docs08-r7 任务 11）：校验判据同锚点覆盖，用户上滚（解除跟随）即
  // 退出。写入经 scrollToFn 记账（2026-11-28），其 scroll 回读不再靠时间窗。
  const scrollToAnchor = useCallback(
    (smooth = false) => {
      const el = scrollRef.current;
      if (!el) return;
      // 滚动跟随域埋点（速清批 26d，第五域）：每次程序滚锚执行即记起点，校验器退出时记落点
      diag.info("scroll", "to_anchor", { src: smooth ? "smooth" : "auto", anchorIndex, items: mergedItems.length, distance: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight) });
      if (smooth) smoothUntilRef.current = Date.now() + 2500;
      if (anchorIndex >= 0) {
        virtualizer.scrollToIndex(anchorIndex, { align: "end", behavior: smooth ? "smooth" : "auto" });
      } else {
        el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
      }
      if (!smooth) return;
      // 平滑滚动途中与落底后,虚拟化行测量都可能增长总高使点击时目标失效,落点未到底
      // (docs08-r7 任务 11 回底打磨;手机档实测涨约 239px):2s 窗口内每 300ms 校验,
      // 锚点仍未入渲染窗则补瞬时对锚;用户主动上滚(位置回退>50px)即退出不抢滚动。
      let lastTop = -1;
      const started = Date.now();
      const timer = window.setInterval(() => {
        const el2 = scrollRef.current;
        if (!el2 || Date.now() - started > 2000 || !followRef.current) {
          window.clearInterval(timer);
          if (el2) diag.info("scroll", "to_anchor_settled", { ended: followRef.current ? "timeout" : "disengaged", distance: Math.round(el2.scrollHeight - el2.scrollTop - el2.clientHeight) });
          return;
        }
        const top = el2.scrollTop;
        if (lastTop >= 0 && top < lastTop - 50) {
          window.clearInterval(timer);
          diag.info("scroll", "to_anchor_settled", { ended: "user_scroll_back", distance: Math.round(el2.scrollHeight - el2.scrollTop - el2.clientHeight) });
          return;
        }
        lastTop = top;
        if (!isAnchorCoveredByRange(virtualizer.getVirtualItems(), anchorIndex)) {
          virtualizer.scrollToIndex(anchorIndex, { align: "end", behavior: "auto" });
        } else {
          window.clearInterval(timer);
          diag.info("scroll", "to_anchor_settled", { ended: "settled", distance: Math.round(el2.scrollHeight - el2.scrollTop - el2.clientHeight) });
        }
      }, 300);
    },
    [virtualizer, anchorIndex, mergedItems.length],
  );

  // scrollToAnchor 引用化（重取风暴 GAP-2/4 fix 2026-11-23）：identity 随条目增长高频
  // 变化，经 ref 消费使定位 effect 无需把它入 deps——deps 污染正是旧实现随 items
  // 增长重跑 session_open 定位的根因。
  const scrollToAnchorRef = useRef(scrollToAnchor);
  useEffect(() => {
    scrollToAnchorRef.current = scrollToAnchor;
  });
  // 自动跟随：store 任意变化（delta/新条目）且用户在底部 → rAF 滚锚，不经 React 渲染路径。
  // 2026-11-25：rAF 槽共享给内容尺寸监听与 scroll 事件回底判定（同帧多次触发只滚一次）；
  // scrollToAnchor 经 ref 消费（identity 随条目增长漂移），调度器自身引用稳定
  const followRafRef = useRef(0);
  const scheduleFollowScroll = useCallback(() => {
    if (!followRef.current || followRafRef.current) return;
    followRafRef.current = requestAnimationFrame(() => {
      followRafRef.current = 0;
      if (followRef.current) scrollToAnchorRef.current();
    });
  }, []);

  // 卡死探测现场快照（2026-11-25 记忆卡闪烁排查批）：向 diag 注册渲染现场提供者，
  // longtask 触发时惰性求值——投影条目数/合并 items/渲染行数/可见记忆卡数/跟随态/
  // 流式态，把「页面卡死」与「冒出一堆卡」对到同一条日志。DOM 查询运行在 longtask
  // 回调（主线程空闲期）安全；无 DOM 环境（测试）逐字段 -1 降级不抛。
  useEffect(() => {
    setDiagRenderSnapshotProvider(() => {
      const sess = useMessagesStore.getState().bySession[sessionId];
      let rows = -1;
      let cards = -1;
      try {
        rows = document.querySelectorAll("[data-entry-key]").length;
        cards = document.querySelectorAll("[data-testid=memory-marker],[data-testid=memory-cluster]").length;
      } catch {
        // 无 DOM 环境（测试）：留 -1 占位
      }
      return {
        session: sessionId.slice(0, 8),
        entries: sess?.entries.length ?? -1,
        items: mergedItemsRef.current.length,
        rows,
        cards,
        follow: followRef.current,
        streaming: sess?.streamingMessage != null ? 1 : 0,
      };
    });
    return () => setDiagRenderSnapshotProvider(null);
  }, [sessionId]);

  // 换代落地检测与滚动补偿（重取风暴任务 3，GAP-3/4）：mergedItems 每次提交后运行——
  // 上一提交记录的首个可见 virtualItem（key+内容位 start）即本次落地前的视口快照
  // （相对容器顶偏移 = start - 落地时实时 scrollTop，用户提交间滚动也计入）。换代检测
  // store 级信号优先（swapSeq）、items 长度差后备（detectProjectionSwap）；仅非跟随态
  // 补偿，rAF 内 scrollToIndex(key, align:start) 再补偏移差，写入经 scrollToFn/记账归为程序回读。
  useEffect(() => {
    mergedItemsRef.current = mergedItems;
    const seq = useMessagesStore.getState().bySession[sessionId]?.swapSeq ?? 0;
    // 记录首个可见 virtualItem（本次提交后的布局=下一次落地的“落地前”快照；无布局/
    // 虚拟窗为空时为 null，补偿随之跳过）
    const first = virtualizer.getVirtualItems()[0];
    const firstVisible =
      first !== undefined ? { key: mergedItems[first.index].key, start: first.start } : null;
    if (!swapArmedRef.current) {
      // 首次提交只建基线（武装），不检测不补偿：挂载首载定位归 session_open 通道管
      swapArmedRef.current = true;
      swapSeqRef.current = seq;
      swapItemsLenRef.current = mergedItems.length;
      swapFirstVisibleRef.current = firstVisible;
      return;
    }
    const swapped = detectProjectionSwap(
      { swapSeq: swapSeqRef.current, items: swapItemsLenRef.current },
      { swapSeq: seq, items: mergedItems.length },
    );
    swapSeqRef.current = seq;
    swapItemsLenRef.current = mergedItems.length;
    const preLanding = swapFirstVisibleRef.current;
    swapFirstVisibleRef.current = firstVisible;
    if (!swapped || followRef.current || preLanding === null) return;
    // 最新换代取代未决补偿（连发换代只补最后一次）；rAF 不入 effect cleanup——
    // 落地后流式增量继续提交时不至取消刚排程的补偿，卸载由专项 cleanup 收
    if (swapRafRef.current) cancelAnimationFrame(swapRafRef.current);
    swapRafRef.current = requestAnimationFrame(() => {
      swapRafRef.current = 0;
      const el = scrollRef.current;
      // 执行时复核跟随态：快照与执行间用户已回底则交还既有锚底路径
      if (!el || followRef.current) return;
      const index = mergedItemsRef.current.findIndex((it) => it.key === preLanding.key);
      // key 在新投影缺席（窗口外裁剪/整替剔除）：无从对齐，放弃本次补偿
      if (index < 0) return;
      const offset = preLanding.start - el.scrollTop;
      diag.info("scroll", "swap_compensate", {
        key: preLanding.key,
        index,
        offset,
        items: mergedItemsRef.current.length,
      });
      virtualizer.scrollToIndex(index, { align: "start", behavior: "auto" });
      // 补偏移差：scrollToIndex(align:start) 同步把 scrollTop 推到锚行新坐标 start（
      // virtual-core 同步 elementScroll 语义），恢复原视位 = S_new − d（d = 快照 start −
      // 落地前 scrollTop，锚行屏位），落在 el.scrollTop − offset；直写也记账（scrollToIndex
      // 的记账被这次覆盖，scroll 事件报的是最终位置）
      if (offset !== 0) {
        const top = el.scrollTop - offset;
        recordScrollWrite(el, top);
        el.scrollTo({ top, behavior: "auto" });
      }
    });
  }, [mergedItems, sessionId, virtualizer]);

  // 补偿 rAF 专项卸载清理：不挂在检测 effect 上（见上，落地后增量提交不可取消补偿）
  useEffect(
    () => () => {
      if (swapRafRef.current) cancelAnimationFrame(swapRafRef.current);
    },
    [],
  );

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // 在底部判定（02a629e 回归收紧）：渲染窗覆盖锚点下标仅是必要条件——末条为长消息
    // 时视口落在其中段也覆盖渲染窗；须再要求锚点条目末端贴容器底：滚动容器剩余距离
    // scrollHeight - scrollTop - clientHeight < 8px（等价于锚点末端 getBoundingClientRect
    // .bottom 距容器底在容器垫距容差内：末条即内容末端，剩余距离即两者间距减下垫）。
    // scrollTop 钳到 maxScroll：真实滚动不会越界，mock/惯性越界时仍按贴底算；越界时
    // 虚拟窗可能整窗卸载（覆盖判定不可用），此时剩余距离<8 即视为在底。
    const virtualItems = virtualizer.getVirtualItems();
    const covered = isAnchorCoveredByRange(virtualItems, anchorIndex);
    const maxScroll = Math.max(el.scrollHeight - el.clientHeight, 0);
    const remaining = el.scrollHeight - Math.min(el.scrollTop, maxScroll) - el.clientHeight;
    const atBottom = remaining < 8 && (covered || virtualItems.length === 0);
    // followRef 决策（2026-11-28 只认用户输入，纯函数 decideFollowOnScroll 按来源分）：
    // scroll 事件先分类——程序写入的回读（位置对得上经 scrollToFn 记账的目标：我们的
    // 滚锚、虚拟列表重对准与行高补偿，含内容变矮的负向补偿）永不翻开关；拖滚动条期间
    // 一律用户；其余外部来源只在位置真的往上走时兜底解除（滚轮/触摸/回看键另有直接
    // 通道）。此前「离底即解除」「位置上移即解除 + 600ms 护栏窗」两版，前者把行高晚到
    // 当成用户上滚，后者在输出期窗被每个增量续期、拖滚动条永远关不掉跟随。平滑回底
    // 在途的中间帧按程序回读处理；埋点只在翻转那一刻记。
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = el.scrollTop;
    const movedUp = prevTop !== null && el.scrollTop < prevTop - 1;
    const scrollbarHeld = scrollbarDragRef.current;
    const classified = classifyScrollSource(el, el.scrollTop, maxScroll, scrollbarHeld);
    const source: ScrollSource = !scrollbarHeld && Date.now() < smoothUntilRef.current ? "program" : classified;
    const decision = decideFollowOnScroll({ follow: followRef.current, atBottom, movedUp, source });
    if (decision.changed) {
      diag.info("scroll", "follow_flip", {
        from: !decision.follow,
        to: decision.follow,
        src: "scroll",
        source,
        movedUp,
        anchorIndex,
        items: mergedItems.length,
        scrollTop: Math.round(el.scrollTop),
        remaining: Math.round(remaining),
      });
    }
    followRef.current = decision.follow;
    if (decision.repin) scheduleFollowScroll();
    // 回底钮可见性按纯几何（!atBottom），不参与跟随态的来源判定：程序滚动途中用户上滚
    // 时回底钮必须即时出现（02a629e 回归症状之一）。
    setShowJump(!atBottom);
    // 粘性用户条（r9 wave1 视口锚定）：候选=视口上缘上方最近含文本 user 气泡，随滚动
    // 实时反查（不再恒取尾部）；回底消失判据不变。测量缺失（未挂载/计数未同步）不钉。
    const measurements = virtualizer.measurementsCache;
    const cand = stickyCandidateAboveViewport(
      mergedItems,
      entries ?? [],
      measurements,
      el.scrollTop - STICKY_TOP_PAD,
    );
    const m = cand ? measurements[cand.index] : undefined;
    if (cand && m) {
      const rowTop = STICKY_TOP_PAD + m.start - el.scrollTop;
      const rowBottom = rowTop + m.size;
      setStickyUser(shouldShowStickyUser(atBottom, rowTop, rowBottom, 0, el.clientHeight) ? cand : null);
    } else {
      setStickyUser(null);
    }
    if (el.scrollTop < BOTTOM_THRESHOLD) onReachTop();
  }, [onReachTop, mergedItems, entries, virtualizer, anchorIndex, scheduleFollowScroll]);

  // store 任意变化（delta/新条目）且用户在底部 → 共享 rAF 槽滚锚，不经 React 渲染路径。
  // deps 沿用 scrollToAnchor（identity 随条目增长漂移）保持与改动前相同的重订阅时机：
  // 条目增长的提交里跟随锚点槽的写入落在重订阅间隙，不另起一次滚锚（首开定位归
  // session_open 通道，两段式计数不变）。
  useEffect(() => {
    const unsub = useMessagesStore.subscribe(scheduleFollowScroll);
    return () => {
      unsub();
      if (followRafRef.current) cancelAnimationFrame(followRafRef.current);
      followRafRef.current = 0;
    };
  }, [scrollToAnchor, scheduleFollowScroll]);
  // 内容尺寸兜底（2026-11-25）：行高晚到不一定伴随 scroll 事件（锚节点在变化行之上时
  // 浏览器滚动锚定补位，其余情形只涨 scrollHeight）。跟随态下内容尺寸一变即走共享 rAF
  // 回底，非跟随态零动作；observe 起始的那次通知不是尺寸变化（首开定位归 session_open
  // 通道），跳过。回调引用稳定（不随条目增长重挂监听）。
  const contentResizeObserverRef = useRef<ResizeObserver | null>(null);
  const contentRef = useCallback((node: HTMLDivElement | null) => {
    contentResizeObserverRef.current?.disconnect();
    contentResizeObserverRef.current = null;
    if (!node || typeof ResizeObserver === "undefined") return;
    let first = true;
    const ro = new ResizeObserver(() => {
      if (first) {
        first = false;
        return;
      }
      scheduleFollowScroll();
    });
    ro.observe(node);
    contentResizeObserverRef.current = ro;
  }, [scheduleFollowScroll]);

  // 矮于视口续拉（2026-12-07 报错重试淹没首载尾窗）：触顶翻页只有滚动事件一个触发器，
  // 列表内容不超过可视高度时容器没有可滚动高度，滚动事件永远不会来——首载窗口被引擎
  // 重试失败的报错与 custom 簿记占满时，页面只剩一张折叠卡，更早历史再也加载不出来。
  // 判矮用「虚拟列表总高 + 容器上下内边距 ≤ 可视高度」：两个输入都不受顶部按钮自身
  // 高度影响，按钮显隐不会抖动。矮且还有更早历史 → 每个最旧条目 id 自动续拉一页
  // （连续页数封顶，决策见 reach-top.ts），并在顶部常驻手动入口。
  const hasMore = useMessagesStore((s) => s.bySession[sessionId]?.hasMore ?? false);
  const oldestId = useMessagesStore((s) => s.bySession[sessionId]?.oldestId ?? null);
  const [viewportHeight, setViewportHeight] = useState(0);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = (): void => setViewportHeight(el.clientHeight);
    update();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [sessionId]);
  const contentHeight = virtualizer.getTotalSize() + STICKY_TOP_PAD * 2;
  const shortOfViewport = isShortOfViewport(contentHeight, viewportHeight, hasMore);
  const autoLoadTriedRef = useRef<string | null | undefined>(undefined);
  const autoLoadsRef = useRef(0);
  useEffect(() => {
    autoLoadTriedRef.current = undefined;
    autoLoadsRef.current = 0;
  }, [sessionId]);
  useEffect(() => {
    if (!shortOfViewport) {
      autoLoadsRef.current = 0;
      return;
    }
    if (
      !shouldAutoLoadEarlier({
        short: true,
        syncing,
        oldestId,
        triedOldestId: autoLoadTriedRef.current,
        autoLoads: autoLoadsRef.current,
      })
    )
      return;
    autoLoadTriedRef.current = oldestId;
    autoLoadsRef.current += 1;
    diag.info("scroll", "auto_load_earlier", {
      oldestId,
      autoLoads: autoLoadsRef.current,
      items: mergedItems.length,
      contentHeight,
      viewportHeight,
    });
    onReachTop();
  }, [shortOfViewport, syncing, oldestId, onReachTop, mergedItems.length, contentHeight, viewportHeight]);

  // 切会话恢复跟随（#26）：跟随标志不跨会话携带——上一会话上滚解除的跟随态不得压住
  // 新会话的回底定位；回底钮随之复位。组件未按 sessionId 重挂，必须显式复位。
  useEffect(() => {
    followRef.current = true;
    lastScrollTopRef.current = null;
    scrollbarDragRef.current = false;
    smoothUntilRef.current = 0;
    setShowJump(false);
    // 换代补偿状态不跨会话携带（任务 3）：重武装（下一提交重建基线）并撤销未决补偿
    swapArmedRef.current = false;
    if (swapRafRef.current) {
      cancelAnimationFrame(swapRafRef.current);
      swapRafRef.current = 0;
    }
  }, [sessionId]);

  // 打开会话 / 从空到有内容：定位到底部（测量异步完成，两段式补齐）
  const t = useT();
  const hasItems = mergedItems.length > 0;
  // 已定位会话标记（重取风暴 GAP-2/4 fix 2026-11-23）：定位只在 hasItems 首真或
  // sessionId 变化时执行一次；旧实现 deps 带 scrollToAnchor（identity 随条目增长
  // 漂移），items 每次增长都重发 session_open 定位、在非跟随态把用户强拉回底部。
  // StrictMode 双跑（dev effect→cleanup→effect）安全：stage1 未执行前的 cleanup
  // 回滚标记，紧随的二次执行重新定位；生产单跑无回滚路径。
  const locatedSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (!hasItems || locatedSessionRef.current === sessionId) return;
    const prevLocated = locatedSessionRef.current;
    locatedSessionRef.current = sessionId;
    // 会话打开快照（26d）：follow 标志与条目数（定位一次性：首条到达/会话切换各记一次）
    diag.info("scroll", "session_open", { follow: followRef.current, items: mergedItems.length, sessionId: sessionId.slice(0, 8) });
    let raf = 0;
    let tid = 0;
    let stage1Done = false;
    raf = requestAnimationFrame(() => {
      raf = 0;
      stage1Done = true;
      // 两段式程序滚动前均尊重跟随态：非跟随（用户已上滚）不执行定位滚动
      if (followRef.current) scrollToAnchorRef.current();
      tid = window.setTimeout(() => {
        tid = 0;
        if (followRef.current) scrollToAnchorRef.current();
      }, 100);
    });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      // 旧实现只清 rAF：100ms 补滚句柄脱离清理，卸载/切会话后仍迟到滚底
      if (tid) window.clearTimeout(tid);
      if (!stage1Done && locatedSessionRef.current === sessionId) locatedSessionRef.current = prevLocated;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mergedItems.length 仅为快照读取，入 deps 会把定位变成随条目增长重跑（GAP-2 旧根因）
  }, [hasItems, sessionId]);

  // 页面重新可见（手机切出再切回）：原本贴底则回底——防止系统滚动恢复/SSE 重连重排后停在旧位置
  useEffect(() => {
    const onVisible = (): void => {
      // 可见性切换快照（26d）：回前台时标志真伪与是否触发回底——#26 路径③取证
      if (document.visibilityState === "visible") {
        diag.info("scroll", "visibility", { follow: followRef.current, scrolled: followRef.current });
      }
      if (document.visibilityState === "visible" && followRef.current) scrollToAnchor();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [scrollToAnchor]);

  /** 顶部「加载更早的消息」：矮于视口时常驻，在途时禁用并转圈 */
  const loadEarlierButton = (
    <Button
      size="sm"
      variant="outline"
      data-testid="load-earlier"
      disabled={syncing}
      onClick={() => {
        diag.info("scroll", "manual_load_earlier", { oldestId, items: mergedItems.length });
        onReachTop();
      }}
      className="rounded-full shadow-sm"
    >
      {syncing && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
      {t("chat.messageList.loadEarlier")}
    </Button>
  );

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        data-testid="chat-scroll"
        className="h-full overflow-y-auto overscroll-contain px-3 py-4 sm:px-4"
      >
        {mergedItems.length > 0 && shortOfViewport && (
          <div className="mx-auto mb-2 flex max-w-3xl justify-center">{loadEarlierButton}</div>
        )}
        {mergedItems.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-4 px-6 text-sm text-muted-foreground">
            <p>{t("chat.messageList.empty")}</p>
            {/* 空态用法提示卡（docs08 2026-10-22 批次任务 25）：开关关/已关/无数据时自隐藏 */}
            <TipCard />
            {shortOfViewport && loadEarlierButton}
          </div>
        ) : (
          <div
            ref={contentRef}
            data-testid="chat-scroll-content"
            className="relative mx-auto max-w-3xl"
            style={{ height: virtualizer.getTotalSize() }}
          >
            {virtualizer.getVirtualItems().map((vi) => (
              <div
                key={vi.key}
                data-index={vi.index}
                data-entry-key={mergedItems[vi.index].key}
                ref={virtualizer.measureElement}
                className="w-full pb-3"
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  transform: `translateY(${vi.start}px)`,
                }}
              >
                <Row
                  item={mergedItems[vi.index]}
                  sessionId={sessionId}
                  siblings={siblings}
                  onSwitchSibling={onSwitchSibling}
                  onNeedPreview={onNeedPreview}
                  onViewAll={onViewAll}
                  switchDisabled={switchDisabled}
                />
              </div>
            ))}
          </div>
        )}
      </div>

      <NavRail
        items={mergedItems}
        sessionId={sessionId}
        scrollRef={scrollRef}
        virtualizer={virtualizer}
        onJumpStart={() => disengageFollow("nav")}
        fetchPage={(opts) => api.listMessages(sessionId, opts)}
      />

      {/* 矮于视口时在途状态由顶部按钮承担（禁用 + 转圈），不再叠「同步历史…」浮条。
          压缩进行态不再在此悬浮：2026-12 压缩界面起是列表尾部的真实条目（CompactingRow） */}
      {syncing && !shortOfViewport && (
        <div className={`pointer-events-none absolute left-1/2 flex -translate-x-1/2 flex-col items-center gap-1 ${stickyUser ? "top-10" : "top-2"}`}>
          <div className="rounded-full border bg-background px-3 py-1 text-xs text-muted-foreground shadow-sm">
            {t("chat.messageList.syncing")}
          </div>
        </div>
      )}

      {stickyUser && (
        <div
          data-testid="sticky-user-message"
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 flex justify-center px-3 pt-2"
        >
          <div className="max-w-full truncate rounded-full bg-primary px-3.5 py-1.5 text-xs text-primary-foreground shadow-md">
            {stickyUser.text}
          </div>
        </div>
      )}

      {showJump && mergedItems.length > 0 && (
        <Button
          size="sm"
          variant="outline"
          data-testid="jump-bottom"
          className="absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full shadow-md"
          onClick={() => {
            followRef.current = true;
            setShowJump(false);
            scrollToAnchor(true);
          }}
        >
          <ArrowDown className="size-3.5" />
          {t("chat.messageList.jumpToBottom")}
        </Button>
      )}
    </div>
  );
}
