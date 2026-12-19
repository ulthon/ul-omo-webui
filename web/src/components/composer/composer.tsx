// 输入框（todo 21，todo 13 重设计）：多行自增高文本域、图片粘贴/选择上传、草稿（use-draft）、
// 输入历史（上箭头翻阅 / 按钮入口）、409 锁提示与中断按钮（16 语义原样保留）。
// todo 20：@ 按钮或键入 @ 弹出文件选择器，选中后经 update() 插入 `@path `
// 引用（光标落插入点之后），路径随 prompt 文本自然发送。
// todo 14：常用语面板（SnippetPanelDialog）——条目插入走草稿链路，条目直发经
// sendText(clearInputs:false) 只发送条目文本，不动输入框既有草稿/图片/历史。
// docs08-r3 A1：常用语按钮改开锚定下拉（SnippetDropdown，AnchoredPanel 基础件），
// 非模态不抢焦点；插入/直发语义同上，「查看全部」仍打开旧弹框兜底（管理留弹框）。
// todo 13 方向 2 布局：textarea 整行在上，工具条行在下（左：历史/@/图片/常用语；
// 右：发送钮 outline 风格）；容器 padding-bottom 兜底安全区，键盘弹出时输入区保持在键盘上方。
// W2 todo 8：工具条右侧增加模型 chip（可搜索选择，Ctrl+L 快捷打开）与思考档 chip
// （模型未下发 supportedThinkingLevels 时整体隐藏），选择随下一条 prompt 注入。
// docs08-r3 任务 19：斜杠输入提示（SlashHints）——值以 / 开头且首 token 未闭合时
// 锚定 textarea 弹三段下拉（引擎命令/技能/用户提示），选择 = 首 token 替换为 /命令
// （尾部空格）走既有 prompt 支持路径；上下/回车导航，Esc 关闭并回退打开前输入。
// docs08-r7 任务 3：大段粘贴零点击三态——>4KB 粘贴 preventDefault 后立即 POST 挂附件
// chip（加载态，勾选框默认勾选=随消息作为附件发送）；取消勾选=文本经 insertSnippetText
// 立即插入光标处且 chip 消失（best-effort DELETE）；叉=移除+DELETE；POST 失败回退=
// 原文插入输入框（内容永不丢）+toast。三按钮选择条退役；占位符改语法教学（桌面长版/
// 手机短版按视口）。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ArrowUp, Check, AtSign, ChevronDown, ChevronUp, FileText, History, Hourglass, ImagePlus, Loader2, MessageSquareText, NotebookPen, Paperclip, Plus, RotateCcw, Square, TriangleAlert, X } from "lucide-react";
import { ApiError, api, type CommandsResponse, type InputHistoryItem, type PromptReceipt } from "@/lib/api";
import { WAITING_HINT_SILENCE_MS } from "@/lib/event-dispatch";
import { diag, sendTrace } from "@/lib/diag";
import { useT } from "@/i18n/i18n";
import { isSendKey, sendKeyLabels } from "@/lib/shortcuts";
import { SEND_MODE_OPTIONS, persistSendMode, sendModePlaceholderKey } from "@/lib/send-mode";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { apiErrorMessage } from "@/i18n/errors";
import { useUiStore } from "@/stores/ui";
import { useMessagesStore } from "@/stores/messages";
import { useQuestionsStore } from "@/stores/questions";
import { useQueueStore } from "@/stores/queue";
import { EMPTY_COMPOSER_CHIP_SLOT, useComposerChipsStore } from "@/stores/composer-chips";
import { useActiveProject, useSessionsStore } from "@/stores/sessions";
import { FilePickerDialog } from "@/components/file-tree/file-picker";
import { SnippetPanelDialog } from "@/components/composer/snippet-panel";
import { SnippetDropdown } from "@/components/composer/snippet-dropdown";
import { SlashHints } from "@/components/composer/slash-hints";
import { EngineStatusBar } from "@/components/composer/engine-status-bar";
import { ComposerModelInfo } from "@/components/composer/model-info";
import { alignSelectionToApplied, pendingModelBadgeVisible } from "@/components/composer/model-pending";
import { insertSnippet, snippetActionDisabled } from "@/components/composer/snippet-logic";
import { insertMention } from "@/components/file-tree/file-tree-logic";
import { parseSlashCommand } from "@/components/chat/commands";
import { compactToastText, runCompact } from "@/components/chat/compact-run";
import { useIsMobile } from "@/lib/use-is-mobile";
import { NotesSheet } from "@/components/notes/notes-sheet";
import {
  EMPTY_SLASH_GROUPS,
  MAX_IMAGES,
  mbToBytes,
  nextFileChipId,
  nextImageId,
  nextPasteChipId,
  appendAttachmentLines,
  appendFileAttachmentLines,
  dataUrlToBase64,
  detachFileChip,
  detachPasteChip,
  failFileChip,
  filterSlashGroups,
  flattenSlashItems,
  formatPasteKb,
  hasUploadingFileChip,
  historyPreview,
  collisionCardText,
  pasteExceedsThreshold,
  readFileAsDataUrl,
  resetFileChip,
  sendableFileChipCount,
  sendableFileChips,
  sendablePasteChips,
  settleFileChip,
  settlePasteChip,
  slashReplaceToken,
  slashTriggerToken,
  startFileChip,
  startPasteChip,
  stepHistoryIndex,
  stopIntent,
  resizeComposerTextarea,
  utf8ByteLength,
  validateImageFile,
  type FileChip,
  type ImageAttachment,
  type PasteChip,
  type SlashItem,
} from "./composer-logic";
import { useDraft } from "./use-draft";
import { useComposerChipsDraft } from "./use-composer-chips-draft";

/** 历史翻阅态：items 新在前（服务端 id DESC），index 当前高亮条 */
interface ActiveHistory {
  items: InputHistoryItem[];
  index: number;
}

export function Composer({
  sessionId,
  queueAvailable,
  permissionLocked,
  hydrationLocked,
  treeSlot,
  onSent,
  onAborted,
}: {
  sessionId: string;
  /** 排队可用性 = 会话流式态或已知 running 运行态（docs08-r4 任务 11 + r5 任务 6）：输入可用、发送变排队 */
  queueAvailable: boolean;
  /** 权限锁 = 权限未决：禁一切输入动作，保持整锁形态（原 busy 语义的一半，语义不放宽） */
  permissionLocked: boolean;
  /** 水合锁（docs08-r5 任务 6）：刷新/会话打开后至首个权威运行态信号前禁发送（悲观默认
   * 按「进行中」阻塞）；只锁发送不换权限锁形态，解锁后不回锁（见 hydration-lock.ts） */
  hydrationLocked: boolean;
  /** 分支树入口挂载位（2026-11-18 迁入）：chat-view 保留 treeOpen 态与切换锁
   *  （branchSwitchDisabled），仅按钮节点注入底栏左组（手机 [常用语][+][树]，
   *  桌面树钮居工具行行首）——会话级编排不下移 Composer，避免状态双源。原
   *  输入区上方独占行退役（手机端「输入框上方空一行」反馈） */
  treeSlot?: React.ReactNode;
  onSent: () => void;
  onAborted: () => void;
}) {
  const showToast = useUiStore((s) => s.showToast);
  // 粘贴图片发送方式档（任务 20）：bootstrap 读 GET /api/settings 填充，粘贴时取当前值路由
  const pasteImageMode = useUiStore((s) => s.pasteImageMode);
  // 上传上限三档（kv 配置化，bootstrap 从服务端下发）：图片内联预检与文件附件预检
  const imageInlineMaxBytes = useUiStore((s) => mbToBytes(s.imageInlineMaxMb));
  const fileAttachmentMaxBytes = useUiStore((s) => mbToBytes(s.fileAttachmentMaxMb));
  // 发送域项目源（会话根架构 W1 任务 2）：ui store 的全局选中项目字段退役，改由
  // 选中会话派生（useActiveProject：selectedId + byProject 反查）。下游全部自动跟随：
  // 斜杠取数 getCommands、输入历史 append/listInputHistory（跨会话按项目共享的产品
  // 语义不变，仅来源切换）、@ 选择器 disabled 门与 FilePicker/常用语面板的 project 入参。
  const project = useActiveProject();
  // 中断逃逸口（docs08-r6 任务 6 ①）：runState running/waiting 与未决提问并入中断钮
  // 可见性（保守并集，宁多勿少）——SSE 信号缺失/僵尸复位后 runState 停 waiting、或仅
  // 提问未决的死局也有中断口。仅作用停止钮，不改排队语义（queueAvailable 独立）。
  const runState = useSessionsStore((s) => s.runStates[sessionId]);
  const hasPendingQuestion = useQuestionsStore((s) => (s.bySession[sessionId]?.length ?? 0) > 0);
  const interruptible =
    queueAvailable || runState === "running" || runState === "waiting" || hasPendingQuestion || runState === "background_running";
  // 模型待生效判定（docs08-r6 任务 8 ④ + docs08 2026-10-22 批次任务 27）：生效模型源三路
  // ——prompt 回执 appliedModel（下方写入）、SSE model_changed（event-dispatch 写入）、
  // 会话历史水合（messages store setEntries/appendEntries，任务 27a）。判定与基线对齐
  // 纯函数见 model-pending.ts（机制 a/b 说明与键空间核实记录在彼处）。
  const appliedModel = useSessionsStore((s) => s.appliedModels[sessionId] ?? null);
  const selectedModelForBadge = useUiStore((s) => s.selectedModel);
  // (c) 挂载对齐（docs08 2026-10-22 批次任务 27）：切会话（chat-view 按 key 重挂载）时
  // 选中对齐该会话已知生效模型——cached 会话切回无水合事件，基线在这里补齐；applied
  // 未知（新会话/尾窗缺载）留全局选中（输入初值语义）。回执/SSE model_changed 路径
  // 不对齐（水合到达的对齐在 messages store 水合点，仅水合路径）：发送中改选、真待
  // 生效挂标不被冲掉。刻意不写偏好持久化（scheduleModelPreferencePersist 只属显式
  // 选择，localStorage 初值语义不变）。
  useEffect(() => {
    // 粘性手选不参与挂载对齐（模型粘性批 2026-11-18）：切回会话保持用户显式选中，
    // 基线对齐只服务无手选的回归路径
    if (useSessionsStore.getState().modelStickies[sessionId] !== undefined) return;
    const applied = useSessionsStore.getState().appliedModels[sessionId];
    const next = alignSelectionToApplied(typeof applied === "string" && applied !== "" ? applied : null, useUiStore.getState().selectedModel);
    if (next !== null) useUiStore.getState().setSelectedModel(next);
  }, [sessionId]);
  const modelPendingEffect = pendingModelBadgeVisible(queueAvailable, selectedModelForBadge, appliedModel);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // #29：上传附件入口（任意文件全部走二进制附件 chip，不进模型；含图片也作附件）
  const attachInputRef = useRef<HTMLInputElement | null>(null);

  // 竞态防护判据（草稿回填用）：输入框为空（还没打字）或非焦点（没在打）才允许回填，
  // 绝不覆盖用户正在输入的内容。useDraft 的恢复是网络异步回调，判定函数挂载即就绪。
  const canRestoreRef = useRef<() => boolean>(() => true);
  const { text, textRef, update, clear: clearDraft } = useDraft(sessionId, canRestoreRef);
  // 回填注入（速清批 27c；2026-11-28 改按会话、取走即作废）：排队条「编辑」或启动期排队失败
  // 把原文送进本会话的输入框。seq 只负责触发检查；取走即作废，切换会话后重建的输入框不会再带入。
  const composerInjectSeq = useUiStore((s) => s.composerInjectSeq);
  useEffect(() => {
    if (composerInjectSeq === 0) return;
    const inject = useUiStore.getState().takeComposerInject(sessionId);
    if (!inject) return;
    // 条件回填（启动期排队失败退回原文）：输入框已有内容（用户在打新内容）不覆盖，此时该条作废
    update(inject.text, inject.ifEmpty ? { ifEmpty: true } : undefined);
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [composerInjectSeq, update, sessionId]);
  useEffect(() => {
    canRestoreRef.current = () => {
      const el = textareaRef.current;
      const focused = el !== null && document.activeElement === el;
      return textRef.current.length === 0 || !focused;
    };
  });

  // 请求在途（本地态）。锁面 sending 另并入「本会话正有一次手动压缩在跑」：状态仓按开始/
  // 结束帧维护，刷新后由 replay_begin 名单恢复，锁不随刷新丢失；自动压缩不并入——用户
  // 没在等它，照旧可打字、发送排队（2026-12-14）
  const [posting, setPosting] = useState(false);
  const manualCompacting = useMessagesStore((s) => {
    const slot = s.bySession[sessionId];
    return slot !== undefined && slot.compacting && slot.compactionReason === "manual";
  });
  // 切换在途（2026-12-19 对齐命令行版 P6）：叶导航在途按发送中处理——发送钮/输入框/常用语直发
  // 一并置灰，不再只靠 409 守卫拦（守卫仍在，兑刚点完就翻转的窗口）
  const navigating = useMessagesStore((s) => s.bySession[sessionId]?.navigating ?? false);
  const sending = posting || manualCompacting || navigating;
  const [error, setError] = useState<string | null>(null);
  // 图片 / 大段文本 / 文件三类 chip（2026-12-03）：按会话分槽常驻 composer-chips store
  //（切会话时 ChatView 以 key 重挂本组件，组件自有状态会丢；在途上传完成后也只能写回
  // 已销毁的组件，文件成孤儿）。readSlot 供异步回调读最新值（原 *Ref 的角色），set*
  // 写回本会话的槽；回调按创建时的 sessionId 闭包，人在哪个会话无关
  const chipSlot = useComposerChipsStore((s) => s.bySession[sessionId]);
  const images = chipSlot?.images ?? EMPTY_COMPOSER_CHIP_SLOT.images;
  const attachments = chipSlot?.attachments ?? EMPTY_COMPOSER_CHIP_SLOT.attachments;
  const fileChips = chipSlot?.fileChips ?? EMPTY_COMPOSER_CHIP_SLOT.fileChips;
  const readSlot = useCallback(() => useComposerChipsStore.getState().slot(sessionId), [sessionId]);
  const setImages = useCallback(
    (next: ImageAttachment[]) => useComposerChipsStore.getState().patch(sessionId, { images: next }),
    [sessionId],
  );
  const setAttachments = useCallback(
    (next: PasteChip[]) => useComposerChipsStore.getState().patch(sessionId, { attachments: next }),
    [sessionId],
  );
  const setFileChips = useCallback(
    (next: FileChip[]) => useComposerChipsStore.getState().patch(sessionId, { fileChips: next }),
    [sessionId],
  );
  const setFileSource = useCallback(
    (id: string, file: File) => useComposerChipsStore.getState().setFileSource(sessionId, id, file),
    [sessionId],
  );
  const deleteFileSource = useCallback(
    (id: string) => useComposerChipsStore.getState().deleteFileSource(sessionId, id),
    [sessionId],
  );
  /** 发送成功整槽清空（普通发送：三类 chip 全部已随消息投递或按语义丢弃） */
  const clearSlot = useCallback(() => useComposerChipsStore.getState().clear(sessionId), [sessionId]);
  /** 排队发送成功：大段文本与文件已随排队文本投递，图片未投递保留待直发 */
  const clearDeliveredChips = useCallback(
    () => useComposerChipsStore.getState().patch(sessionId, { attachments: [], fileChips: [], fileSources: new Map() }),
    [sessionId],
  );
  // 就绪 chip 同步服务端草稿（刷新后回填）；上传中的不入快照
  useComposerChipsDraft(sessionId);

  const [history, setHistory] = useState<ActiveHistory | null>(null);
  /** 进入历史翻阅前的输入内容（下翻越过最新一条时还原） */
  const draftBeforeHistoryRef = useRef("");

  // @ 引用选择器（todo 20）：trigger = 触发时 @ 字符在文本中的下标（按钮入口为 null，
  // 在当前光标处插入）。选中后经 update() 走草稿链路插入 `@path `，光标落插入点之后。
  const [picker, setPicker] = useState<{ open: boolean; trigger: number | null } | null>(null);

  // 常用语（todo 14 / docs08-r3 A1）：snippetDropdown* = 工具条按钮的锚定下拉；
  // snippetOpen 仅作「查看全部」打开旧弹框（SnippetPanelDialog）的开关。
  // docs08-r5 任务 9：手机档常用语钮迁出工具行，独立常驻胶囊内左端第一位
  // （OC ⊕ 同位形态），点击直达下拉——一步可达；桌面工具行保留原钮零改动。
  const [snippetOpen, setSnippetOpen] = useState(false);
  const [snippetDropdownOpen, setSnippetDropdownOpen] = useState(false);
  const [snippetAnchor, setSnippetAnchor] = useState<HTMLElement | null>(null);
  const closeSnippetDropdown = useCallback(() => setSnippetDropdownOpen(false), []);

  // docs08-r4 任务 7：手机档（<sm）胶囊输入区。历史/@/图片/常用语/chips 收进"更多"
  // 入口（胶囊左端"+"），展开的工具行在胶囊上方；textarea 聚焦即收起展开区（只留
  // 胶囊+发送），blur 后可再点"+"展开。桌面档（sm+）布局与本状态无涉。
  const isCompact = useIsMobile("(max-width: 639.98px)");
  // 发送方式（2026-11-28）：桌面档发送键判定 / 占位提示 / 发送钮旁下拉共用；手机档回车恒换行不读
  const sendMode = useUiStore((s) => s.sendMode);
  // 笔记底部页（2026-11-28，仅手机档）：输入框右上角胶囊一跳入口，开合为局部态；
  // 页内新建/列表与编辑器自管，关闭时不碰输入框草稿
  const [notesSheetOpen, setNotesSheetOpen] = useState(false);
  const closeNotesSheet = useCallback(() => setNotesSheetOpen(false), []);
  const [toolsOpen, setToolsOpen] = useState(false);

  // 排队发送模式：预声明切换钮（followUp/steer 双态）已退役（2026-11-18 用户定夺，
  // 手机/桌面双档同删）——图标语义弱可发现性差，且 steer 语义可经排队条「立即发送」
  // 达成（restructureQueue 转 steer 排首位，下一循环边界即读取）。回合中发送一律
  // 以 followUp 入队（下方发送链中字面量直用，无组件态）

  // ---------- 斜杠输入提示（docs08-r3 任务 19） ----------
  // 触发纯派生自 textarea 值（/ 开头 + 首 token 未闭合）；slashDismissedToken 记录
  // 「被显式关闭时的 token」实现外点/Esc 关闭后同 token 不再弹出，继续输入（token
  // 变化）即重开。anchor 用 state 存 DOM 元素（Task12 契约：勿在读渲染期读 ref.current）。
  const [slashAnchor, setSlashAnchor] = useState<HTMLElement | null>(null);
  const [slashData, setSlashData] = useState<CommandsResponse | null>(null);
  const [slashHighlight, setSlashHighlight] = useState(0);
  const [slashDismissedToken, setSlashDismissedToken] = useState<string | null>(null);
  /** 打开前输入快照：Esc 回退目标 */
  const slashSnapshotRef = useRef("");
  /** document 段 Esc 监听读的镜像（effect 同步，见取数块前） */
  const slashOpenRef = useRef(false);
  /** 用户是否已用 ↑/↓ 明确导航过高亮：未导航时回车不选命令，原文冒泡走发送 */
  const slashNavigatedRef = useRef(false);

  /** 输入统一入口：任何输入都重置下拉高亮与导航态（token 变化后从头导航） */
  const applyText = useCallback(
    (next: string) => {
      setSlashHighlight(0);
      slashNavigatedRef.current = false;
      update(next);
    },
    [update],
  );

  const openPicker = useCallback((trigger: number | null) => {
    setPicker({ open: true, trigger });
  }, []);

  const insertRef = useCallback(
    (path: string, trigger: number | null) => {
      const el = textareaRef.current;
      const caret = el?.selectionStart ?? textRef.current.length;
      const { content, caret: nextCaret } = insertMention(textRef.current, caret, trigger, path);
      applyText(content);
      requestAnimationFrame(() => {
        const node = textareaRef.current;
        if (!node) return;
        node.focus();
        node.setSelectionRange(nextCaret, nextCaret);
      });
    },
    [applyText, textRef],
  );

  const onPickFile = useCallback(
    (path: string) => {
      insertRef(path, picker?.trigger ?? null);
      setPicker(null);
    },
    [insertRef, picker],
  );

  // 常用语插入（todo 14）：在光标处插入条目文本，走 update() 草稿链路（防抖 PUT），
  // 光标落插入内容之后；不动图片与历史态。焦点由面板 onCloseAutoFocus 归还输入框
  // （focus() 保留 selection），这里只负责 caret 落位
  const insertSnippetText = useCallback(
    (snippet: string) => {
      const el = textareaRef.current;
      const caret = el?.selectionStart ?? textRef.current.length;
      const { content, caret: nextCaret } = insertSnippet(textRef.current, caret, snippet);
      applyText(content);
      requestAnimationFrame(() => {
        const node = textareaRef.current;
        if (!node) return;
        node.setSelectionRange(nextCaret, nextCaret);
      });
    },
    [applyText, textRef],
  );

  // 每次渲染后按内容校正高度（r9：共用 resizeComposerTextarea，先量后写）。
  // composer-jitter 修复（2026-11-08）：校正从 useEffect 改为 useLayoutEffect——
  // passive effect 在浏览器绘制之后才跑，值已更新的那帧先以旧高度绘制一遍（历史区
  // 随之按旧布局跳一次），下一帧才被拉回，即旧档记录的打字/换行抖动；layout effect
  // 在绘制前同步量写，量写与文本变更并入同一视觉帧。增长路径零写入语义不变。
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    resizeComposerTextarea(el);
  });

  // ---------- 斜杠提示派生与行为（docs08-r3 任务 19） ----------

  // 触发与快照：slashOpen 纯派生自 textarea 值；快照在「从不匹配到匹配」的转移帧
  // 记录打开前内容（覆盖 onChange/回填/草稿恢复全部路径——use-draft 恢复不经 update）
  const slashToken = useMemo(() => slashTriggerToken(text), [text]);
  const t = useT();
  // 等待提示条（docs08-r6 任务 12 ①；engine-upgrade 2026-10-30 缺陷 C 双信号）：
  // runState=waiting 且（最近 120s 内有 SSE 帧到达 或 有待答提问卡/权限卡）时明示
  // 「等待中」，消除“回合在跑却没动静”的观感。纯派生渲染，不锁任何输入（排队语义不变）。
  // 静默隐去只在帧静默超阈值且无待答卡时经既有 60s 清扫节拍置抑制标志触发
  // （event-dispatch.sweepWaitingHintSuppression）；分层边界：120s 只作用于提示条
  // 派生条件——runStates/runStateAt 清态语义与 WAITING_STALE_MS 30min 档完全不动
  // （30min 有意从宽：权限等待合法滞留数小时）。
  const lastFrameAt = useSessionsStore((s) => s.lastFrameAt[sessionId]);
  const waitingHintHidden = useSessionsStore((s) => s.waitingHintHidden[sessionId] === true);
  const frameFresh = lastFrameAt !== undefined && Date.now() - lastFrameAt < WAITING_HINT_SILENCE_MS;
  const showWaitingHint =
    runState === "waiting" && !waitingHintHidden && (frameFresh || hasPendingQuestion || permissionLocked);
  // 发送可用性（原在权限锁提前返回之后定义；#23 埋点 effect 需引用，整体上移——
  // 下方 JSX 引用不变，计算与返回路径无关）
  const canSend =
    (text.trim().length > 0 || images.length > 0 || attachments.length > 0 || sendableFileChipCount(fileChips) > 0) &&
    !sending &&
    !hydrationLocked;
  // #23 观测埋点：输入组件状态机迁移——locked/sending/canSend/等待提示显隐任一
  // 变化即记一行（info 级默认可见）。等待提示取证四元组随行携带（帧新鲜/待答提问/
  // 权限锁/最终显隐）：「提示条在不该出现的时机亮起」的幽灵等待态由此定位。
  // fresh 在 effect 内按当下时钟计算（lastFrameAt 每帧都变，进依赖数组会退化为逐帧日志）。
  useEffect(() => {
    diag.info("composer", "state", {
      s: sessionId.slice(0, 8),
      locked: permissionLocked || hydrationLocked,
      sending,
      canSend,
      hint: showWaitingHint,
      fresh: lastFrameAt !== undefined && Date.now() - lastFrameAt < WAITING_HINT_SILENCE_MS,
      q: hasPendingQuestion,
      perm: permissionLocked,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 逐帧量不进依赖，见上注
  }, [sessionId, permissionLocked, hydrationLocked, sending, canSend, showWaitingHint, hasPendingQuestion]);
  const waitingHintNode = showWaitingHint ? (
    <div
      data-testid="composer-waiting-hint"
      className="flex items-center gap-1.5 rounded-lg border bg-muted/30 px-2 py-1 text-xs text-muted-foreground"
    >
      <Hourglass className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">{t("composer.waitingHint")}</span>
    </div>
  ) : null;
  // 引擎条件状态条（engine-ux-visibility 任务 4）：当前会话引擎非就绪才可见（三态文案），
  // 就绪/未知不渲染；纯展示不锁输入，与等待提示条同区位（输入框上方条区）
  const engineStatusBarNode = <EngineStatusBar sessionId={sessionId} />;
  const slashOpen = slashToken !== null && slashDismissedToken !== slashToken;
  const prevTextRef = useRef("");
  useEffect(() => {
    if (slashTriggerToken(prevTextRef.current) === null && slashToken !== null) {
      slashSnapshotRef.current = prevTextRef.current;
    }
    prevTextRef.current = text;
    // document 段 Esc 回退监听读的最新开合态镜像（effect 同步，不在渲染期写 ref）
    slashOpenRef.current = slashOpen;
  }, [text, slashToken, slashOpen]);

  // 取数：下拉开着即取（服务端 60s 按项目缓存，单次 RPC 毫秒级；commands_changed
  // 到达时服务端已失效缓存+版本号 +1，此处据版本号重拉立取新值）；失败静默按空处理
  const slashCommandsVersion = useUiStore((s) => s.slashCommandsVersion);
  useEffect(() => {
    if (!slashOpen || !project) return;
    let active = true;
    api
      .getCommands(project)
      .then((res) => {
        // 面板观测（2026-11-07 报障排查）：成功记 available+三段计数——复现“只加载
        // compact”时诊断面板一行分辨服务端降级 vs 前端渲染层问题
        diag.info("slash", "commands_loaded", {
          project: project.slice(-24),
          available: res.available,
          ext: res.commands.extension.length,
          skill: res.commands.skill.length,
          prompt: res.commands.prompt.length,
        });
        if (active && res.project === project) setSlashData(res);
      })
      .catch((err: unknown) => {
        // 面板观测：失败原因入 diag（旧行为静默置空是排查盲区）
        diag.warn("slash", "commands_failed", {
          project: project.slice(-24),
          message: err instanceof Error ? err.message : String(err),
        });
        // 置空三段：面板显示空态，打字主路径零关联
        if (active) setSlashData(null);
      });
    return () => {
      active = false;
    };
  }, [slashOpen, project, slashCommandsVersion]);

  const slashGroups = useMemo(
    () => (slashData && slashToken !== null ? filterSlashGroups(slashData, slashToken) : EMPTY_SLASH_GROUPS),
    [slashData, slashToken],
  );
  const slashItems = useMemo(() => flattenSlashItems(slashGroups), [slashGroups]);
  // 高亮越界防御（items 收缩后残留大下标）：Enter/渲染都取钳制值
  const safeHighlight = slashItems.length > 0 ? Math.min(slashHighlight, slashItems.length - 1) : 0;

  /** AnchoredPanel onClose（外点/Esc 截停共用）：记下关闭时 token，同 token 不再弹出 */
  const closeSlashHints = useCallback(() => {
    setSlashDismissedToken(slashTriggerToken(textRef.current));
  }, [textRef]);

  /** Esc 专属的输入回退：恢复打开前快照（面板随值派生自动关闭） */
  const revertSlashInput = useCallback(() => {
    const snapshot = slashSnapshotRef.current;
    closeSlashHints();
    applyText(snapshot);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(snapshot.length, snapshot.length);
    });
  }, [closeSlashHints, applyText]);

  // AnchoredPanel 的 Esc 截停在 document 捕获段（stopPropagation）先执行并调 onClose
  //（只关面板不回退）；同节点后注册的本监听仍会收到该按键，在此补 Esc 特有的输入
  // 回退。外点关闭不回退（输入保留，继续输入即 token 变化自动重开）。
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !slashOpenRef.current) return;
      e.preventDefault();
      revertSlashInput();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [revertSlashInput]);

  /** 选择条目：首 token 替换为 /<name>（含尾部空格），光标落末尾；补参数后按普通 prompt 发送 */
  const selectSlashItem = useCallback(
    (item: SlashItem) => {
      const next = slashReplaceToken(textRef.current, item.name);
      applyText(next);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(next.length, next.length);
      });
    },
    [applyText, textRef],
  );

  // anchor 用 state 存 DOM 元素（Task12 契约）：ref callback 挂载即置（历史回填等
  // 不经 onChange 的路径也能锚定），卸载随 busy 分支整体换 UI 时清空
  const textareaRefCb = useCallback((el: HTMLTextAreaElement | null) => {
    textareaRef.current = el;
    setSlashAnchor(el);
  }, []);

  // ---------- 发送 ----------

  /**
   * 发送文本两态入口（todo 14）：
   * - clearInputs:true = 普通发送（键盘/按钮），携带输入框图片与大段文本附件，成功后
   *   清图片/附件/草稿/历史态。附件生命周期铁律（B10）：发送成功后附件条仅本地清空，
   *   绝不 DELETE——prompt 只带绝对路径行，文件留待引擎按需读取（48h 按龄清理兜底）；
   * - clearInputs:false = 常用语直发：只发送该文本，不掺输入框现有内容，也不清空现有
   *   草稿/图片/附件/历史条。两态共用 prompt 调用、appendInputHistory 与 onSent。
   * prompt 体拼接（B10）：用户文本 + 换行 + 每附件一行
   * `[大段文本已保存为附件：<绝对路径>（按需读取）]`——附件正文不进 prompt。
   */
  const sendText = useCallback(
    async (rawText: string, opts: { clearInputs: boolean }) => {
      const trimmed = rawText.trim();
      const imgs = opts.clearInputs ? readSlot().images : undefined;
      const atts = opts.clearInputs ? sendablePasteChips(readSlot().attachments) : [];
      // stale_state 钉死（任务 18）：文件 chip 上传在途时发送门拦截（不排队不吞 chip，
      // 落定后用户再发）——避免路径行缺失的半截发送
      if (opts.clearInputs && hasUploadingFileChip(readSlot().fileChips)) {
        setError(t("composer.fileUploadInFlight"));
        return;
      }
      const fileAtts = opts.clearInputs ? sendableFileChips(readSlot().fileChips) : [];
      // busy 语义定则（docs08-r4 任务 11）：权限锁禁发送；流式态放行（发送变排队）。
      // 水合锁（docs08-r5 任务 6）同禁发送：运行态未知窗口悲观默认阻塞。
      // 排队判定读发送瞬间的 store 流式态与运行态（不经渲染闭包，回合刚结束/开始的窗口也对）
      if (permissionLocked || hydrationLocked || sending) return;
      // 普通发送：文本/图片/附件皆空早退（原校验扩展，有图或有附件无文本仍可发）；直发必须有文本
      if (!trimmed && imgs && imgs.length === 0 && atts.length === 0 && fileAtts.length === 0) return;
      if (!trimmed && !opts.clearInputs) return;
      // /compact 精确解析（docs08-r5 任务 8）：裸命令直调压缩端点后返回——不追加本地
      // 用户气泡、不写输入历史、绝不落入 api.prompt（无此拦截则翻案后的放行命令会被
      // 模型当普通消息伪执行已压缩）；带参数行内明示拒绝（引擎 compact 无参数面）。
      // 命令一经发出即离开输入框（2026-12-14），被明确拒绝（回合进行中、没有可压缩
      // 内容、网络错误、压缩中途失败）才退回原文、错误行内展示；runCompact 压完才
      // 返回，期间 sending 一直锁着（接口 10 秒到期不算失败，见 compact-run.ts）。
      const compactParsed = parseSlashCommand(trimmed);
      if (compactParsed?.name === "compact") {
        if (compactParsed.args !== "") {
          setError(t("composer.compactNoArgs"));
          return;
        }
        setPosting(true);
        setError(null);
        clearDraft();
        setHistory(null);
        try {
          const outcome = await runCompact(sessionId);
          if (outcome) {
            const toast = compactToastText(outcome);
            showToast(t(toast.key, toast.vars), "info");
          }
          onSent();
        } catch (err) {
          applyText(trimmed);
          // 退回的是原样的斜杠命令：候选下拉不重弹（同外点关闭语义），用户改动后才再出
          closeSlashHints();
          setError(err instanceof Error ? err.message : String(err));
        } finally {
          setPosting(false);
        }
        return;
      }
      setPosting(true);
      setError(null);
      try {
        const outgoingImages =
          imgs && imgs.length > 0 ? imgs.map(({ data, mimeType }) => ({ data, mimeType })) : undefined;
        const outgoingText = appendFileAttachmentLines(appendAttachmentLines(trimmed, atts), fileAtts);
        const msgStreaming = useMessagesStore.getState().bySession[sessionId]?.streaming ?? false;
        const rs = useSessionsStore.getState().runStates[sessionId];
        // 已知 running（SSE 权威链）同样转排队（docs08-r5 任务 6：r4 排队语义不回退）
        const queuing = msgStreaming || rs === "running" || rs === "waiting";
        // 采集增强批：发送链起点（点发送→回执→首帧→落定四点计时，不记正文）
        sendTrace.begin(sessionId, { len: outgoingText.length, images: outgoingImages?.length ?? 0, queued: queuing });
        // 排队请求只带 streamingBehavior（spike 铁律；api.prompt 自动剥模型/思考档注入，
        // images 未实测随排队投递、同样省略——图片条保留待下次直发）
        let receipt: PromptReceipt;
        try {
          receipt = await api.prompt(
            sessionId,
            queuing
              ? { text: outgoingText, streamingBehavior: "followUp" }
              : { text: outgoingText, images: outgoingImages },
          );
        } catch (err) {
          if (
            !(err instanceof ApiError && err.status === 409 && err.code === "already_processing")
          )
            throw err;
          // 回合结束瞬间竞态（QA 实测）：本地流式位已翻 false 但服务端单驱动守卫
          // 尚未清位——转排队重试一次（仅 already_processing；navigating 是客户端
          // 瞬态互斥，排队重试同样会被拒且无意义，直接交下方分流轻提示）。spike
          // F2：实例内回合中带 streamingBehavior 一律 queued（跨进程从不 409），排队
          // 是 already processing 的正确动作。
          receipt = await api.prompt(sessionId, { text: outgoingText, streamingBehavior: "followUp" });
        }
        sendTrace.receipt(sessionId, { disposition: receipt.disposition });
        // 缺陷修复（新会话首条用户消息不显示）：prompt 成功即本地乐观入列——首条消息
        // 的服务端事件以路由句柄寻址，handle→durable 映射回填前不入列，靠本地占位；
        // 回执带回真实 id 时即时换 key（消息槽 + 会话行 + 选中态），不等会话行刷新。
        // 入列文本与 prompt 同源（含附件路径行），与引擎落盘消息保持一致。
        const messages = useMessagesStore.getState();
        if (receipt.disposition === "queued" && useQueueStore.getState().takeStartupFailure(sessionId, outgoingText)) {
          // 失败通知先于排队回执到达（2026-11-27 实测：引擎不可用时失败帧 200ms 级先到，
          // 原文已退回输入框、占位无需再挂）：不清草稿不占位，否则会把退回的原文清掉
          // 并留下永挂的占位
        } else if (receipt.disposition === "queued") {
          messages.followLiveTurn(sessionId); // 缺陷 H：发送即回跟活回合（直发/排队同解）
          // 排队接受（回执 queued）：本地排队列表乐观占位（queue_update 确认后转正式
          // 项）。docs08-r7 任务 15：消息流不再插“排队中”占位（单显示源=排队条，
          // 零假象）；投递时服务端 user 帧经载荷身份收敛守卫直接入列。
          // 不动 streaming 态（排队回合同一 run，run 尾才 settle 一次——spike (b)-5）。
          useQueueStore.getState().addPending(sessionId, outgoingText, "followUp");
          // 入队可见反馈：r10 todo 7 起 queue_update 事件行入消息流（event-dispatch wire
          // 层写入 sessionEvents，切页可回看），此处不再弹 toast（双通道去重）。
          if (opts.clearInputs) {
            // 附件路径行已随排队文本投递 → 附件条清空；图片未投递 → 保留待直发
            clearDeliveredChips();
            clearDraft();
            setHistory(null);
            draftBeforeHistoryRef.current = "";
          }
        } else {
          // 缺陷 H（task-10 attempt-7）：发送即回跟活回合——解除切叶留下的显式视图叶
          // 钉（编辑位发送后新分支沿 SSE 推进 leafId，钉住则新消息永不可见）；
          // 直发与排队同解（排队投递落在引擎活跃叶下，钉住同样不可见）
          messages.followLiveTurn(sessionId);
          messages.appendLocalUserEntry(sessionId, outgoingText, outgoingImages);
          // 发消息即上浮（任务 13 ②）：直发乐观入列同时上浮会话行（不等待 onSent /
          // agent_start 刷新）；此刻行仍以当前 sessionId 入键（adopt 在其后才换 key）
          useSessionsStore.getState().floatSessionUp(sessionId);
          if (receipt.streaming) messages.setStreaming(sessionId, true);
          if (typeof receipt.durableSessionId === "string" && receipt.durableSessionId !== sessionId) {
            messages.adoptDurableId(sessionId, receipt.durableSessionId);
            useSessionsStore.getState().adoptSessionId(sessionId, receipt.durableSessionId);
          }
          // 生效模型即时落库（docs08-r6 任务 8 ②④⑤）：直发回执 appliedModel（setModel
          // 成功回模型行）；SSE model_changed 同值幂等收敛。adopt 后按真实 id 入键。
          if (typeof receipt.appliedModel === "string" && receipt.appliedModel) {
            const appliedKey =
              typeof receipt.durableSessionId === "string" && receipt.durableSessionId ? receipt.durableSessionId : sessionId;
            useSessionsStore.getState().setAppliedModel(appliedKey, receipt.appliedModel);
            // 回执归因落消息域（2026-11-01 消息级模型归因补全）：同值写入消息 store
            // 归因表，气泡解析与流式态就近消费；重启/重取后由水合回读兑底，不持久化
            messages.markReceiptModel(appliedKey, receipt.appliedModel);
          }
          if (opts.clearInputs) {
            // 整槽清空：附件仅本地清空，不调 DELETE（文件留引擎按需读取，48h 清理兜底）
            clearSlot();
            clearDraft();
            setHistory(null);
            draftBeforeHistoryRef.current = "";
          }
          // chip 槽随迁（临时 id → 持久 id）：selectedId 换成持久 id 后本组件即以新 key 重挂，
          // 槽不迁则未清空的图片等 chip 丢；放在清空之后，已清空的槽不会被迁回
          if (typeof receipt.durableSessionId === "string" && receipt.durableSessionId !== sessionId) {
            useComposerChipsStore.getState().adoptDurableId(sessionId, receipt.durableSessionId);
          }
        }
        // 输入历史追加（服务端去重、上限 200）；存用户原文（不含附件路径行，回填可编辑）；
        // 空文本不追加（直发也属一次输入）
        if (project && trimmed) void api.appendInputHistory(project, trimmed).catch(() => {});
        onSent();
      } catch (err) {
        if (err instanceof ApiError && err.status === 409 && err.code === "already_processing") {
          // 撞车常驻错误卡（multi-session-parallel T7，IS-4）：会话被外部引擎回合占用
          // （外部 CLI 同开一会话/引擎侧守卫）。进会话消息流合成常驻卡（可回看不自动
          // 消失，对齐 CLI 与既有错误卡形态），非 toast 非瞬时行内；详情含 sessionPath
          // 原样呈现（collisionCardText），缺席回退词典文案。pushError 同文去重不堆叠。
          useMessagesStore
            .getState()
            .pushError(sessionId, collisionCardText(err, t("chat.streamError.sessionBusy")));
        } else if (err instanceof ApiError && err.status === 409 && err.code === "navigating") {
          // 叶导航在途门拒（task-10 attempt-7 侧发现 1）：瞬态忙碌门拒绝走轻提示
          // （switchBusy 同纪律——亚秒级在途态不进常驻错误卡）；草稿保留，导航落定
          // 后重发即可
          showToast(err.message, "info");
        } else {
          // 发送失败入流（对齐 CLI 信息流）：会话上下文内错误不再瞬时提示，常驻错误卡可回看
          useMessagesStore.getState().pushError(sessionId, apiErrorMessage(err, "chat.streamError.sendFailed"));
        }
      } finally {
        setPosting(false);
      }
    },
    [permissionLocked, hydrationLocked, sending, sessionId, project, clearDraft, applyText, closeSlashHints, readSlot, clearSlot, clearDeliveredChips, onSent, showToast, t],
  );

  const send = useCallback(() => sendText(textRef.current, { clearInputs: true }), [sendText, textRef]);

  // 常用语直发（todo 14）：只发送条目文本（clearInputs:false），不动输入框既有内容
  const sendSnippetNow = useCallback(
    (snippet: string) => {
      void sendText(snippet, { clearInputs: false });
    },
    [sendText],
  );

  const abort = useCallback(async () => {
    try {
      await api.abort(sessionId);
    } catch (err) {
      showToast(apiErrorMessage(err, "composer.interruptFailed"), "error");
    } finally {
      onAborted();
    }
  }, [sessionId, onAborted, showToast]);

  const stopClick = useCallback(() => {
    // 后台态停止钮（r10 任务 12 设计语义，r11 todo 11 经 spike 实证维持）：纯后台任务
    // 态点停只提示不调 abort——引擎对后台任务无终止协议面，真实调用 abort 也是 no-op
    // （200 后 runState 恒 background_running、任务进程存活，实测悬持至自然终局，
    // 取证：.omo/evidence/r11/task-10-abort-spike.md §3.3/§3.4）。误读防护：在此改
    // 成真实 abort 无效果，除非引擎先补后台任务终止协议；叠加流式回合时 abort 仍
    // 作用于当前回合（stopIntent 判定）
    if (stopIntent(runState, queueAvailable) === "background-hint") {
      showToast(t("composer.backgroundTaskHint"));
      return;
    }
    void abort();
  }, [runState, queueAvailable, abort, showToast, t]);

  // ---------- 图片 ----------

  const addImageFiles = useCallback(
    async (files: File[]) => {
      const accepted: ImageAttachment[] = [];
      for (const file of files) {
        const problem = validateImageFile(file, imageInlineMaxBytes);
        if (problem) {
          showToast(problem, "error");
          continue;
        }
        try {
          const dataUrl = await readFileAsDataUrl(file);
          accepted.push({
            id: nextImageId(),
            data: dataUrlToBase64(dataUrl),
            mimeType: file.type || "image/png",
          });
        } catch {
          showToast(t("composer.imageReadFailed"), "error");
        }
      }
      if (accepted.length === 0) return;
      const room = MAX_IMAGES - readSlot().images.length;
      if (room <= 0) {
        showToast(t("composer.imageLimit", { n: MAX_IMAGES }), "error");
        return;
      }
      if (accepted.length > room) showToast(t("composer.imageLimitKept", { n: MAX_IMAGES, kept: room }), "error");
      setImages([...readSlot().images, ...accepted.slice(0, room)]);
    },
    [showToast, setImages, readSlot, t, imageInlineMaxBytes],
  );

  const removeImage = useCallback(
    (id: string) => setImages(readSlot().images.filter((img) => img.id !== id)),
    [setImages, readSlot],
  );

  /** 粘贴 chip POST（零点击，docs08-r7 任务 3）：成功落就绪态（name/path 填充，勾选框
   * 保持勾选=随消息作为附件发送）；chip 已被抢先取消勾选/叉除/发送清空时孤儿文件
   * best-effort DELETE（静默，48h 按龄清理兑底）。失败回退（内容永不丢）：chip 出列，
   * 原文经 insertSnippetText 立即插入光标处 + toast。 */
  const uploadPasteAttachment = useCallback(
    async (id: string, content: string) => {
      try {
        const res = await api.postAttachment(sessionId, { content });
        const settled = settlePasteChip(readSlot().attachments, id, res.name, res.path);
        setAttachments(settled.chips);
        if (settled.orphan) {
          void api.removeAttachment(sessionId, res.path).catch(() => {});
        }
      } catch (err) {
        const { chips, detached } = detachPasteChip(readSlot().attachments, id);
        setAttachments(chips);
        if (detached) {
          insertSnippetText(detached.content);
          requestAnimationFrame(() => textareaRef.current?.focus());
        }
        showToast(apiErrorMessage(err, "composer.attachmentSaveFailed"), "error");
      }
    },
    [sessionId, readSlot, setAttachments, insertSnippetText, showToast],
  );

  // ---------- 通用文件附件（docs08 2026-10-23/24 批次任务 18） ----------

  /** 文件 chip POST（二进制通道）：成功落就绪态（path 填充）；chip 已被抢先移除/发送
   * 清空时孤儿文件 best-effort DELETE；失败落 failed 态（chip 保留供重试）。 */
  const uploadFileAttachment = useCallback(
    async (id: string) => {
      const file = readSlot().fileSources.get(id);
      if (!file) return;
      try {
        const res = await api.postBinaryAttachment(sessionId, file, file.name);
        const settled = settleFileChip(readSlot().fileChips, id, res.path);
        setFileChips(settled.chips);
        if (settled.orphan) {
          void api.removeAttachment(sessionId, res.path).catch(() => {});
        }
      } catch (err) {
        setFileChips(failFileChip(readSlot().fileChips, id, apiErrorMessage(err, "composer.fileUploadFailed")));
      }
    },
    [sessionId, readSlot, setFileChips],
  );

  /** 非图片文件入口（粘贴/选择共用）：空文件与超限（当前配置上限）跳过 + toast
   * （重试也必败，不出 chip）；其余挂上传中 chip 后立即 POST */
  const addFileFiles = useCallback(
    (files: File[]) => {
      for (const file of files) {
        if (file.size === 0) {
          showToast(t("composer.fileEmptySkipped"), "error");
          continue;
        }
        if (file.size > fileAttachmentMaxBytes) {
          showToast(t("composer.fileTooLarge", { name: file.name, limit: Math.round(fileAttachmentMaxBytes / 1024 / 1024) }), "error");
          continue;
        }
        const id = nextFileChipId();
        setFileSource(id, file);
        setFileChips(
          startFileChip(readSlot().fileChips, { id, name: file.name, bytes: file.size, path: "", stage: "uploading", error: "" }),
        );
        void uploadFileAttachment(id);
      }
    },
    [showToast, t, readSlot, setFileChips, setFileSource, uploadFileAttachment, fileAttachmentMaxBytes],
  );

  /** 失败重试：回上传中态后重新 POST（重用槽里保留的原始 File） */
  const retryFileChip = useCallback(
    (id: string) => {
      setFileChips(resetFileChip(readSlot().fileChips, id));
      void uploadFileAttachment(id);
    },
    [readSlot, setFileChips, uploadFileAttachment],
  );

  /** 文件 chip 移除：本地即删 + 源 Map 清理；就绪态另发 DELETE（失败 toast；48h 按龄
   * 清理兑底）；发送成功清空条绝不走这里 */
  const removeFileChip = useCallback(
    (id: string) => {
      const { chips, detached } = detachFileChip(readSlot().fileChips, id);
      setFileChips(chips);
      deleteFileSource(id);
      if (detached && detached.stage === "ready" && detached.path !== "") {
        void api.removeAttachment(sessionId, detached.path).catch((err: unknown) => {
          showToast(apiErrorMessage(err, "composer.attachmentCleanupFailed"), "error");
        });
      }
    },
    [sessionId, readSlot, setFileChips, deleteFileSource, showToast],
  );

  const onPaste = useCallback(
    (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      // 粘贴分流（任务 18）：剪贴板文件按类型分拆——图片走内联链路（B10 不改语义，
      // 分流是任务 19），其余任意格式挂文件 chip 走二进制附件通道；混合剪贴板
      //（图片+文件）两路各自行处理
      const files = Array.from(e.clipboardData.files);
      if (files.length > 0) {
        e.preventDefault();
        const images = files.filter((f) => f.type.startsWith("image/"));
        const others = files.filter((f) => !f.type.startsWith("image/"));
        // 粘贴图片发送方式（任务 20）：系统配置档路由——auto/inline 走内联 images 链路
        // （auto = 现状，引擎侧无模型能力分流面）；attach 改走二进制附件 chip 通道
        // （同非图片文件链路，POST 成功后作为附件引用路径随消息发送）
        if (images.length > 0) {
          if (pasteImageMode === "attach") addFileFiles(images);
          else void addImageFiles(images);
        }
        if (others.length > 0) void addFileFiles(others);
        return;
      }
      // 大段文本（docs08-r7 任务 3）：text/plain 超 4KB 拦截默认粘贴，零点击立即挂
      // 上传中 chip（POST 在途，勾选框默认勾选）；阈值内（含恰好 4096 字节）走浏览器
      // 默认行为不动
      const text = e.clipboardData.getData("text/plain");
      if (text && pasteExceedsThreshold(text)) {
        e.preventDefault();
        const id = nextPasteChipId();
        setAttachments(
          startPasteChip(readSlot().attachments, {
            id,
            name: "",
            path: "",
            content: text,
            bytes: utf8ByteLength(text),
            stage: "uploading",
          }),
        );
        void uploadPasteAttachment(id, text);
      }
    },
    [addImageFiles, addFileFiles, readSlot, setAttachments, uploadPasteAttachment, pasteImageMode],
  );

  // ---------- 大段粘贴零点击三态（docs08-r7 任务 3） ----------

  /** 取消勾选（三态之二）：原文经 insertSnippetText 立即插入光标处且 chip 消失；
   * 就绪 chip 即刻 best-effort DELETE（失败静默——内容已回插，文件另有 48h 按龄清理
   * 兑底）；上传中 chip 无路径可删，落定时按孤儿清理。 */
  const uncheckPasteAttachment = useCallback(
    (id: string) => {
      const { chips, detached } = detachPasteChip(readSlot().attachments, id);
      setAttachments(chips);
      if (!detached) return;
      insertSnippetText(detached.content);
      requestAnimationFrame(() => textareaRef.current?.focus());
      if (detached.stage === "ready" && detached.path !== "") {
        void api.removeAttachment(sessionId, detached.path).catch(() => {});
      }
    },
    [sessionId, readSlot, setAttachments, insertSnippetText],
  );

  /** chip 显式移除：本地即删 + fire DELETE（失败 toast；文件另有 48h 按龄清理兜底）。
   * 发送成功清空条绝不走这里（附件留存供引擎按需读取）。 */
  const removeAttachment = useCallback(
    (id: string) => {
      const target = readSlot().attachments.find((a) => a.id === id);
      setAttachments(readSlot().attachments.filter((a) => a.id !== id));
      if (target) {
        void api.removeAttachment(sessionId, target.path).catch((err: unknown) => {
          showToast(apiErrorMessage(err, "composer.attachmentCleanupFailed"), "error");
        });
      }
    },
    [sessionId, readSlot, setAttachments, showToast],
  );

  // ---------- 输入历史 ----------

  /** 回填历史条目（可编辑）：文本进草稿链路，光标移到末尾；按钮入口时顺带聚焦 */
  const backfill = useCallback(
    (content: string) => {
      applyText(content);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(content.length, content.length);
      });
    },
    [applyText],
  );

  const openHistory = useCallback(async () => {
    // busy 语义定则（docs08-r4 任务 11）：历史翻阅仅权限锁拦（流式态放行）
    if (!project || permissionLocked || sending) return;
    let items: InputHistoryItem[];
    try {
      ({ items } = await api.listInputHistory(project, 200));
    } catch {
      return; // 无历史/网络失败静默不打扰
    }
    if (items.length === 0) return;
    draftBeforeHistoryRef.current = textRef.current;
    setHistory({ items, index: 0 });
    backfill(items[0].content);
  }, [project, permissionLocked, sending, backfill, textRef]);

  const historyOlder = useCallback(() => {
    if (!history) return;
    const next = stepHistoryIndex(history.index, "older", history.items.length);
    if (next === null || next === history.index) return;
    backfill(history.items[next].content);
    setHistory({ ...history, index: next });
  }, [history, backfill]);

  const historyNewer = useCallback(() => {
    if (!history) return;
    const next = stepHistoryIndex(history.index, "newer", history.items.length);
    if (next === null) {
      // 越过最新一条：退出历史态并还原进入前的草稿（取消浏览不动用户原稿）
      backfill(draftBeforeHistoryRef.current);
      setHistory(null);
      return;
    }
    backfill(history.items[next].content);
    setHistory({ ...history, index: next });
  }, [history, backfill]);

  const closeHistory = useCallback(() => {
    // Esc 收起：仅退出翻阅态，保留当前（已回填/已编辑）文本，不还原
    setHistory(null);
  }, []);

  const onKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (e.nativeEvent.isComposing) return;
      // 键入 @ 弹出文件选择器（todo 20）：preventDefault 后自行插入字符——
      // 弹窗打开时 radix Dialog 会立刻抢走焦点，浏览器默认插入会误落进弹窗搜索框
      if (e.key === "@") {
        const el = e.currentTarget;
        if (el.selectionStart === el.selectionEnd) {
          e.preventDefault();
          const pos = el.selectionStart;
          applyText(el.value.slice(0, pos) + "@" + el.value.slice(el.selectionEnd));
          openPicker(pos);
        }
        return;
      }
      // 斜杠下拉在场且有可选项时 ↑/↓ 归导航（优先于历史翻阅）：高亮循环移动，
      // 并标记「用户已明确导航」。回车只在已明确导航后确认高亮项（首 token 替换后
      // 值含空格，下拉随值派生自动关闭）；未导航（含默认高亮首项从未动过）或无命
      // 中时不消费按键——Enter 冒泡落正常发送路径，未知斜杠命令原文发出，由命令
      // 门在发送期对不支持命令行内明示。
      if (slashOpen && slashItems.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          slashNavigatedRef.current = true;
          setSlashHighlight((i) => (i + 1) % slashItems.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          slashNavigatedRef.current = true;
          setSlashHighlight((i) => (i - 1 + slashItems.length) % slashItems.length);
          return;
        }
        if (e.key === "Enter" && slashNavigatedRef.current) {
          e.preventDefault();
          selectSlashItem(slashItems[safeHighlight]!);
          return;
        }
      }
      // 手机档回车一律换行（软键盘无 Ctrl，发送只靠发送钮），不读发送方式设置
      if (!isCompact && isSendKey(e, sendMode)) {
        e.preventDefault();
        void send();
        return;
      }
      if (e.key === "ArrowUp") {
        if (history) {
          e.preventDefault();
          historyOlder();
          return;
        }
        const el = e.currentTarget;
        // 仅光标位于首行且无选区时调出历史：多行内容/选中文本时 ↑ 是正常光标移动；
        // 移动端软键盘不产生 ArrowUp 键，触屏走历史按钮入口
        if (el.selectionStart === el.selectionEnd && !el.value.slice(0, el.selectionStart).includes("\n")) {
          e.preventDefault();
          void openHistory();
        }
        return;
      }
      if (e.key === "ArrowDown" && history) {
        e.preventDefault();
        historyNewer();
        return;
      }
      if (e.key === "Escape" && history) {
        e.preventDefault();
        closeHistory();
      }
    },
    [history, send, historyOlder, historyNewer, closeHistory, openHistory, openPicker, applyText, slashOpen, slashItems, safeHighlight, selectSlashItem, sendMode, isCompact],
  );

  // ---------- 权限锁形态（原 busy 整锁：权限未决禁一切输入动作，语义不放宽） ----------
  // 流式态不再走整锁（docs08-r4 任务 11）：输入保留、发送变排队、停止钮移入正常形态

  if (permissionLocked) {
    return (
      <div className="mx-auto flex w-full max-w-3xl items-center justify-between gap-2 pb-[max(env(safe-area-inset-bottom),8px)] text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <span className="inline-block size-1.5 animate-pulse rounded-full bg-primary" aria-hidden />
          {t("composer.lockedHint")}
        </span>
        <button
          type="button"
          data-testid="abort-btn"
          onClick={() => void abort()}
          className="flex min-h-11 items-center gap-1.5 rounded-lg border px-3 text-xs text-destructive transition-colors hover:bg-destructive/10"
        >
          <Square className="size-3" />
          {t("composer.stopGeneration")}
        </button>
      </div>
    );
  }

  // 发送中忙碌态（docs08-r7 任务 13）：POST 在途时发送钮呼吸（busy-pulse），
  // 桌面/手机双分支同源；禁用态语义不变，仅叠加视觉节奏
  const sendBusyCls = sending ? " animate-busy-pulse" : "";

  // ---------- 桌面/手机共享子树（docs08-r4 任务 7）：两分支同源，仅容器排布不同 ----------

  const historyBar = history ? (
    <div
      data-testid="history-bar"
      className="flex items-center gap-1.5 rounded-lg border bg-muted/40 px-1.5 py-1 text-xs text-muted-foreground"
    >
      <button
        type="button"
        data-testid="history-prev"
        aria-label={t("composer.historyOlder")}
        onClick={historyOlder}
        className="flex size-11 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-muted"
      >
        <ChevronUp className="size-4" />
      </button>
      <span className="shrink-0 tabular-nums">
        {history.index + 1}/{history.items.length}
      </span>
      <span className="min-w-0 flex-1 truncate">{historyPreview(history.items[history.index])}</span>
      <span className="hidden shrink-0 sm:inline">{t("composer.historyEscHint")}</span>
      <button
        type="button"
        data-testid="history-next"
        aria-label={t("composer.historyNewer")}
        onClick={historyNewer}
        className="flex size-11 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-muted"
      >
        <ChevronDown className="size-4" />
      </button>
    </div>
  ) : null;
  const imageStrip =
    images.length > 0 ? (
      <div className="flex gap-2 overflow-x-auto overscroll-x-contain py-0.5" data-testid="image-strip">
        {images.map((img) => (
          <div key={img.id} data-testid="image-thumb" className="relative size-16 shrink-0">
            <img
              src={`data:${img.mimeType};base64,${img.data}`}
              alt={t("composer.pendingImageAlt")}
              className="size-16 rounded-lg border object-cover"
            />
            <button
              type="button"
              aria-label={t("composer.imageRemove")}
              data-testid="image-thumb-remove"
              onClick={() => removeImage(img.id)}
              className="absolute -top-2.5 -right-2.5 flex size-11 items-center justify-center rounded-full border bg-background text-muted-foreground shadow-sm transition-colors hover:text-destructive"
            >
              <X className="size-4" />
            </button>
            {/* 发送方式徽标（任务 20）：粘贴即见去向。图片 chip 只在内联链路出现
             * （attach 档已改走附件 chip），auto 档按实际判定显示内联说明 */}
            <span
              data-testid="image-chip-mode"
              className="absolute inset-x-0 bottom-0 rounded-b-lg bg-background/80 px-1 text-[10px] leading-4 text-muted-foreground"
            >
              {pasteImageMode === "attach" ? t("composer.imageChipAttach") : t("composer.imageChipInline")}
            </span>
          </div>
        ))}
      </div>
    ) : null;
  const attachmentStrip =
    attachments.length > 0 ? (
      <div className="flex gap-2 overflow-x-auto overscroll-x-contain py-0.5" data-testid="attachment-strip">
        {attachments.map((att) => (
          <div
            key={att.id}
            data-testid="attachment-chip"
            className="flex h-11 min-w-0 shrink-0 items-center gap-1.5 rounded-lg border bg-muted/40 px-2 text-xs"
          >
            {att.stage === "uploading" ? (
              <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden />
            ) : (
              <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            )}
            <span className="max-w-44 truncate" title={att.path || undefined}>
              {att.stage === "uploading" ? formatPasteKb(att.bytes) : att.name}
            </span>
            {/* 三态勾选框（docs08-r7 任务 3）：恒勾选展示——取消勾选=文本立即插入输入框
                且 chip 消失（无重勾路径，chip 随取消即卸载）；aria 兼作 tooltip（OC 全站原则） */}
            <input
              type="checkbox"
              data-testid="attachment-chip-toggle"
              aria-label={t("composer.pasteAttachKeep")}
              title={t("composer.pasteAsTextHint")}
              checked
              onChange={() => uncheckPasteAttachment(att.id)}
              className="size-4 shrink-0 cursor-pointer accent-primary"
            />
            <button
              type="button"
              aria-label={t("composer.attachmentRemove")}
              data-testid="attachment-chip-remove"
              onClick={() => removeAttachment(att.id)}
              className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-destructive"
            >
              <X className="size-4" />
            </button>
          </div>
        ))}
      </div>
    ) : null;
  // 文件附件三态 chip 条（任务 18）：uploading=旋转图标 + 文件名·体积；ready=文件
  // 图标 + 文件名（title 路径）；failed=警示图标 + 错误文案 + 重试/移除双钮
  const fileAttachmentStrip =
    fileChips.length > 0 ? (
      <div className="flex gap-2 overflow-x-auto overscroll-x-contain py-0.5" data-testid="file-attachment-strip">
        {fileChips.map((fc) => (
          <div
            key={fc.id}
            data-testid="file-attachment-chip"
            data-stage={fc.stage}
            className="flex h-11 min-w-0 shrink-0 items-center gap-1.5 rounded-lg border bg-muted/40 px-2 text-xs"
          >
            {fc.stage === "uploading" ? (
              <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" aria-hidden />
            ) : fc.stage === "failed" ? (
              <TriangleAlert className="size-4 shrink-0 text-destructive" aria-hidden />
            ) : (
              <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            )}
            <span
              className="max-w-44 truncate"
              title={fc.stage === "ready" ? fc.path : fc.error || fc.name || undefined}
            >
              {fc.stage === "uploading"
                ? `${fc.name} · ${formatPasteKb(fc.bytes)}`
                : fc.stage === "failed"
                  ? fc.name
                  : fc.name}
            </span>
            {fc.stage === "failed" ? (
              <button
                type="button"
                aria-label={t("composer.fileRetry")}
                title={fc.error}
                data-testid="file-attachment-retry"
                onClick={() => retryFileChip(fc.id)}
                className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground"
              >
                <RotateCcw className="size-4" />
              </button>
            ) : null}
            <button
              type="button"
              aria-label={t("composer.attachmentRemove")}
              data-testid="file-attachment-remove"
              onClick={() => removeFileChip(fc.id)}
              className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-destructive"
            >
              <X className="size-4" />
            </button>
          </div>
        ))}
      </div>
    ) : null;
  // 低频工具按钮本体：桌面工具条与手机"更多"工具行共用（仅收纳位置不同，逻辑零改动）。
  // docs08-r5 任务 9：常用语钮拆出为独立钮（snippetButton）——手机档常驻胶囊内
  // 一步直达，桌面档仍排在工具行末位（顺序/形态零改动）。
  const toolButtons = (
    <>
      <button
        type="button"
        data-testid="history-btn"
        aria-label={t("composer.historyAria")}
        title={t("composer.historyTitle")}
        aria-pressed={history !== null}
        onClick={() => (history ? closeHistory() : void openHistory())}
        className={`flex size-11 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-muted ${
          history ? "bg-muted text-foreground" : "text-muted-foreground"
        }`}
      >
        <History className="size-5" />
      </button>
      <button
        type="button"
        data-testid="at-btn"
        aria-label={t("composer.fileRefAria")}
        title={t("composer.fileRefTitle")}
        disabled={!project}
        onClick={() => openPicker(null)}
        className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted disabled:pointer-events-none disabled:opacity-50"
      >
        <AtSign className="size-5" />
      </button>
      <button
        type="button"
        data-testid="attach-btn"
        aria-label={t("composer.attachAddAria")}
        title={t("composer.attachAddTitle")}
        onClick={() => attachInputRef.current?.click()}
        className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted"
      >
        <Paperclip className="size-5" />
      </button>
      <button
        type="button"
        data-testid="image-btn"
        aria-label={t("composer.imageAddAria")}
        title={t("composer.imageAddTitle")}
        onClick={() => fileInputRef.current?.click()}
        className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted"
      >
        <ImagePlus className="size-5" />
      </button>
    </>
  );
  // 常用语钮（docs08-r5 任务 9）：桌面在工具行末位（size-11 方角），手机常驻胶囊内
  // 左端第一位（size-9 圆形，与 "+" 同形态）——一步直达下拉
  const snippetButtonNode = (buttonClass: string) => (
    <button
      type="button"
      data-testid="snippet-btn"
      aria-label={t("composer.snippetButton")}
      title={t("composer.snippetButton")}
      aria-expanded={snippetDropdownOpen}
      onClick={(e) => {
        setSnippetAnchor(e.currentTarget);
        setSnippetDropdownOpen((v) => !v);
      }}
      className={buttonClass}
    >
      <MessageSquareText className="size-5" />
    </button>
  );
  const snippetButtonMd = snippetButtonNode(
    `flex size-11 shrink-0 items-center justify-center rounded-lg transition-colors hover:bg-muted ${
      snippetDropdownOpen ? "bg-muted text-foreground" : "text-muted-foreground"
    }`,
  );
  const snippetButtonSm = snippetButtonNode(
    `flex size-9 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-muted ${
      snippetDropdownOpen ? "bg-muted text-foreground" : "text-muted-foreground"
    }`,
  );
  const errorLine = error ? (
    <p className="text-xs text-destructive" data-testid="composer-error">
      {error}
    </p>
  ) : null;
  const fileInputNode = (
    <input
      ref={fileInputRef}
      type="file"
      multiple
      data-testid="composer-file-input"
      className="hidden"
      onChange={(e) => {
        // 选择器开放任意格式（任务 18）：图片走内联链路不变，其余挂文件 chip 走
        // 二进制附件通道；不再限制 accept（无 accept 即全格式）
        const files = Array.from(e.target.files ?? []);
        e.target.value = "";
        const images = files.filter((f) => f.type.startsWith("image/"));
        const others = files.filter((f) => !f.type.startsWith("image/"));
        if (images.length > 0) void addImageFiles(images);
        if (others.length > 0) void addFileFiles(others);
      }}
    />
  );
  const attachInputNode = (
    <input
      ref={attachInputRef}
      type="file"
      multiple
      data-testid="composer-attach-input"
      className="hidden"
      onChange={(e) => {
        // #29：附件入口选中的一切（含图片）都走二进制附件 chip，不进模型
        const files = Array.from(e.target.files ?? []);
        e.target.value = "";
        if (files.length > 0) addFileFiles(files);
      }}
    />
  );
  const filePickerNode =
    picker?.open && project ? (
      <FilePickerDialog
        open
        onOpenChange={(open) => {
          if (!open) setPicker(null);
        }}
        project={project}
        onPick={onPickFile}
      />
    ) : null;
  const slashHintsNode =
    slashOpen && slashAnchor ? (
      <SlashHints
        anchor={slashAnchor}
        groups={slashGroups}
        highlight={safeHighlight}
        onSelect={selectSlashItem}
        onClose={closeSlashHints}
      />
    ) : null;
  const snippetDropdownNode =
    snippetDropdownOpen && snippetAnchor ? (
      <SnippetDropdown
        anchor={snippetAnchor}
        onClose={closeSnippetDropdown}
        project={project}
        // busy 语义定则（docs08-r4 任务 11）：仅权限锁禁直发——流式态直发转排队
        busy={permissionLocked}
        sending={sending}
        // 手机档 inline 流内（docs08-r5 任务 9）：胶囊上方条区渲染，与斜杠提示同区；
        // 桌面锚定档不受影响（缺省 sheet 值只在窄视口生效）
        mobilePresentation={isCompact ? "inline" : "sheet"}
        // 插入：先收下拉再走草稿链路；rAF 焦点回输入框（排队晚于 insertSnippetText
        // 的 caret 落位 rAF，focus() 保留 selection）
        onInsert={(content) => {
          closeSnippetDropdown();
          insertSnippetText(content);
          requestAnimationFrame(() => textareaRef.current?.focus());
        }}
        // 直发：收下拉后走 sendText(clearInputs:false)，不动既有草稿/图片/历史
        onSendNow={(content) => {
          closeSnippetDropdown();
          sendSnippetNow(content);
        }}
        onViewAll={() => {
          closeSnippetDropdown();
          setSnippetOpen(true);
        }}
      />
    ) : null;
  const snippetPanelNode = snippetOpen ? (
    <SnippetPanelDialog
      open
      onOpenChange={(open) => {
        if (!open) setSnippetOpen(false);
      }}
      project={project}
      // busy 语义定则（docs08-r4 任务 11）：仅权限锁禁直发——流式态直发转排队
      actionDisabled={snippetActionDisabled(permissionLocked, sending)}
      onInsert={(content) => {
        insertSnippetText(content);
        setSnippetOpen(false);
      }}
      onSendNow={(content) => {
        setSnippetOpen(false);
        sendSnippetNow(content);
      }}
      // 关闭后焦点回输入框（radix 默认回触发钮）；插入光标已在 insertSnippetText
      // 的 rAF 中落位，focus() 保留现有 selection
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        textareaRef.current?.focus();
      }}
    />
  ) : null;

  // 排队模式切换钮已退役（2026-11-18，双档同删）：见上方 queueMode 注释。
  // 停止钮（流式态保留，abort 语义不变：中断当前回合；排队项挂起待下次发送——spike (b)-6）。
  // docs08-r6 任务 6 ①：可见性从 queueAvailable 扩为保守并集 interruptible
  // （queueAvailable || runState running/waiting || hasPendingQuestion），手机/桌面双档
  // 经同一工厂都出——死局（runState 停 idle/waiting 且无流式态）也有中断逃逸口
  const stopButtonNode = (buttonClass: string) =>
    interruptible ? (
      <button
        type="button"
        data-testid="abort-btn"
        aria-label={t("composer.stopGeneration")}
        title={runState === "background_running" ? t("composer.backgroundTaskHint") : t("composer.stopTitle")}
        onClick={stopClick}
        className={buttonClass}
      >
        <Square className={runState === "background_running" && !queueAvailable ? "size-4 text-violet-500" : "size-4"} />
      </button>
    ) : null;
  const stopButtonSm = stopButtonNode(
    "flex size-9 shrink-0 items-center justify-center rounded-xl border border-border text-destructive transition-colors hover:bg-destructive/10",
  );
  const stopButtonMd = stopButtonNode(
    "flex size-11 shrink-0 items-center justify-center rounded-lg border border-border text-destructive transition-colors hover:bg-destructive/10",
  );

  // ---------- 手机档（<sm）上下结构输入区（docs08-r4 任务 7；docs08-r5 任务 9；
  // ---------- docs08-r6 任务 13 重排：上行 textarea 整行宽（自适应增高），下行功能钮+发送） ----------
  // 参考在线 OpenChamber 390 实拍（.omo/evidence/docs08-r5/task-9-oc-390-*.png 与
  // docs08-r4-notes/openchamber-mobile-390-input.png）。任务 13 用户拍板：胶囊三圆钮
  // 同行挤占输入宽度的形态退役，改为上下两行——上行 textarea 占满整行（自增高不变，
  // 单行汉字容量提升）；下行常用语/收纳/分支树 + 停止/发送（排队模式切换钮
  // 2026-11-18 退役）。上方各条（历史/图片/
  // 附件/粘贴 chip）、聚焦收起、visualViewport 键盘、草稿、斜杠内联、图片附件条、
  // 粘贴转附件全链路不变；桌面档零改动。
  if (isCompact) {
    return (
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-1.5 pb-[max(env(safe-area-inset-bottom),8px)]">
        {historyBar}
        {imageStrip}
        {attachmentStrip}
        {fileAttachmentStrip}
        {waitingHintNode}
        {engineStatusBarNode}
        {toolsOpen && (
          <div className="flex flex-wrap items-center gap-1" data-testid="composer-tools-row">
            {toolButtons}
            {/* 手机档思考档选择已并入底栏中间模型区（2026-11-03 三稿双内联按钮），工具行不再挂 */}
          </div>
        )}
        {/* 斜杠提示（任务 7）与常用语下拉（任务 9）均为 inline 档：输入区上方条区流内渲染 */}
        {slashHintsNode}
        {snippetDropdownNode}
        {/* 上行：textarea 整行宽（testid 沿用 composer-capsule，等待提示/中断口等既有断言不随重排漂移）；
            右上角模型胶囊已退役（2026-11-03：模型信息迁底栏中间模型区） */}
        {/* 「笔记」胶囊（2026-11-28）：骑在 textarea 右上角的上边框线上（一半在框外一半在框内），
            输入框整行宽度都可输入；不放进框内——那会让右侧整块无法打字 */}
        <div data-testid="composer-capsule" className="relative">
          <textarea
            ref={textareaRefCb}
            data-testid="composer-input"
            value={text}
            rows={1}
            placeholder={t("composer.placeholderTeachMobile")}
            disabled={sending}
            onChange={(e) => applyText(e.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onFocus={() => setToolsOpen(false)}
            className="max-h-48 min-h-9 w-full resize-none overflow-y-auto rounded-xl border border-input bg-background px-2.5 py-2 text-sm outline-none transition-colors placeholder:text-muted-foreground focus:border-ring focus:ring-3 focus:ring-ring/50 disabled:opacity-50"
          />
          <button
            type="button"
            data-testid="composer-notes-btn"
            aria-label={t("notes.sheet.capsuleAria")}
            title={t("notes.sheet.capsuleAria")}
            aria-expanded={notesSheetOpen}
            onClick={() => setNotesSheetOpen(true)}
            className="absolute -top-3.5 right-2 z-10 flex h-7 items-center gap-1 rounded-full border border-border bg-background px-2 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground before:absolute before:-inset-1.5"
          >
            <NotebookPen className="size-3.5" />
            {t("notes.panelTitle")}
          </button>
        </div>
        <div className="flex items-center gap-1">
          {snippetButtonSm}
          <button
            type="button"
            data-testid="composer-more-btn"
            aria-label={t("composer.moreAria")}
            title={t("composer.moreTitle")}
            aria-expanded={toolsOpen}
            onClick={() => setToolsOpen((v) => !v)}
            className={`flex size-9 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-muted ${
              toolsOpen ? "bg-muted text-foreground" : "text-muted-foreground"
            }`}
          >
            <Plus className="size-5" />
          </button>
          {/* 分支树入口（2026-11-18 迁入底栏左组，slot 由 chat-view 注入） */}
          {treeSlot}
          {/* 底栏模型区靠右（2026-11-18 手机反馈：原 openchamber 居中式改贴右组，
              居中在左组/右组轻重不均时视觉失衡）；flex-1 占位把左组与模型区/右组分开 */}
          <div className="flex min-w-0 flex-1 justify-end">
            <ComposerModelInfo pendingEffect={modelPendingEffect} />
          </div>
          <div className="ml-auto flex items-center gap-1">
            {stopButtonSm}
            <button
              type="button"
              data-testid="send-btn"
              aria-label={queueAvailable ? t("composer.sendQueuedAria") : t("composer.sendAria")}
              title={queueAvailable ? t("composer.sendQueuedTitle") : t("composer.sendAria")}
              disabled={!canSend}
              onClick={() => void send()}
              className={`flex size-9 shrink-0 items-center justify-center rounded-full transition-colors disabled:pointer-events-none disabled:opacity-50 ${
                canSend ? "bg-accent text-accent-foreground hover:bg-muted" : "bg-muted text-muted-foreground"
              }${sendBusyCls}`}
            >
              <ArrowUp className="size-5" />
            </button>
          </div>
        </div>
        {fileInputNode}
        {attachInputNode}
        {errorLine}
        {filePickerNode}
        {/* snippetDropdownNode 已在上方条区渲染（docs08-r5 任务 9），不重复挂载 */}
        {snippetPanelNode}
        {notesSheetOpen && <NotesSheet onClose={closeNotesSheet} />}
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-1.5 pb-[max(env(safe-area-inset-bottom),8px)]">
      {historyBar}
      {imageStrip}
      {attachmentStrip}
      {fileAttachmentStrip}
      {waitingHintNode}
      {engineStatusBarNode}
      {/* todo 13：textarea 整行占满（自增高不变），工具按钮独立成行放下方 */}
      <textarea
        ref={textareaRefCb}
        data-testid="composer-input"
        value={text}
        rows={1}
        placeholder={`${t("composer.placeholderTeach")} · ${t(sendModePlaceholderKey(sendMode))}`}
        disabled={sending}
        onChange={(e) => applyText(e.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        className="max-h-48 min-h-11 w-full resize-none overflow-y-auto rounded-lg border border-input bg-transparent px-3 py-2.5 text-sm outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50"
      />
      {fileInputNode}
        {attachInputNode}
      <div className="flex items-center gap-1">
        <div className="flex shrink-0 items-center gap-1">
          {/* 分支树入口（2026-11-18 迁入工具行行首，slot 由 chat-view 注入） */}
          {treeSlot}
          {toolButtons}
          {/* 常用语钮仍居工具行末位（docs08-r5 任务 9：仅手机档迁出，桌面零改动） */}
          {snippetButtonMd}
        </div>
        {/* 模型区靠右（2026-11-18 与手机档同步：原 openchamber 居中式改贴右组）。
            流式态（docs08-r4 任务 11）：停止钮插队发送钮左侧，发送变排队语义
            （排队模式切换钮 2026-11-18 退役，steer 经排队条「立即发送」） */}
        <div className="flex min-w-0 flex-1 justify-end">
          <ComposerModelInfo pendingEffect={modelPendingEffect} />
        </div>
        <div className="ml-auto flex min-w-0 items-center gap-1">
          {stopButtonMd}
          {/* 发送钮降视觉比重：outline 风格，仅 canSend 时 accent 填充 */}
          <button
            type="button"
            data-testid="send-btn"
            aria-label={queueAvailable ? t("composer.sendQueuedAria") : t("composer.sendAria")}
            title={queueAvailable ? t("composer.sendQueuedTitle") : t("composer.sendTitle", { keys: sendKeyLabels(sendMode).join(" / ") })}
            disabled={!canSend}
            onClick={() => void send()}
            className={`flex size-11 shrink-0 items-center justify-center rounded-lg border transition-colors disabled:pointer-events-none disabled:opacity-50 ${
              canSend
                ? "border-border bg-accent text-accent-foreground hover:bg-muted dark:border-input"
                : "border-border bg-background text-muted-foreground hover:bg-muted dark:border-input dark:bg-input/30"
            }${sendBusyCls}`}
          >
            <ArrowUp className="size-5" />
          </button>
          {/* 发送方式快捷切换（2026-11-28）：与设置页「发送方式」分区同 kv 同 store，仅桌面档
              （手机档回车恒换行，此设置无意义故不挂）；点圆钮仍是发送，箭头只开菜单 */}
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-testid="send-mode-trigger"
                aria-label={t("composer.sendModeMenuAria")}
                title={t("composer.sendModeMenuAria")}
                className="flex h-11 w-6 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <ChevronDown className="size-3.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" style={{ width: "14rem" }}>
              {SEND_MODE_OPTIONS.map((opt) => (
                <DropdownMenuItem
                  key={opt.value}
                  data-testid={`send-mode-option-${opt.value}`}
                  className={opt.value === sendMode ? "font-medium" : undefined}
                  onSelect={() => void persistSendMode(opt.value)}
                >
                  {t(opt.labelKey)}
                  {opt.value === sendMode && <Check className="ml-auto size-4" />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      {errorLine}
      {filePickerNode}
      {slashHintsNode}
      {snippetDropdownNode}
      {snippetPanelNode}
    </div>
  );
}
