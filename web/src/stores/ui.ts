// UI 全局域：连接状态、抽屉开关、模型选择、轻提示。
import { create } from "zustand";
import type { ModelInfo, ProjectMeta } from "@/lib/api";
import type { ProjectSortMode, SessionSortMode } from "@/components/session-list/global-list-data";
import type { TagDisplayMode } from "@/components/session-list/tag-data";
import type { SendMode } from "@/lib/shortcuts";
import type {
  FileRevealRequest,
  FileTarget,
  QuickPreviewGroup,
  QuickPreviewItem,
  QuickPreviewRequest,
  QuickPreviewScope,
  QuickPreviewContext,
  QuickPreviewOrigin,
} from "@/lib/file-target";
import {
  alignGroupIndex,
  loadQuickPreviewScope,
  makeQuickPreviewRequest,
  saveQuickPreviewScope,
} from "@/lib/file-target";
import { buildSessionPreviewGroup, buildSessionSequence } from "@/lib/quick-preview-scope";
import { usePreviewHistoryStore } from "@/stores/preview-history";

export type ConnectionStatus = "online" | "reconnecting";

/** 设置页分组标识（settings-page-nav 任务 1） */
export type SettingsGroupId = "project" | "model" | "appearance" | "integration" | "system";

export interface Toast {
  id: number;
  kind: "info" | "error";
  text: string;
}

/** 通知历史记录（2026-11-05 #10）：toast 弹出同时入环形缓冲，设置页「通知记录」可回看。
 * 内存态不落库（刷新即清）；info 与 error 都入（error 关闭后也可找回）。 */
export interface ToastNotification {
  id: number;
  kind: "info" | "error";
  text: string;
  ts: number;
}

/** 外链入口（todo 26）：服务端 kv 配置（键 external-git-url / external-files-url），
 * 未配置为 null 时对应入口隐藏——"未提交变更"页签是核心自有功能不受影响。 */
export interface ExternalLinks {
  gitUrl: string | null;
  filesUrl: string | null;
}

/** 思考块默认展开（docs08-r5 任务 13）：meta_kv 键，字符串 "true"/"false" 存储
 * （PUT /api/settings 只收字符串），缺省 false；bootstrap 读 GET /api/settings 填充，
 * 设置弹层"对话"分区改档即 PUT，跨设备一致不落 localStorage。 */
export const THINKING_EXPANDED_KV = "chat.thinkingDefaultExpanded";

/** 标签全局展示模式（todo 20 v2）：meta_kv 键，"text"|"grid" 字符串存储，缺省 text
 * （文字徽标，历史形态）；行级标签 display 覆盖之上才是全局档（rowTagDisplayMode）。 */
export const TAG_DISPLAY_MODE_KV = "tags.displayMode";

/** 站点名覆盖（2026-11-03 前端小修 A）：meta_kv 键，非空字符串覆盖服务端 env 注入默认
 * （UL_OMO_WEBUI_SITE_NAME 降为部署默认）；留空/缺省回退 env 注入值。 */
export const SITE_NAME_KV = "ui.siteName";

/** 总览笔记块显示条数（2026-11-07 平铺直编批）：meta_kv 键，整数 1..20，缺省 3；
 * 块内步进器就地调节，全局生效（换端不丢，服务端 kv 持久化）。 */
export const OVERVIEW_NOTES_COUNT_KV = "ui.overviewNotesCount";
export const DEFAULT_OVERVIEW_NOTES_COUNT = 3;
export const MAX_OVERVIEW_NOTES_COUNT = 20;
export function parseOverviewNotesCount(raw: string | null | undefined): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= MAX_OVERVIEW_NOTES_COUNT ? n : DEFAULT_OVERVIEW_NOTES_COUNT;
}

/** 站点名消费取值：kv 优先（trim 后非空）> env 注入默认；两者皆无 → null（不渲染） */
export function resolveSiteName(kv: string | null | undefined, injected: string | null): string | null {
  const fromKv = kv?.trim();
  if (fromKv) return fromKv;
  return injected;
}

/** 粘贴图片发送方式（任务 20）：meta_kv 键，"auto"|"attach"|"inline" 字符串存储，缺省 auto。
 * auto = 按引擎现状直接内联（引擎侧无模型能力分流面）；
 * attach = 图片粘贴改走二进制附件 chip 通道；inline = 强制内联。 */
export const PASTE_IMAGE_MODE_KV = "composer.pasteImageMode";

export type PasteImageMode = "auto" | "attach" | "inline";

/** 仅精确 "attach"/"inline" 视为对应档；键缺失/其他任何值回退 attach（2026-11-08 用户定调缺省不进模型） */
export function parsePasteImageMode(raw: string | null | undefined): PasteImageMode {
  // #29：键缺失/非法回退 attach（2026-11-08 用户定调"优先不进模型"）；存量显式存的档位（含 auto）不动
  return raw === "attach" || raw === "inline" || raw === "auto" ? raw : "attach";
}

/** 发送方式（2026-11-28 发送方式可设置）：meta_kv 键，"ctrl-enter"|"enter" 字符串存储，
 * 缺省 ctrl-enter。ctrl-enter = 桌面输入区仅 Ctrl/⌘+Enter 发送，回车与 Shift+Enter 换行；
 * enter = 回车发送，Shift+Enter 换行。手机档回车恒换行不读此档。bootstrap 读
 * GET /api/settings 填充，设置页「发送方式」分区与桌面发送钮旁下拉共同消费（判定与
 * 键位语义在 lib/shortcuts）。 */
export const SEND_MODE_KV = "composer.sendMode";

/** 仅精确 "enter" 视为回车发送；键缺失/其他任何值回退 ctrl-enter（缺省不发） */
export function parseSendMode(raw: string | null | undefined): SendMode {
  return raw === "enter" ? "enter" : "ctrl-enter";
}

// ---------- 上传上限三档（2026-11-20 设置页可调批） ----------
// 与服务端 server/src/api/attachments.ts 同键同口径（MB 整数字符串，1..1024，
// 非法回退缺省）：文件附件 10、图片内联 5、大段文本粘贴 1（历史硬编码值定缺省）。
// 服务端逐请求读 kv 强制（文本/二进制通道），前端预检值经 bootstrap 从同一 kv 下发。

export const UPLOAD_LIMIT_MB_MIN = 1;
export const UPLOAD_LIMIT_MB_MAX = 1024;
export const FILE_ATTACHMENT_MAX_MB_KV = "composer.fileAttachmentMaxMb";
export const IMAGE_INLINE_MAX_MB_KV = "composer.imageInlineMaxMb";
export const TEXT_PASTE_MAX_MB_KV = "composer.textPasteMaxMb";
export const DEFAULT_FILE_ATTACHMENT_MAX_MB = 10;
export const DEFAULT_IMAGE_INLINE_MAX_MB = 5;
export const DEFAULT_TEXT_PASTE_MAX_MB = 1;

/** 上限解析：整数字符串 MB，1..1024；键缺失/空串/非整数/越界回退缺省（与服务端
 * parseUploadLimitMb 同口径，双端各自实现单一契约） */
export function parseUploadLimitMb(raw: string | null | undefined, fallbackMb: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= UPLOAD_LIMIT_MB_MIN && n <= UPLOAD_LIMIT_MB_MAX ? n : fallbackMb;
}

/** 仅 "grid" 视为色格；键缺失/其他任何值回退 text（缺省文字，与历史行为一致） */
export function parseTagDisplayMode(raw: string | null | undefined): TagDisplayMode {
  return raw === "grid" ? "grid" : "text";
}

/** 仅精确 "true" 视为开启；键缺失/空串/其他任何值回退 false（缺省折叠，与历史行为一致） */
export function parseThinkingExpanded(raw: string | null | undefined): boolean {
  return raw === "true";
}

/** 用法提示显示开关（docs08 2026-10-22 批次任务 25）：meta_kv 键，字符串 "false"=关；
 * 键缺失/其他任何值一律视为开（缺省开，计划口径）。bootstrap 读 GET /api/settings 填充，
 * 设置弹层「提示」分区改档即 PUT，跨设备一致不落 localStorage。 */
export const TIPS_ENABLED_KV = "tips.enabled";

/** 仅精确 "false" 视为关闭；键缺失/空串/其他任何值回退 true（缺省开） */
export function parseTipsEnabled(raw: string | null | undefined): boolean {
  return raw !== "false";
}

interface UiState {
  /** SSE 连接状态（todo 14 写入；初始 online） */
  connection: ConnectionStatus;
  /** ≤768px 侧栏抽屉开关 */
  drawerOpen: boolean;
  projects: ProjectMeta[];
  /** GET /api/models 结果（顶栏模型下拉数据源；todo 22） */
  models: ModelInfo[];
  /** 列表是否已完成过一次加载（空列表也是有效的"确认为空"结果；初始/加载失败为 false）。
   * 发送防呆只在 true 且列表为空时拦截——加载失败是"未知"而非"确认为空"，不误伤发送。 */
  modelsLoaded: boolean;
  /** CLI 收藏（GET /api/models favorites，"provider/model" 归一）；
   * 模型弹层顶部收藏组数据源（webui 侧收藏管理暂缺，只读展示 CLI 侧收藏）。 */
  favoriteModels: string[];
  /** CLI 收藏档位映射（思考档三链 C）："provider/model" → 收藏时的思考档（无后缀 null）。
   * 旧服务端未下发时为空映射（收藏切换不动档位，与旧口径同） */
  favoriteLevels: Record<string, string | null>;
  /** 专属提示词映射（GET /api/models promptPresets，"provider/model" → preset 名）：
   * 输入框模型区专属提示词徽标数据源；旧服务端未下发时为空对象（无徽标）。 */
  promptPresets: Record<string, string | null>;
  /** 当前选中模型 "provider/model"（项目切换时应用该项目 preferred_model 偏好） */
  selectedModel: string | null;
  /** 当前选中思考档（W2 todo 8）：项目切换时应用该项目 preferredThinkingLevel 偏好；
   * 引擎 thinking_level_changed 同会话回显同步（显示层，不落偏好）。null = 未选
   * （chip 显示"默认"，prompt 不注入 thinkingLevel）。 */
  selectedThinkingLevel: string | null;
  /** 输入区模型选择弹层开关（W2 todo 8）：chip 点击与 shell 的 Ctrl+L 快捷键共用——
   * 键盘监听在 shell、弹层在 composer，跨组件状态落 store。 */
  modelPickerOpen: boolean;
  /** 快捷键帮助对话框开关（docs08-r7 任务 12）：顶栏帮助钮与 shell 的 ?/Ctrl+K
   * 触发共用，键盘监听在 shell、对话框挂 topbar，跨组件状态落 store（同上款）。 */
  shortcutsHelpOpen: boolean;
  /** 设置全屏页开关（r9 2026-10-26 批次任务 9）：顶栏设置钮与设置页返回钮共用，
   * 跨组件状态落 store（同 shortcutsHelpOpen 款）；全屏页由 shell 条件渲染。 */
  settingsPageOpen: boolean;
  /** 设置页当前分组（settings-page-nav 任务 1）：分组导航选中态，
   * 跨组件状态落 store（同 settingsPageOpen 款）；不持久化，打开页缺省 project。 */
  settingsGroup: SettingsGroupId;
  /** 外链入口配置（bootstrap 读 GET /api/settings 填充；设置弹层 PUT 更新） */
  externalLinks: ExternalLinks;
  /** 侧栏项目排序档位（C16 todo 9）：meta_kv sidebar.projectSort 持久（缺省 activity），
   * bootstrap 读 GET /api/settings 填充，设置弹层改档即 PUT；不落 localStorage（跨设备一致）。 */
  projectSort: ProjectSortMode;
  /** 手动顺序（C16 todo 9）：meta_kv sidebar.projectOrder 的 JSON 路径数组解析结果；
   * 拖拽/上移下移后本地先行更新再异步落 kv。 */
  projectOrder: string[];
  /** 会话排序档位（排序三模式 2026-11-09）：meta_kv sidebar.sessionSort 持久
   * （缺省 auto）；bootstrap 读 GET /api/settings 填充，设置页改档即 PUT。
   * auto=活跃优先（置顶标记不参与）；pin=置顶提前；manual=组内拖拽自定义序。 */
  sessionSort: SessionSortMode;
  /** 会话手动顺序：meta_kv sidebar.sessionOrder 的 JSON id 数组解析结果；
   * 拖拽/上移下移后本地先行更新再异步落 kv（全局 id 数组，消费时按组过滤）。 */
  sessionOrder: string[];
  /** 思考块默认展开（docs08-r5 任务 13）：meta_kv chat.thinkingDefaultExpanded 持久
   * （缺省 false）；ThinkingBlock 挂载时读快照，改设置不影响已挂载块（瞬态语义）。 */
  thinkingDefaultExpanded: boolean;
  /** 标签全局展示模式（todo 20 v2）：meta_kv tags.displayMode 持久（缺省 text）；
   * 行级渲染面（侧栏行/切换 sheet）消费，筛选/选择/管理面永远文字+色点不读此档。 */
  tagDisplayMode: TagDisplayMode;
  /** 用法提示显示开关（docs08 2026-10-22 批次任务 25）：meta_kv tips.enabled 持久
   * （缺省开）；空态提示卡与设置「提示」分区共同消费。 */
  tipsEnabled: boolean;
  /** 粘贴图片发送方式：meta_kv composer.pasteImageMode 持久（缺省 attach=优先不进模型，#29）；
   * composer onPaste 路由与图片 chip 徽标共同消费。 */
  pasteImageMode: PasteImageMode;
  /** 发送方式：meta_kv composer.sendMode 持久（缺省 ctrl-enter）；composer 发送判定、
   * 占位提示、发送钮旁下拉、帮助面板键位与设置页分区共同消费。 */
  sendMode: SendMode;
  /** 上传上限三档（MB，kv composer.*MaxMb 持久，缺省 10/5/1）：composer 预检消费
   * （文件附件 chip 出列门与图片内联校验门），服务端同 kv 强制；设置页改档即 PUT。 */
  fileAttachmentMaxMb: number;
  imageInlineMaxMb: number;
  textPasteMaxMb: number;
  /** 站点名覆盖（kv ui.siteName，缺省 null=回退 env 注入默认）；
   * 顶栏小字/标签页标题与设置页共同消费（resolveSiteName 取值）。 */
  siteName: string | null;
  /** 总览笔记块显示条数（kv ui.overviewNotesCount，缺省 3，上限 20）：平铺直编批 */
  overviewNotesCount: number;
  /** 斜杠命令集版本号（批次三）：commands_changed 帧到达即 +1，composer 下拉
   *  开着时据此重拉 getCommands（服务端缓存已被同事件失效，立取新值） */
  slashCommandsVersion: number;
  /** 输入框回填注入，按会话存（速清批 27c；2026-11-28 改按会话：此前全局一份且用完不作废，
   *  切换会话后输入框重建会把最后一条回填再写一遍，原文串进别的会话并存成草稿）：排队条
   *  「编辑」撤销后取回文本、启动期排队失败退回原文；ifEmpty：仅输入框为空时回填。
   *  目标会话的输入框取走即作废（写入或因非空放弃），不会带到别的会话 */
  composerInjects: Record<string, { text: string; ifEmpty?: boolean }>;
  /** 回填注入的变化信号：每注入一条 +1，输入框据此检查自己会话的那条（同文本重复注入也能触发） */
  composerInjectSeq: number;
  /** 草稿回填信号（session-branching todo 8）：编辑重发/从此此处分支 putDraft 落库后
   *  bump，输入框（use-draft）按 sessionId 命中重拉服务端草稿回填。单一回填源纪律
   *  （F20）：信号只触发拉取，文本永远来自服务端草稿，不经内存直传；空才回填守卫
   *  （canRestoreRef）在 use-draft 重拉时同款生效。 */
  draftRefill: { sessionId: string; seq: number } | null;
  toasts: Toast[];
  notifications: ToastNotification[];

  setConnection(status: ConnectionStatus): void;
  setDrawerOpen(open: boolean): void;
  toggleDrawer(): void;
  setProjects(projects: ProjectMeta[]): void;
  setModels(models: ModelInfo[], promptPresets?: Record<string, string | null>): void;
  setFavoriteModels(models: string[], favoriteLevels?: Record<string, string | null>): void;
  /** 列表进入加载中/加载失败的中性态：清空且不标记"确认为空"（发送防呆 fail-open） */
  resetModels(): void;
  setSelectedModel(model: string | null): void;
  setSelectedThinkingLevel(level: string | null): void;
  /** 思考档三链 B：显式手选路径（档位弹层/收藏档位）——置位 userPickedThinking */
  pickThinkingLevel(level: string | null): void;
  /** 程序化档位链落定后清手选标记（回显恢复同步） */
  clearUserPickedThinking(): void;
  /** 引擎回显不覆盖手选的判定位（思考档三链 B） */
  userPickedThinking: boolean;
  setModelPickerOpen(open: boolean): void;
  setShortcutsHelpOpen(open: boolean): void;
  setSettingsPageOpen(open: boolean): void;
  setSettingsGroup(group: SettingsGroupId): void;
  /** 文件管理全屏页开关（builtin-file-management 任务 1）：同 settingsPageOpen 款，
   *  顶栏入口钮与页面返回钮共用，跨组件状态落 store；全屏页由 shell 条件渲染。 */
  filesPageOpen: boolean;
  setFilesPageOpen(open: boolean): void;
  /** 文件面板定位请求（2026-12-01 聊天路径预览）：聊天链接点击 → 右栏切 files 页签并展开，
   *  侧面板/全屏页消费后走同一条打开路径；seq 每次自增，同路径连点也重新定位。 */
  fileReveal: FileRevealRequest | null;
  requestFileReveal(target: FileTarget, isDirectory?: boolean): void;
  /** 右栏路径列表“定位到消息”（2026-12-20）：消息列表滚到该条目并闪一下；path 带上时把该条目里
 *  对应的路径链接点亮（一条消息多个路径时区分）；未加载的只提示 */
  messageJump: { entryId: string; seq: number; path?: { target: FileTarget; display: string } } | null;
  requestMessageJump(entryId: string, path?: { target: FileTarget; display: string }): void;
  /** 分支页签定位请求（分支体验第三批 T5，2026-12-18）：分叉点「查看全部分支」→ 右栏
   *  切 branches 页签并展开；seq 每次自增（连点也重新切回页签）。 */
  branchReveal: { seq: number } | null;
  requestBranchReveal(): void;
  /** 快速预览层请求（全屏模态，shell 挂载一次）：null = 关闭。2026-12-03 改为列表 + 索引；2026-12-04 双范围：
   *  openQuickPreview 接单条或同组列表（笔记附件清单等）只有本消息组；openQuickPreviewGroups 另携会话组
   *  （聊天路径跨消息切换）；shiftQuickPreview 左右切换当前范围，到头停；setQuickPreviewScope 切换范围
   *  （记住选择），当前条目在新范围里对齐 */
  quickPreview: QuickPreviewRequest | null;
  openQuickPreview(item: QuickPreviewItem | QuickPreviewItem[], index?: number, context?: QuickPreviewContext, origin?: QuickPreviewOrigin): void;
  openQuickPreviewGroups(message: QuickPreviewGroup, session: QuickPreviewGroup | null, context?: QuickPreviewContext): void;
  /** 会话组刷新（预览层发现已加载的消息窗口变了时调）：重收会话组，当前条目对齐 */
  refreshQuickPreviewSession(): void;
  shiftQuickPreview(delta: number): void;
  /** 跳到当前范围组内的指定游标（2026-12-19 预览框“只看正文”跳过工具条目用）；越界夹紧，同位不动 */
  jumpQuickPreview(index: number): void;
  setQuickPreviewScope(scope: QuickPreviewScope): void;
  /** 预览框里改“只看正文”（2026-12-19）：只写预览框自己的记忆（面板来源的预览框不显示这个勾选项） */
  setQuickPreviewTextOnly(value: boolean): void;
  closeQuickPreview(): void;
  setExternalLinks(links: ExternalLinks): void;
  setProjectSort(sort: ProjectSortMode): void;
  setProjectOrder(order: string[]): void;
  setSessionSort(sort: SessionSortMode): void;
  setSessionOrder(order: string[]): void;
  setThinkingDefaultExpanded(expanded: boolean): void;
  setTagDisplayMode(mode: TagDisplayMode): void;
  setTipsEnabled(enabled: boolean): void;
  setPasteImageMode(mode: PasteImageMode): void;
  setSendMode(mode: SendMode): void;
  setUploadLimits(limits: Partial<Pick<UiState, "fileAttachmentMaxMb" | "imageInlineMaxMb" | "textPasteMaxMb">>): void;
  setSiteName(name: string | null): void;
  setOverviewNotesCount(n: number): void;
  bumpSlashCommandsVersion(): void;
  injectComposerDraft(sessionId: string, text: string, opts?: { ifEmpty?: boolean }): void;
  /** 取走本会话的回填（没有则 null）；取走即作废 */
  takeComposerInject(sessionId: string): { text: string; ifEmpty?: boolean } | null;
  bumpDraftRefill(sessionId: string): void;
  /** 输入框当前是否有字（按会话，use-draft 随文本同步；2026-12-18 撤回回填前置判断：
 *  非空时不写服务端草稿，避免守卫只保可见输入而草稿已被覆盖） */
  composerHasText: Record<string, boolean>;
  setComposerHasText(sessionId: string, hasText: boolean): void;
  /** 分支树展开记忆（按会话，不持久化；2026-12-19 模式合一）：记的是展开的段（按段首轮 id）。
 *  浮层与右栏页签共享同一份；无分叉会话首次加载时默认把唯一那段展开（ensureTreeExpanded） */
  treeExpandedBySession: Record<string, string[]>;
  toggleTreeExpanded(sessionId: string, segmentId: string): void;
  ensureTreeExpanded(sessionId: string, segmentIds: string[]): void;
  showToast(text: string, kind?: "info" | "error"): void;
  dismissToast(id: number): void;
  clearNotifications(): void;
  // —— 通知中心（全局错误聚合，方案 A）：无会话上下文的 error toast 改入此通道 ——
  // 条目不自动消失、可回看；同文本错误去重合并计数（同类连续错误不刷屏）；最新在前。
  globalNotifs: GlobalNotif[];
  notifCenterOpen: boolean;
  pushGlobalError(text: string): void;
  dismissGlobalNotif(text: string): void;
  clearGlobalErrors(): void;
  setNotifCenterOpen(open: boolean): void;
}

/** 通知中心条目：text 为去重键（同文本合并），count 累加，ts 取最后一次发生时间 */
export interface GlobalNotif {
  text: string;
  count: number;
  ts: number;
}

/** 入口角标计数：全部条目次数求和（清空归零；条目常驻所以不做已读态） */
export const selectGlobalNotifCount = (s: { globalNotifs: GlobalNotif[] }): number =>
  s.globalNotifs.reduce((acc, n) => acc + n.count, 0);


// 轻提示栈（docs08 2026-10-25 用户反馈）：底部同列堆叠至多 MAX_TOASTS 条，各自独立关闭，
// 文字可选中可复制（点文字本体不触发任何动作）。info 各自计时自动消失（timer 按 id 归档）；
// error 常驻直到显式关闭（遗漏错误比多看一眼代价高）。超限丢最旧并 console.warn 留痕。
const MAX_TOASTS = 3;
// 2026-11-05 #10：3.2s→8s——黑框提示经常没来得及看就消失；历史记录同步兑底（丢失可回看）
const INFO_TOAST_MS = 8000;
// 环形缓冲：超出丢最旧（与 toast 栈的丢最旧同语义，但历史层无需 console.warn——本身就可回看容量边界）
const MAX_NOTIFICATIONS = 200;
const toastTimers = new Map<number, ReturnType<typeof setTimeout>>();
let toastSeq = 0;

function clearToastTimer(id: number): void {
  const timer = toastTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    toastTimers.delete(id);
  }
}

/** 左右切换与跳转共用：当前范围组内换游标（夹紧、同位不动），并把所在范围的组游标同步 */
function setQuickPreviewIndex(cur: QuickPreviewRequest, requested: number): void {
  if (cur.items.length < 2) return;
  const next = Math.min(Math.max(0, requested), cur.items.length - 1);
  if (next === cur.index) return;
  const group = { items: cur.items, index: next };
  useUiStore.setState({
    quickPreview: {
      ...cur,
      index: next,
      message: cur.scope === "message" ? group : cur.message,
      session: cur.scope === "session" && cur.session !== null ? group : cur.session,
    },
  });
}

export const useUiStore = create<UiState>()((set, get) => ({
  connection: "online",
  drawerOpen: false,
  projects: [],
  models: [],
  modelsLoaded: false,
  promptPresets: {},
  favoriteModels: [],
  favoriteLevels: {},
  selectedModel: null,
  selectedThinkingLevel: null,
  userPickedThinking: false,
  modelPickerOpen: false,
  shortcutsHelpOpen: false,
  settingsPageOpen: false,
  settingsGroup: "project",
  filesPageOpen: false,
  fileReveal: null,
  messageJump: null,
  branchReveal: null,
  quickPreview: null,
  externalLinks: { gitUrl: null, filesUrl: null },
  projectSort: "activity",
  projectOrder: [],
  sessionSort: "auto",
  sessionOrder: [],
  thinkingDefaultExpanded: false,
  tagDisplayMode: "text",
  tipsEnabled: true,
  pasteImageMode: "auto",
  sendMode: "ctrl-enter",
  fileAttachmentMaxMb: DEFAULT_FILE_ATTACHMENT_MAX_MB,
  imageInlineMaxMb: DEFAULT_IMAGE_INLINE_MAX_MB,
  textPasteMaxMb: DEFAULT_TEXT_PASTE_MAX_MB,
  siteName: null,
  overviewNotesCount: DEFAULT_OVERVIEW_NOTES_COUNT,
  slashCommandsVersion: 0,
  composerInjects: {},
  composerInjectSeq: 0,
  draftRefill: null,
  composerHasText: {},
  treeExpandedBySession: {},
  toasts: [],
  notifications: [],
  globalNotifs: [],
  notifCenterOpen: false,

  setConnection: (status) => set({ connection: status }),
  setDrawerOpen: (open) => set({ drawerOpen: open }),
  toggleDrawer: () => set((s) => ({ drawerOpen: !s.drawerOpen })),
  setProjects: (projects) => set({ projects }),
  setModels: (models, promptPresets = {}) => set({ models, modelsLoaded: true, promptPresets }),
  setFavoriteModels: (favoriteModels, favoriteLevels = {}) => set({ favoriteModels, favoriteLevels }),
  resetModels: () => set({ models: [], modelsLoaded: false, favoriteModels: [], favoriteLevels: {}, promptPresets: {} }),
  setSelectedModel: (model) => set({ selectedModel: model }),
  setSelectedThinkingLevel: (level) => set({ selectedThinkingLevel: level }),
  // 思考档三链 B：显式手选路径（composer 档位弹层 / 收藏档位填充）置位——引擎
  // thinking_level_changed 回显不再覆盖显示；程序化链（回退链/项目偏好/引擎默认）
  // 走 setSelectedThinkingLevel + clearUserPickedThinking，回显照常同步
  pickThinkingLevel: (level) => set({ selectedThinkingLevel: level, userPickedThinking: true }),
  clearUserPickedThinking: () => set({ userPickedThinking: false }),
  setModelPickerOpen: (open) => set({ modelPickerOpen: open }),
  setShortcutsHelpOpen: (open) => set({ shortcutsHelpOpen: open }),
  setSettingsPageOpen: (open) => set({ settingsPageOpen: open }),
  setSettingsGroup: (group) => set({ settingsGroup: group }),
  setFilesPageOpen: (open) => set({ filesPageOpen: open }),
  requestFileReveal: (target, isDirectory) => set((s) => ({ fileReveal: { target, seq: (s.fileReveal?.seq ?? 0) + 1, ...(isDirectory ? { isDirectory: true } : {}) } })),
  requestMessageJump: (entryId, path) => set((s) => ({ messageJump: { entryId, seq: (s.messageJump?.seq ?? 0) + 1, ...(path === undefined ? {} : { path }) } })),
  requestBranchReveal: () => set((s) => ({ branchReveal: { seq: (s.branchReveal?.seq ?? 0) + 1 } })),
  openQuickPreview: (item, index = 0, context, origin = "message") =>
    set((s) => ({
      quickPreview: makeQuickPreviewRequest(
        { items: Array.isArray(item) ? item : [item], index },
        null,
        (s.quickPreview?.seq ?? 0) + 1,
        "message",
        context ?? null,
        origin,
      ),
    })),
  openQuickPreviewGroups: (message, session, context) => {
    const scope = loadQuickPreviewScope();
    set((s) => ({
      quickPreview: makeQuickPreviewRequest(message, session, (s.quickPreview?.seq ?? 0) + 1, scope, context ?? null),
    }));
    // 2026-12-11：会话范围只收已加载的消息，不再为预览自动往回翻历史——更早没加载的由预览层
    // 给提示小图标，不补缺（口径：界面只展示最近的数据，任何路径都不把整个会话拉进页面）
  },
  shiftQuickPreview: (delta) => {
    const cur = get().quickPreview;
    if (cur === null) return;
    setQuickPreviewIndex(cur, cur.index + delta);
  },
  jumpQuickPreview: (index) => {
    const cur = get().quickPreview;
    if (cur === null) return;
    setQuickPreviewIndex(cur, index);
  },
  setQuickPreviewScope: (scope) => {
    set((s) => {
      const cur = s.quickPreview;
      // 空的会话组不可切（2026-12-19 白屏事故：切到空组后当前条目为 undefined）
      if (cur === null || cur.scope === scope || (scope === "session" && (cur.session === null || cur.session.items.length === 0))) return s;
      saveQuickPreviewScope(scope);
      if (scope === "session" && cur.session !== null) {
        const session = { items: cur.session.items, index: alignGroupIndex(cur.session, cur.items[cur.index]!, cur.index) };
        return { quickPreview: { ...cur, scope, items: session.items, index: session.index, session } };
      }
      const message = { items: cur.message.items, index: alignGroupIndex(cur.message, cur.items[cur.index]!, cur.message.index) };
      return { quickPreview: { ...cur, scope: "message", items: message.items, index: message.index, message } };
    });
  },
  setQuickPreviewTextOnly: (value) => {
    usePreviewHistoryStore.getState().setPreviewTextOnly(value);
  },
  refreshQuickPreviewSession: () =>
    set((s) => {
      const cur = s.quickPreview;
      if (cur === null || cur.context === null) return s;
      if (cur.origin === "panel") {
        // 右栏来源：序列 = 列表当前显示（按右栏的去重 / 只看正文），窗口边界变了重收，游标按当前条目身份对上；
        // 重收到空序列由 PreviewModalGate 兜底关框
        const prefs = usePreviewHistoryStore.getState();
        const items = buildSessionPreviewGroup(cur.context.sessionId, cur.context.project, { dedupe: prefs.dedupe, textOnly: prefs.textOnly });
        if (items === null) return s;
        const current = cur.items[cur.index] ?? null;
        const index = current === null ? 0 : alignGroupIndex({ items, index: 0 }, current, 0);
        return { quickPreview: { ...cur, items, index, message: { items, index } } };
      }
      if (cur.origin === "tool") {
        // 工具卡片来源：整个会话序列（按出现顺序、不去重），游标按当前条目对上
        const items = buildSessionSequence(cur.context.sessionId, cur.context.project);
        if (items === null) return s;
        const current = cur.items[cur.index] ?? null;
        const index = current === null ? 0 : alignGroupIndex({ items, index: 0 }, current, 0);
        return { quickPreview: { ...cur, items, index, message: { items, index } } };
      }
      // 聊天链接来源的“整个会话”范围 = 整个会话序列（正文 + 工具卡片，按出现顺序、不去重；2026-12-20 用户定稿），
      // 预览框自己的“只看正文”在切换时再过滤；窗口边界变了重收、游标按当前条目对上
      const items = buildSessionSequence(cur.context.sessionId, cur.context.project);
      if (items === null) return s;
      // 整表为空（已加载窗口里一条路径都没有）时不挂：挂了会多出一个“只看本消息”开关，勾了就切进空组
      if (items.length === 0) return { quickPreview: { ...cur, session: null, scope: "message" } };
      const current = cur.items[cur.index] ?? null;
      const message = { items: cur.message.items, index: cur.message.index };
      const session = { items, index: alignGroupIndex({ items, index: 0 }, current ?? message.items[message.index]!, 0) };
      if (cur.scope === "session") return { quickPreview: { ...cur, items, index: session.index, session } };
      return { quickPreview: { ...cur, session } };
    }),
  closeQuickPreview: () => set({ quickPreview: null }),
  setExternalLinks: (links) => set({ externalLinks: links }),
  setProjectSort: (sort) => set({ projectSort: sort }),
  setProjectOrder: (order) => set({ projectOrder: order }),
  setSessionSort: (sort) => set({ sessionSort: sort }),
  setSessionOrder: (order) => set({ sessionOrder: order }),
  setThinkingDefaultExpanded: (thinkingDefaultExpanded) => set({ thinkingDefaultExpanded }),
  setTagDisplayMode: (tagDisplayMode) => set({ tagDisplayMode }),
  setTipsEnabled: (tipsEnabled) => set({ tipsEnabled }),
  setPasteImageMode: (pasteImageMode) => set({ pasteImageMode }),
  setSendMode: (sendMode) => set({ sendMode }),
  setUploadLimits: (limits: Partial<Pick<UiState, "fileAttachmentMaxMb" | "imageInlineMaxMb" | "textPasteMaxMb">>) =>
    set(limits),
  setSiteName: (siteName) => set({ siteName }),
  setOverviewNotesCount: (overviewNotesCount) => set({ overviewNotesCount }),
  bumpSlashCommandsVersion: () => set((s) => ({ slashCommandsVersion: s.slashCommandsVersion + 1 })),
  injectComposerDraft: (sessionId, text, opts) =>
    set((s) => ({
      composerInjects: { ...s.composerInjects, [sessionId]: { text, ...(opts?.ifEmpty ? { ifEmpty: true } : {}) } },
      composerInjectSeq: s.composerInjectSeq + 1,
    })),
  takeComposerInject: (sessionId) => {
    const hit = get().composerInjects[sessionId];
    if (hit === undefined) return null;
    set((s) => {
      if (!(sessionId in s.composerInjects)) return s;
      const composerInjects = { ...s.composerInjects };
      delete composerInjects[sessionId];
      return { composerInjects };
    });
    return hit;
  },
  bumpDraftRefill: (sessionId) =>
    set((s) => ({ draftRefill: { sessionId, seq: (s.draftRefill?.seq ?? 0) + 1 } })),
  setComposerHasText: (sessionId, hasText) =>
    set((s) =>
      s.composerHasText[sessionId] === hasText
        ? s
        : { composerHasText: { ...s.composerHasText, [sessionId]: hasText } },
    ),
  toggleTreeExpanded: (sessionId, segmentId) =>
    set((s) => {
      const cur = s.treeExpandedBySession[sessionId] ?? [];
      return {
        treeExpandedBySession: {
          ...s.treeExpandedBySession,
          [sessionId]: cur.includes(segmentId) ? cur.filter((x) => x !== segmentId) : [...cur, segmentId],
        },
      };
    }),
  ensureTreeExpanded: (sessionId, segmentIds) =>
    set((s) =>
      s.treeExpandedBySession[sessionId]
        ? s
        : { treeExpandedBySession: { ...s.treeExpandedBySession, [sessionId]: segmentIds } },
    ),
  showToast: (text, kind = "info") => {
    const id = ++toastSeq;
    set((s) => {
      let rest = s.toasts;
      if (rest.length >= MAX_TOASTS) {
        // 丢最旧：同步清它的自动消失 timer，丢的内容 console.warn 留痕（控制台仍可查）
        for (const old of rest.slice(0, rest.length - MAX_TOASTS + 1)) {
          clearToastTimer(old.id);
          console.warn(`[toast] cap ${MAX_TOASTS} exceeded, dropped oldest:`, old.text);
        }
        rest = rest.slice(rest.length - MAX_TOASTS + 1);
      }
      return {
        toasts: [...rest, { id, kind, text }],
        notifications: [...s.notifications, { id, kind, text, ts: Date.now() }].slice(-MAX_NOTIFICATIONS),
      };
    });
    // 仅 info 自动消失；error 常驻展示直到用户点关闭钮（遗漏错误比多看一眼代价高）
    if (kind === "info") {
      toastTimers.set(
        id,
        setTimeout(() => {
          toastTimers.delete(id);
          set((s) => ({ toasts: s.toasts.filter((it) => it.id !== id) }));
        }, INFO_TOAST_MS),
      );
    }
  },
  dismissToast: (id) => {
    clearToastTimer(id);
    set((s) => ({ toasts: s.toasts.filter((it) => it.id !== id) }));
  },
  clearNotifications: () => set({ notifications: [] }),
  pushGlobalError: (text) =>
    set((s) => {
      const existing = s.globalNotifs.find((n) => n.text === text);
      const rest = s.globalNotifs.filter((n) => n !== existing);
      const entry: GlobalNotif = existing
        ? { text, count: existing.count + 1, ts: Date.now() }
        : { text, count: 1, ts: Date.now() };
      // 容量上限：超出丢最旧（环形缓冲语义，与 notifications 历史层一致）
      return { globalNotifs: [entry, ...rest].slice(0, MAX_GLOBAL_NOTIFS) };
    }),
  dismissGlobalNotif: (text) =>
    set((s) => ({ globalNotifs: s.globalNotifs.filter((n) => n.text !== text) })),
  clearGlobalErrors: () => set({ globalNotifs: [] }),
  setNotifCenterOpen: (notifCenterOpen) => set({ notifCenterOpen }),
}));

// 通知中心容量：全局错误属低频事件，100 条足够回看且不撑爆内存
const MAX_GLOBAL_NOTIFS = 100;
