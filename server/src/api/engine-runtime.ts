// 组合根运行时（todo 9）：引擎子进程管理器单例 + 按项目懒加载的 adapter。
//
// 单驱动纪律（docs/verification/05 P2-11 结论；multi-session-parallel T3 会话路由重建）：
// 引擎无跨进程排他锁——两个驱动方 open 同一 sessionPath 都会成功且写入交错进同一
// JSONL，"already processing" 守卫只在单进程内生效。webui 的自律单位自 T3 起从「项目」
// 收缩为「会话」：
// - 引擎按 sessionPath 键每会话一台（T1），运行时按会话跟踪在途回合（runningTurn 表）；
//   对在途回合会话的再次 prompt 直接返回 409 already_processing（不等引擎守卫报错；
//   携带 streamingBehavior 时放行入队，回执 queued——与 CLI 同构的会话内单回合排队）；
//   即使外部因素绕过（事件丢失/外部驱动），引擎 "already processing" 错误也映射为 409。
// - 旧 per-project 互斥队列（chain/runExclusive）与会话切换链（switchTo）退役：引擎即
//   会话（绑定 open 唯一会话文件），「切换+发送」的原子化问题失去载体；跨会话回合
//   互不排队互不打断，同会话操作由回合表 409 + 引擎单进程守卫双层兜底。
//
// 会话身份（todo 8 实证约束）：一律用 durable id（磁盘 header id，重启后 open
// sessionPath 不变）。open_session 响应里的 state.sessionId 是 host 侧 holder UUID
// （随进程变化），禁止持久化——仅当新会话尚未落盘、activeSessions 行还没有
// durableSessionId 时，把它作为进程内别名使用（内存 alias map，进程结束即失效）。
//
// 引擎生命周期归 EngineProcessManager（todo 8）：spawn/崩溃重启/退避/空闲回收/
// 孤儿清扫都在管理器内。adapter 通过 clientFactory 挂到管理器已 spawn 的连接上，
// 生命周期钩子（start/stop）为 no-op——引擎崩溃重启后管理器会造新 client，
// 开门车道（openLane，任务 6）检测到 client 更换即重建 adapter 并清空会话态。
import type { RpcClient } from "@code-yeongyu/senpi";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  EngineAdapterError,
  type EngineAdapter,
  type EngineMessagesPage,
  type EngineCommandInfo,
  type EngineCompactResult,
  type EngineModelInfo,
  type EngineNavigateTreeInput,
  type EngineNavigateTreeResult,
  type EngineAssistantEditInput,
  type EngineAssistantEditResult,
  type EngineOpenSessionResult,
  type EnginePermissionReply,
  type EngineQuestionFrame,
  type EnginePromptInput,
  type EngineQueueSnapshot,
  type EngineSessionSummary,
  type EngineThinkingLevel,
  type EngineTreeNode,
  type EngineTurnSample,
  type EngineTurnSpeed,
  type EngineUsageStats,
} from "../adapter/engine-adapter";
import { SenpiAdapter, encodeCwdToSessionDirName, isPromptWaitTimeoutError, isSessionReopenableError, type SenpiRpcClient } from "../adapter/senpi-adapter";
import { STARTUP_PATIENCE_MS, type EngineManagerEvent, type EngineProcessManager } from "../engine/process-manager";
import { ApiError } from "./http";
import { followSessionLines, parseTailLine, readAllSessionLines, type SessionFollowState } from "./session-follow";
import { THINKING_LEVEL_VALUES, type PreferredThinkingLevel } from "../conf/config-store";
import { debugPerfOn } from "../conf/diagnostics-flags";
import { logPerfSpan, projHash8, type PerfSpan } from "./perf";
import { log, type LogVal } from "../obs/logger";
import { currentRid } from "../obs/req-context";

/** 错误 → 业务码（ApiError/EngineAdapterError 带 code；其余归 internal）。埋点 err 段用。 */
function perfErrCode(err: unknown): string {
  if (err instanceof ApiError) return err.code;
  if (err instanceof EngineAdapterError) return err.code;
  return "internal";
}

/** 关闭态共享哑 span（body 的段写入无读者；省去按调用分配，零行为差异） */
const INERT_PERF_SPAN = {} as PerfSpan;

/** 会话运行态（服务端真相源，docs08-r6 任务 11）：GET /api/sessions 行 runState 字段值。
 *  语义与前端 SSE 驱动的 runStates 同口径（agent_start → running；四型权限/阻塞型
 *  question → waiting；落定 → idle），error 属前端独有态（服务端不合成）。
 *  第四态 background_running（docs08-2026-10-23-24-batch 任务 12）：会话 jsonl 内存在
 *  未终局的后台任务 spawn 回执时由路由层叠加（解析见 api/background-tasks.ts，与
 *  web subagent-data.ts dispatched 判定同口径）——纯磁盘派生，服务重启重读 jsonl
 *  即恢复；三态既有语义与 deriveSessionRunState 映射不变。 */
export type ServerSessionRunState = "running" | "waiting" | "idle" | "background_running";

/** runState 三态推导（纯函数，全组合断言见 server/test/run-state.test.ts）：
 *  permission / question 任一非空 → waiting（等待用户输入压制 running——与前端
 *  SSE 语义同口径：权限门挂起回合不结束，强置 running 是语义回退）；否则
 *  streaming 占用 → running；其余 idle。 */
export function deriveSessionRunState(sources: {
  streaming: boolean;
  permission: boolean;
  question: boolean;
}): ServerSessionRunState {
  if (sources.permission || sources.question) return "waiting";
  return sources.streaming ? "running" : "idle";
}

/** 路由层依赖的引擎网关面（真实实现 = EngineRuntimeRegistry；单测注入 fake） */
export interface EngineGateway {
  /** 项目历史会话列表（SDK 直读会话库，不触发引擎 spawn） */
  sessionsList(project: string): Promise<EngineSessionSummary[]>;
  /** 新建会话（需引擎进程）；返回 durable id（未落盘时为进程内别名） */
  createSession(
    project: string,
    opts: { provider?: string; modelId?: string; thinkingLevel?: EngineThinkingLevel },
  ): Promise<{ id: string; sessionPath: string; durable: boolean }>;
  /** 会话消息分页（游标 = 上页 leafId） */
  messages(sessionId: string, cursor?: string): Promise<EngineMessagesPage>;
  /**
   * 会话 jsonl 磁盘路径反查（任务 16：首载尾窗直读）。SDK 直读会话库定位，
   * 不 spawn 引擎不进 runExclusive。可选面：测试装配 fake 可省略——缺省时
   * messages 路由整体回退引擎全量（原行为）。查不到抛 session_not_found。
   */
  sessionPath?(sessionId: string): Promise<string>;
  /**
   * 发送 prompt。单驱动约束：目标会话回合进行中抛 ApiError(409, "already_processing")；
   * 携带 streamingBehavior（docs08-r4 任务 11）时放行改为入队（回执 disposition="queued"，
   * 排队回合与当前回合同一 run，仅在 run 尾 settle 一次）。
   * model 为 "provider/model" 形态（可选，切换当前会话模型）。
   * thinkingLevel 为 low/high/max（可选，W2 todo 7 起逐回合下传引擎）。
   * durableSessionId：未落盘别名会话（新会话）首条消息落盘后回传的真实 id
   * （缺陷修复：新会话首条用户消息不显示——前端以此即时换 key）；已落盘会话不回传。
   * appliedModel（docs08-r6 任务 8 ②）：携带 model 且 setModel 成功时回 "provider/model"
   * （回模型行归一）；排队/未携带 model 不回传。
   * queued（engine-ux-visibility 任务 5）：引擎 starting/backoff/开门车道在途期收到
   * prompt 时服务端先接住（disposition="queued" + queued=true，97s 冷启事故修复），
   * ready 事件触发原样投递一次；冷态（引擎未就绪且无在途启动，含 stopped/
   * unavailable/stopping——事故真实入口：prompt 自身 ensure 拉起引擎）同样接住并
   * 复用 openLane/ensureRunning 链 kick open（冷态同步 503 对可 open 的良构
   * prompt 不可达）；等待期可 abort 撤回，超时（QUEUED_STARTUP_PROMPT_TIMEOUT_MS）
   * 合成 queued_prompt_timeout 事件，引擎转不可用/停止则立即合成 queued_prompt_failed，
   * 两者均带消息原文且消息绝不投递（迟到的 ready 命中空表自然空转）。
   */
  prompt(
    sessionId: string,
    input: {
      text: string
      images?: EnginePromptInput["images"]
      model?: string
      thinkingLevel?: EngineThinkingLevel
      streamingBehavior?: EnginePromptInput["streamingBehavior"]
    },
  ): Promise<{ disposition: string; durableSessionId?: string; appliedModel?: string; queued?: boolean }>
  /** 排队对账快照（getSteeringMessages/getFollowUpMessages；断线重连/初次渲染拉一次） */
  queueList(sessionId: string): Promise<EngineQueueSnapshot>
  /** 整队清空（引擎无单条撤单协议面，单条撤销由前端清空后重排实现），返回被撤项 */
  queueClear(sessionId: string): Promise<EngineQueueSnapshot>;
  abort(sessionId: string): Promise<void>;
  /**
   * 等目标会话回合结束（计划暂停收尾提示词投递前置，2026-12-15）：回合行清位即 true
   *（单驱动约束下 prompt 抛 409 的判据与之一致）；期限内仍在途 false；本就无回合立即
   * true。不触发 spawn。可选面：测试 fake 可省略（路由层不等直接投递）。
   */
  waitTurnEnd?(sessionId: string, timeoutMs: number): Promise<boolean>;
  permissionRespond(sessionId: string, requestId: string, reply: EnginePermissionReply): Promise<void>;
  /** 未决提问对账快照（q1；get_state.pendingQuestions 注入会话 id 后返回） */
  questionsList(sessionId: string): Promise<EngineQuestionFrame[]>;
  usage(sessionId: string): Promise<EngineUsageStats>;
  /**
   * 手动压缩会话上下文（docs08-r5 任务 8：POST /api/sessions/:id/compact，
   * 协议面 compact 实证）。目标会话回合进行中抛 ApiError(409, "already_processing")
   * （引擎 manual compact 会先中止当前回合，webui 单驱动纪律下拒绝而非隐式中断）；
   * 返回压缩水位（tokensBefore/estimatedTokensAfter）供前端佐证真实生效。
   * 可选面（favoriteModels 同例）：真实注册表实现之；测试 fake 可省略
   * （路由层降级 501 compact_unsupported）。
   */
  compact?(sessionId: string): Promise<{ result: EngineCompactResult; usage: EngineUsageStats }>;
  modelsList(project: string): Promise<EngineModelInfo[]>;
  /** CLI 收藏（settings.json favoriteModels，归一 "provider/model"）。可选面：
   * 真实注册表实现直读 agent 目录；测试 fake 可省略（路由层降级空数组）。 */
  favoriteModels?(): string[];
  /** CLI 收藏带档位（思考档三链 C）：模型 + 收藏时的思考档（无后缀 null）。可选面：
   * 测试 fake 可省略（路由层降级空映射）。 */
  favoriteModelsWithLevel?(): FavoriteModelEntry[];
  /** 引擎 native 默认模型（settings.json defaultProvider/defaultModel/defaultThinkingLevel，
   * docs08-r5 任务 2）。可选面：真实注册表实现直读 agent 目录；测试 fake 可省略
   * （路由层降级 null——前端回退链跳过引擎默认档，与旧服务端未下发字段同口径）。 */
  defaultModel?(): { provider: string; model: string; thinkingLevel: string | null } | null;
  /**
   * 斜杠命令三段枚举（docs08-r3 任务 19）：项目内存在就绪且绑定会话已 open 的引擎时
   * 返回按 source 分组的命令行（extension/skill/prompt；命令集按项目 scope，任一
   * 会话引擎同值，multi-session-parallel T3 取首个就绪引擎）；无就绪引擎（不为此
   * 触发 spawn）或全部无活跃会话（open_session 前 RPC 报 missing_session_id，
   * docs/verification/06 实证）返回 null——调用方降级（端点 available=false），绝不崩。
   * 2026-11-04 的「未起即 ensure 拉起 + 垫最新会话路由」随 T3 会话路由重建一并退役
   * （D11）：项目级「当前会话」单槽已不存在，命令面回归本契约原文。
   */
  commandsList(project: string): Promise<EngineCommandInfo[] | null>;
  /**
   * 删除会话：引擎无删除协议面（rpc-client 全方法核对），实行为删磁盘会话文件
   * 与对应 -artifacts 目录（存在才删，删失败不阻塞），元数据行由路由层清理。
   */
  deleteSession(sessionId: string): Promise<{ sessionPath: string; fileExisted: boolean }>;
  /**
   * 导出会话 HTML（omo CLI --export，verification/05 P1-7；CLI 子命令不依赖引擎进程活跃，
   * 但会话文件须已落盘——空会话 409 session_not_persisted）。row 供路由层取导出文件名。
   */
  exportSessionHtml(sessionId: string): Promise<{ html: string; row: EngineSessionSummary }>;
  /**
   * 从指定条目 fork 新会话（重试语义：position="before" 仅接受 user 消息条目，
   * 新会话为该消息之前的上下文，text 返回原消息文本供上层重发）。
   * 返回 durable id（fork 即物化落盘，createBranchedSession 直接写文件；未解析到时退化别名）。
   */
  forkSession(
    sessionId: string,
    entryId: string,
    position?: "before" | "at",
  ): Promise<{ id: string; sessionPath: string; durable: boolean; text: string }>;
  /**
   * 会话树读取（session-branching todo 3）：引擎 get_tree RPC（适配层封装见
   * senpi-adapter getTree，todo 2）。路由层两用：会话文件缺席时的回退树源（会经
   * ensureForSession 懒起引擎，forkSession 同链）；文件在而回合在途时的叶对账源
   * （activeLeafId 引擎口径 + 压缩剪除 unreachableIds 比对）。可选面（compact 同例）：
   * 真实注册表实现之；测试 fake 可省略（路由层降级 501 tree_unsupported）。
   */
  treeGet?(sessionId: string): Promise<{ tree: EngineTreeNode[]; leafId: string | null }>;
  /**
   * 轻量取引擎当前叶（适配层 leafSince：自 sinceId 分页读 1 条取 leafId，不拉整树）。路由层
   * 叶子对账专用，替代运行中调 get_tree：整树回包超引擎 worker 单帧 16MB 上限会被隔离
   * worker、拗断在途回合（2026-12-20 大会话事故）。可选面：缺席时路由层退回文件末条。
   */
  engineLeaf?(sessionId: string, sinceId?: string): Promise<string | null>;
  /**
   * 运行中允许整树读取（get_tree）的文件大小上限（字节，缺省 TREE_WHILE_RUNNING_MAX_BYTES）：
   * 有在途回合且文件超过它时 treeGet 直接拒 413 tree_too_large_while_running，不出网。
   * 路由层的不可达核对也按它设闸；测试可注入小值触发。
   */
  readonly treeWhileRunningMaxBytes?: number;
  /**
   * 树导航（navigate_tree RPC，适配层 navigateTree）：单驱动纪律——目标会话回合
   * 进行中抛 ApiError(409, "already_processing")（forkSession 同款先例）；
   * expectedLeafId 乐观锁原样透传，引擎拒 stale_leaf 时适配层映射后原样上抛。
   * 可选面（同 treeGet）。
   */
  treeNavigate?(sessionId: string, input: EngineNavigateTreeInput): Promise<EngineNavigateTreeResult>;
  /**
   * assistant 回复编辑（edit_assistant_message RPC，适配层 editAssistantMessage，
   * session-branching todo 9）：改写副本成新叶（原条目与其后分支保留），不自动续跑。
   * 单驱动纪律与 treeNavigate 同款；expectedLeafId 乐观锁原样透传，引擎拒
   * stale_leaf 时适配层映射后原样上抛。可选面（同 treeGet）。
   */
  treeEditAssistant?(
    sessionId: string,
    input: EngineAssistantEditInput,
  ): Promise<EngineAssistantEditResult>;
  /**
   * 从当前叶无新 prompt 续跑（continue_from_leaf RPC，适配层 continueFromLeaf，
   * todo 9）：典型为编辑后的 assistant 副本就位后触发真实回合。回合进行中抛
   * ApiError(409, "already_processing")（treeNavigate 同款）；expectedLeafId 透传
   * （引擎 wire 面暂不携带，宿主预留 CAS 通道）。可选面（同 treeGet）。
   */
  treeContinueFromLeaf?(
    sessionId: string,
    input?: { expectedLeafId?: string },
  ): Promise<void>;
  /**
   * 会话级在途探询（不触发 spawn）：该会话回合进行中 true；引擎未起/空闲 false。
   * GET /tree activeLeafId 双口径判据（在途取引擎 RPC 叶，否则文件末条）。
   * 可选面（同 treeGet）。
   */
  peekSessionRunning?(sessionId: string): Promise<boolean>;
  /**
   * 引擎就绪时返回**回合进行中**（webui 驱动的流式回合）会话路径列表（项目内全部
   * 会话引擎的并集，可多行——multi-session-parallel T3）；无就绪引擎返回 null
   * （不触发 spawn），就绪且空闲返回 []。
   * 语义注意：不是引擎 open 会话全集——open 态在回合结束后仍保留，
   * 前端 `active` 字段语义 = 回合进行中（todo 15 实证修复）。
   */
  peekActiveSessionPaths(project: string): Promise<string[] | null>;
  /**
   * 引擎就绪时的运行态三态快照（docs08-r6 任务 11，GET /api/sessions 行 runState 供源）：
   * sessionPath → running|waiting|idle，仅回合进行中会话入表（每会话一引擎后可多行，
   * multi-session-parallel T3），就绪且空闲返回空表（未入表 = idle），无就绪引擎返回
   * null（不触发 spawn，与 peekActiveSessionPaths 同口径）。可选面（favoriteModels
   * 同例）：真实注册表实现之；旧 fake 缺席时路由退回 peekActiveSessionPaths
   * （active 照发，runState 恒 null）。
   */
  peekRunStates?(project: string): Promise<Map<string, ServerSessionRunState> | null>;
  /**
   * 重建项目引擎进程（stop → ensureRunning）：spawn 参数级配置（权限预设等）
   * 变更后的生效口。会话态随之失效（下次访问懒加载重建）。
   */
  restartProject(project: string): Promise<void>;
  stopAll(): Promise<void>;
}

export interface EngineRuntimeOptions {
  /** 已知项目列表（组合根注入，通常来自 meta_project），供会话 id 反查扫描 */
  listProjects(): string[];
  /** OMO_CODING_AGENT_DIR / SENPI_CODING_AGENT_DIR（缺省 ~/.pi/agent，W1 spawn 规范） */
  agentDir?: string;
  /** 首条消息回执后等会话文件落盘的上限（缺省 5 秒；测试可缩短）：引擎懒落盘下首条
   *  用户消息写盘可能略晚于 prompt 回执，等满仍不在才按 session_not_persisted 处理。 */
  persistReceiptWaitMs?: number;
  /**
   * 合成收尾事件出口（组合根接 EventBus.publish，进同一 SSE 信封管道）。
   * 仅在「prompt 已接受、引擎 get_state 复核已空闲、真实收尾事件宽限期内仍未到」
   * 时调用（todo 16 实证的收尾事件缺席缺陷的权威空闲判定回退），严禁常态化轮询。
   */
  publishSyntheticEvent?(projectPath: string, event: Record<string, unknown>): void;
  /** 新 assistant 消息落地回调（组合根接 meta.incrementUnread；未读计数服务端接线） */
  recordUnread?(projectPath: string, durableSessionId: string): void;
  /**
   * 回合落定回调（W2 todo 8，组合根接 title-gen）：正常事件路径（agent_end/
   * settled/idle）与 watchdog 合成路径触发，**crashSettle 排除**（崩溃回合内容
   * 可能不完整）。settleInfo 在清位前捕获——sessionId 可能是未落盘 holder 别名
   * （新会话首回合），消费方以 sessionPath 反查解析 durable id 后再读写 meta。
   * 组合根接线必须 .catch 包裹（Bun 未处理 rejection 默认退出进程）。
   */
  onRoundSettled?(
    projectPath: string,
    settleInfo: { sessionId: string; sessionPath: string },
    reason: string,
  ): void;
  /** 收尾监视轮询间隔毫秒（默认 2000，仅回合进行中运行）。 */
  settlePollMs?: number;
  /** 运行中允许整树读取（get_tree）的文件大小上限字节（缺省 TREE_WHILE_RUNNING_MAX_BYTES=8MB）；测试可注入小值 */
  treeWhileRunningMaxBytes?: number;
  /** 引擎空闲观察到真实收尾事件缺席时，合成前的宽限毫秒（默认 5000）。 */
  settleGraceMs?: number;
  /** 开门车道等就绪的上限毫秒（默认 15000）；仅测试 fake 缩短。 */
  laneReadyWaitMs?: number;
  /** 项目偏好思考档（思考档三链 A：ensureForSession 重开既有会话时，会话 jsonl 无
   *  落定记录则取此档随 open 下发；组合根接 readProjectPreferences）。可选面：
   *  测试 fake 可省略——缺席时跳过项目偏好档。 */
  projectThinkingLevel?(projectPath: string): PreferredThinkingLevel | null;
  /** 项目权限预设（入口 B，senpi#6670 族修复）：随 open_session 以 client 来源下发，
 *  使委派子代理继承命名模式而非落 ask 档。spawn 参数（host_default）被引擎
 *  clientNamedPreset 明确排除在命名模式外，救不了子代理（2026-11-19 实测）。可选面：
 *  测试 fake 可省略——缺席时回退 full-access（与引擎无命名模式的根会话缺省同档）。 */
  projectPermissionPreset?(projectPath: string): string | null;
}

function defaultAgentDir(): string {
  return join(homedir(), ".pi", "agent");
}

/** 权限预设 meta_kv 键名（值如 "read-only"；todo 18 权限卡片端到端 QA 依赖）。 */
export function permissionPresetKey(projectPath: string): string {
  return `permission-preset:${projectPath}`;
}

/**
 * 引擎合法权限预设档位（以引擎包 @code-yeongyu/senpi 的 PERMISSION_PRESET_NAMES
 * 为准，2026.10.10 版 bundle 实证；校验即镜像，不猜不造）：
 * - full-access：全部自动放行（无预设时引擎缺省回落档）
 * - workspace：项目内读/写/命令自动放行，项目外目录访问询问
 * - accept-edits：文件编辑自动放行，执行命令与项目外访问询问
 * - auto：引擎逐次判定，安全操作自动放行，其余询问
 * - read-only：只读放行，编辑、命令、项目外访问均询问
 * - ask：全部询问
 */
export const PERMISSION_PRESET_NAMES: readonly string[] = [
  "full-access",
  "workspace",
  "accept-edits",
  "auto",
  "read-only",
  "ask",
];

/**
 * 项目权限预设 → 引擎 spawn 附加参数（--permission-preset <值>）。
 * 无预设返回空数组，spawn 行为与从前完全一致。
 * 预设是 spawn 参数级：变更需让项目引擎重启（服务重启或 POST /api/projects/restart）。
 * todo 6 起取值来源 = 项目 .ul-omo-webui.json（合并读取与迁移过渡态见 config-migration.ts）。
 */
export function permissionPresetArgs(preset: string | null | undefined): string[] {
  const value = preset?.trim();
  return value ? ["--permission-preset", value] : [];
}

/** 内置工具静态目录（r10 todo 17）：与引擎 CLI help "Built-in Tool Names" 段同源
 * （spike-16 实证：引擎无工具列表 RPC，逐工具开关的枚举源取此静态清单）。
 * builtin = 默认启用四件 + grep（默认关闭但在内置名单内）；find/ls/powershell
 * 引擎默认关闭，一并列出供显式开启/关闭（黑白名单按名字透传，引擎按名单匹配）。 */
export const BUILTIN_TOOL_CATALOG: ReadonlyArray<{ name: string; builtin: boolean }> = [
  { name: "read", builtin: true },
  { name: "bash", builtin: true },
  { name: "edit", builtin: true },
  { name: "write", builtin: true },
  { name: "grep", builtin: true },
  { name: "find", builtin: false },
  { name: "ls", builtin: false },
  { name: "powershell", builtin: false },
];

/** 项目工具启停配置 → 引擎 spawn 附加参数（r10 todo 17，CLI 同源参数）。
 * - tools 白名单非空 → --tools <逗号连接>（未列即禁，含扩展工具）；
 * - tools 显式空数组 → --no-tools（降级：引擎零工具，调用方须向 UI 出降级提示）；
 * - excludedTools 黑名单非空 → --exclude-tools <逗号连接>；
 * - 两者同给时引擎侧黑名单在白名单之后生效（引擎 sdk 语义），按序透传；
 * - 均未配置（null）→ 空数组，spawn 行为与从前完全一致。
 * 参数是 spawn 级：变更需项目引擎重启（POST /api/projects/restart）生效。 */
export function toolsSpawnArgs(config: { tools: string[] | null; excludedTools: string[] | null }): string[] {
  const { tools, excludedTools } = config;
  if (tools !== null) {
    if (tools.length === 0) return ["--no-tools"];
    const out = ["--tools", tools.join(",")];
    if (excludedTools !== null && excludedTools.length > 0) out.push("--exclude-tools", excludedTools.join(","));
    return out;
  }
  if (excludedTools !== null && excludedTools.length > 0) return ["--exclude-tools", excludedTools.join(",")];
  return [];
}

/** models-store.json 直读降级（形态见 docs/verification/00-env.md；读取失败返回空列表） */
function readModelsStore(agentDir: string): EngineModelInfo[] {
  const file = join(agentDir, "models-store.json");
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<
      string,
      { models?: Array<{ id?: unknown; reasoning?: unknown; contextWindow?: unknown; thinkingLevelMap?: unknown }> }
    >;
    const out: EngineModelInfo[] = [];
    for (const [provider, entry] of Object.entries(parsed)) {
      for (const model of entry.models ?? []) {
        const info: EngineModelInfo = { provider, id: String(model.id ?? "") };
        if (!info.id) continue;
        if (typeof model.contextWindow === "number") info.contextWindow = model.contextWindow;
        if (typeof model.reasoning === "boolean") info.reasoning = model.reasoning;
        if ((model as { supportsImages?: unknown }).supportsImages === true) info.supportsImages = true;
        if (model.thinkingLevelMap && typeof model.thinkingLevelMap === "object") {
          info.supportedThinkingLevels = Object.keys(model.thinkingLevelMap);
        }
        out.push(info);
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** models.json 自定义模型直读（{providers:{name:{models:[{id,reasoning,contextWindow,thinkingLevelMap,upstreamModelId,...}]}}}；
 * 读取失败返回空列表）。 */
function readCustomModels(agentDir: string): EngineModelInfo[] {
  const file = join(agentDir, "models.json");
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      providers?: Record<string, { models?: unknown }>;
    };
    const out: EngineModelInfo[] = [];
    for (const [provider, entry] of Object.entries(parsed.providers ?? {})) {
      if (!entry || !Array.isArray(entry.models)) continue;
      for (const model of entry.models) {
        const m = model as {
          id?: unknown;
          reasoning?: unknown;
          contextWindow?: unknown;
          thinkingLevelMap?: unknown;
          upstreamModelId?: unknown;
        };
        const info: EngineModelInfo = { provider, id: String(m.id ?? "") };
        if (!info.id) continue;
        if (typeof m.contextWindow === "number") info.contextWindow = m.contextWindow;
        if (typeof m.reasoning === "boolean") info.reasoning = m.reasoning;
        if ((m as { supportsImages?: unknown }).supportsImages === true) info.supportsImages = true;
        if (typeof m.upstreamModelId === "string" && m.upstreamModelId !== "") {
          // 变体上游映射（docs08 2026-10-22 批次任务 18）：glm-5.3-4k → glm-5.3。
          // 仅非空字符串收下，非法形态一律视同缺失（非变体）。
          info.upstreamId = m.upstreamModelId;
        }
        if (m.thinkingLevelMap && typeof m.thinkingLevelMap === "object") {
          info.supportedThinkingLevels = Object.keys(m.thinkingLevelMap);
        }
        out.push(info);
      }
    }
    return out;
  } catch {
    return [];
  }
}

/** 模型降级数据 = models-store.json 目录缓存 + models.json 自定义（同 provider/id
 * 自定义覆盖目录项，与引擎合并语义一致：自定义是显式用户配置）。导出供单测。 */
export function readModelsFallback(agentDir: string): EngineModelInfo[] {
  const catalog = readModelsStore(agentDir);
  const customs = readCustomModels(agentDir);
  if (customs.length === 0) return catalog;
  const keyed = new Map(catalog.map((m) => [`${m.provider}/${m.id}`, m]));
  for (const m of customs) keyed.set(`${m.provider}/${m.id}`, m);
  return [...keyed.values()];
}

/** 协议面模型行按 provider/id 合并自定义 upstreamId（docs08 2026-10-22 批次任务 18）：
 * 协议面返回的目录行不携带变体上游映射，models.json 自定义是唯一权威源；仅补缺失
 * 字段不改写行本身（增量兼容，旧客户端多收一个字段不受影响）。导出供单测。 */
export function mergeUpstreamIds(rows: EngineModelInfo[], agentDir: string): EngineModelInfo[] {
  if (rows.length === 0) return rows;
  const upstream = new Map<string, string>();
  for (const m of readCustomModels(agentDir)) {
    if (m.upstreamId !== undefined) upstream.set(`${m.provider}/${m.id}`, m.upstreamId);
  }
  if (upstream.size === 0) return rows;
  return rows.map((r) => {
    const up = upstream.get(`${r.provider}/${r.id}`);
    return up !== undefined && r.upstreamId !== up ? { ...r, upstreamId: up } : r;
  });
}

/** 思考档跟随缓存项（2026-12-11）：level 为已提交到 state.offset 的结论（不含残行）；
 *  文件变大只解析新增的完整行，不再整读——此前每次 ensureForSession 都整读会话文件，
 *  255MB 会话一次 1–2 秒且无缓存。 */
interface ThinkingLevelFollow {
  mtimeMs: number;
  size: number;
  level: EngineThinkingLevel | undefined;
  state: SessionFollowState;
}

/** 缓存条数上限（LRU，命中重插到队尾）；逐出只让该会话下次整读重建 */
export const THINKING_LEVEL_CACHE_CAPACITY = 512;

const sessionThinkingLevelCache = new Map<string, ThinkingLevelFollow>();

/** 已解析条目 → 落定档（仅 type==="thinking_level_change" 且档名合法；其余 → undefined） */
function thinkingLevelFromEntry(entry: unknown): EngineThinkingLevel | undefined {
  const parsed = entry as { type?: unknown; thinkingLevel?: unknown } | null;
  return parsed?.type === "thinking_level_change" &&
    typeof parsed.thinkingLevel === "string" &&
    (THINKING_LEVEL_VALUES as readonly string[]).includes(parsed.thinkingLevel)
    ? (parsed.thinkingLevel as EngineThinkingLevel)
    : undefined;
}

/** 单行 → 落定档（损坏行跳过，同 session-preview 容错口径） */
function thinkingLevelFromLine(line: string): EngineThinkingLevel | undefined {
  if (!line.includes("thinking_level_change")) return undefined;
  try {
    return thinkingLevelFromEntry(JSON.parse(line));
  } catch {
    return undefined;
  }
}

/** 会话 jsonl 落定思考档直读（思考档三链 A）：取最后一条 thinking_level_change 条目
 *  的 level（合法档 ∈ THINKING_LEVEL_VALUES）；文件缺失/无记录/损坏返回 undefined。
 *  导出供单测。 */
export function readSessionThinkingLevel(sessionPath: string): EngineThinkingLevel | undefined {
  try {
    if (!existsSync(sessionPath)) return undefined;
    const st = statSync(sessionPath);
    const hit = sessionThinkingLevelCache.get(sessionPath);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      sessionThinkingLevelCache.delete(sessionPath); // LRU 触碰
      sessionThinkingLevelCache.set(sessionPath, hit);
      return hit.level;
    }
    let level: EngineThinkingLevel | undefined;
    let state: SessionFollowState;
    const grown = hit ? followSessionLines(sessionPath, st, hit.state) : null;
    if (hit && grown) {
      level = hit.level;
      for (const line of grown.lines) level = thinkingLevelFromLine(line) ?? level;
      state = grown.state;
    } else {
      // 首次 / 文件被替换、原地重写、变小、短读：整读重建
      const all = readAllSessionLines(sessionPath, st, "thinking-level");
      if (!all) return undefined;
      for (const line of all.lines) level = thinkingLevelFromLine(line) ?? level;
      state = all.state;
    }
    // 残行试探：末行暂无换行但已是完整条目时按它计（与此前整读处理无换行末行同口径）；
    // 缓存里的 level 不含残行，残行换行后照常入账
    const value = thinkingLevelFromEntry(parseTailLine(state.tail)) ?? level;
    sessionThinkingLevelCache.delete(sessionPath);
    sessionThinkingLevelCache.set(sessionPath, { mtimeMs: st.mtimeMs, size: st.size, level, state });
    while (sessionThinkingLevelCache.size > THINKING_LEVEL_CACHE_CAPACITY) {
      const oldest = sessionThinkingLevelCache.keys().next().value;
      if (oldest === undefined) break;
      sessionThinkingLevelCache.delete(oldest);
    }
    return value;
  } catch {
    return undefined;
  }
}

/** 清空思考档跟随缓存（单测隔离用） */
export function clearSessionThinkingLevelCache(): void {
  sessionThinkingLevelCache.clear();
}

/** CLI 收藏条目（思考档三链 C）：模型归一 "provider/model" + 收藏时的思考档（无后缀
 *  或档位非法为 null）。去重保序（同模型取首个档位）；文件缺失/格式异常返回空列表。
 *  导出供单测。 */
export interface FavoriteModelEntry {
  model: string;
  level: string | null;
}

export function readFavoriteModelsWithLevel(agentDir: string): FavoriteModelEntry[] {
  const file = join(agentDir, "settings.json");
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { favoriteModels?: unknown };
    if (!Array.isArray(parsed.favoriteModels)) return [];
    const out: FavoriteModelEntry[] = [];
    const seen = new Set<string>();
    for (const raw of parsed.favoriteModels) {
      if (typeof raw !== "string") continue;
      const slash = raw.indexOf("/");
      if (slash <= 0) continue;
      const colon = raw.lastIndexOf(":");
      const value = colon > slash ? raw.slice(0, colon) : raw;
      const levelRaw = colon > slash ? raw.slice(colon + 1) : null;
      const level =
        levelRaw !== null && (THINKING_LEVEL_VALUES as readonly string[]).includes(levelRaw) ? levelRaw : null;
      if (seen.has(value)) continue;
      seen.add(value);
      out.push({ model: value, level });
    }
    return out;
  } catch {
    return [];
  }
}

/** settings.json favoriteModels 直读（CLI 收藏）。条目形如 "provider/model:thinkingLevel"
 * （":max" 是收藏时的思考档，webui 选择态独立管理不消费——剥除后归一为 "provider/model"），
 * 去重保序；文件缺失/格式异常返回空列表。导出供单测。 */
export function readFavoriteModels(agentDir: string): string[] {
  const file = join(agentDir, "settings.json");
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { favoriteModels?: unknown };
    if (!Array.isArray(parsed.favoriteModels)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of parsed.favoriteModels) {
      if (typeof raw !== "string") continue;
      const slash = raw.indexOf("/");
      if (slash <= 0) continue;
      const colon = raw.lastIndexOf(":");
      const value = colon > slash ? raw.slice(0, colon) : raw;
      if (seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
    return out;
  } catch {
    return [];
  }
}

/** settings.json 默认模型直读（引擎 native 配置，docs08-r5 任务 2）：
 * defaultProvider + defaultModel 组成 "provider/model" 选中值，defaultThinkingLevel 为
 * 可选思考档。文件缺失/JSON 异常/字段缺失或非字符串一律 null，绝不抛错。导出供单测。 */
export function readDefaultModel(agentDir: string): { provider: string; model: string; thinkingLevel: string | null } | null {
  const file = join(agentDir, "settings.json");
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      defaultProvider?: unknown;
      defaultModel?: unknown;
      defaultThinkingLevel?: unknown;
    };
    if (typeof parsed.defaultProvider !== "string" || parsed.defaultProvider === "") return null;
    if (typeof parsed.defaultModel !== "string" || parsed.defaultModel === "") return null;
    return {
      provider: parsed.defaultProvider,
      model: parsed.defaultModel,
      thinkingLevel: typeof parsed.defaultThinkingLevel === "string" ? parsed.defaultThinkingLevel : null,
    };
  } catch {
    return null;
  }
}

/**
 * 把管理器已 spawn 的 RpcClient 包装成 adapter 的 client 面：
 * start/stop 为 no-op（生命周期归管理器），其余方法全部委托。
 * 整体 cast 原因：getEntries 的 SessionEntry 与 adapter 的 EngineEntry 是同一 wire
 * 形态（adapter 层已按此假设映射，见 senpi-adapter.ts 的默认工厂同样处理）。
 * 导出供 server/test/engine-runtime-wrapper-surface.test.ts 做方法面回归闸
 * （task-10 缺陷 A：fake 网关测不出包装层缺方法，必须对真实包装实例断言）。
 */
export function wrapLifecycleClient(client: RpcClient): SenpiRpcClient {
  // adapter 的就绪探测直接取 client.send（senpi-adapter.ts start()），包装层必须暴露
  const rawSend = (client as unknown as { send: (m: unknown) => Promise<{ success: boolean }> }).send.bind(client);
  const wrapped = {
    start: async () => {},
    stop: async () => {},
    send: (message: unknown) => rawSend(message),
    setClientInfo: (width: number, capabilities?: string[]) => client.setClientInfo(width, capabilities),
    openSession: (options: Parameters<SenpiRpcClient["openSession"]>[0]) =>
      client.openSession(options as never),
    closeSession: (sessionId?: string) => client.closeSession(sessionId),
    listSessions: () => client.listSessions(),
    getEntries: (since?: string, page?: { limit?: number; maxBytes?: number }) => client.getEntries(since, page),
    fork: (entryId: string, options?: { position?: "before" | "at" }) => client.fork(entryId, options),
    prompt: (message: string, options?: { thinkingLevel?: string; images?: EnginePromptInput["images"]; streamingBehavior?: EnginePromptInput["streamingBehavior"] }) =>
      client.prompt(message, options as never),
    abort: () => client.abort(),
    // 队列协议面（docs08-r4 任务 11）：包装层显式清单必须随 SenpiRpcClient 接口同步扩充，
    // 否则运行时实例缺方法（QA 实测 getSteeringMessages is not a function 即漏此处）
    clearQueue: (options?: { abortWillFollow?: boolean }) => client.clearQueue(options),
    getSteeringMessages: () => client.getSteeringMessages(),
    getFollowUpMessages: () => client.getFollowUpMessages(),
    onEvent: (listener: (event: { type: string; [key: string]: unknown }) => void) =>
      client.onEvent(listener as never),
    sendExtensionUIResponse: (response: Record<string, unknown>) =>
      client.sendExtensionUIResponse(response as never),
    getAvailableModels: () => client.getAvailableModels(),
    getAvailableThinkingLevels: () => client.getAvailableThinkingLevels(),
    // 会话状态快照（get_state；pendingQuestions q1 对账与 docs08-r6 任务 11 runState
    // 三态推导供源）。此前清单漏此方法（同上 QA 教训：必须随 SenpiRpcClient 同步），
    // 注册表路径下 pendingQuestions 运行时缺 getState——补齐。
    getState: () => client.getState(),
    // 斜杠命令面（docs08-r3 任务 19）：宿主 RpcClient 已解包 data.commands
    getCommands: () => client.getCommands(),
    getSessionStats: () => client.getSessionStats(),
    // 手动压缩（docs08-r5 任务 8）：包装层清单随 SenpiRpcClient 同步扩充（同上 QA 教训）
    compact: (customInstructions?: string) => client.compact(customInstructions),
    getMedia: (toolCallId: string, contentIndex: number) => client.getMedia(toolCallId, contentIndex),
    // 树操作面（session-branching todo 2/3/9）：包装层清单随 SenpiRpcClient 同步扩充
    // （同上 QA 教训；task-10 缺陷 A：漏此四处致真实引擎 /navigate /edit-assistant
    // /continue 全 500 —— this.rpc(...).navigateTree is not a function，fake 网关测不出）。
    // continueFromLeaf 的 expectedLeafId 引擎 wire 面暂不携带（SenpiRpcClient 接口注释
    // 同源，SDK RpcClient 现为零参声明）：对方法本体做签名收窄后原样透传，
    // 保持「引擎支持后零改动启用」语义（运行时多参引擎自然忽略）。
    navigateTree: (targetId: string, options?: { intent?: "select" | "resume"; expectedLeafId?: string }) =>
      client.navigateTree(targetId, options),
    getTree: () => client.getTree(),
    editAssistantMessage: (entryId: string, text: string, options?: { expectedLeafId?: string }) =>
      client.editAssistantMessage(entryId, text, options),
    continueFromLeaf: (options?: { expectedLeafId?: string }) =>
      (client.continueFromLeaf as (o?: { expectedLeafId?: string }) => Promise<void>)(options),
  };
  return wrapped as unknown as SenpiRpcClient;
}

/** 单会话引擎绑定态（multi-session-parallel T3）：一个 sessionPath ↔ 一台引擎 ↔ 一个
 * adapter。引擎由管理器按 sessionPath 键注册（T1）且绑死唯一会话；wire 事件监听、
 * 句柄映射、速度环、在途消息起点均归属本态——旧 ProjectRuntime 的项目级单槽
 * （adapter/wrappedClient/activeId/streamingId/streamingPath）随会话路由重建退役。 */
class SessionEngine {
  /** API 世界的活跃会话 id（durable id 或未落盘别名）——本引擎唯一绑定的会话 */
  activeId: string | null = null;
  /** wire sessionId（routing handle）→ durable id 映射（SSE 信封注入用）：
   * 只记录 store 验证过的 durable id（open_session 响应 handle + activeSessions 行），
   * 查不到的 handle 如实透传不猜。引擎重启 handle 全换，绑定态弃置时随之清空。 */
  readonly handleToDurable = new Map<string, string>();
  /** 已验证的 durable id 集合（合成事件 sessionId 直接是 durable id，信封 durableLookup 直认） */
  readonly knownDurable = new Set<string>();
  /** 防抖：handle 查询 miss 时至多一个在途的 activeSessions 刷新 */
  refreshInFlight = false;
  /** A5 回合速度环：durable id → 最近 N 条 tok/s 样本（内存态，弃置随绑定态，不落库） */
  readonly turnSpeedByDurable = new Map<string, EngineTurnSample[]>();
  /** 在途 assistant 消息起点：wire sessionId（routing handle）→ { 起始时刻, durable 解析快照 }。
   * 真实 wire 的 message_start/end 无消息 id 字段（QA SSE 实证 2026-10-13：帧形态
   * {type,message,sessionId}；前端 fixtures 的 id 形态是落盘条目合成物）——配对依赖
   * 同会话 assistant 消息流式串行不重叠的计划假设（同一 handle 同时至多一条 assistant
   * 在途；间插的 user start/end 不触碰本表，随后被本会话下一条 assistant start 覆盖）。 */
  readonly messageStartAt = new Map<string, { at: number; durable: string | undefined }>();
  /** adapter 事件退订（弃置绑定态时防悬挂监听） */
  private offEvent: (() => void) | null = null;

  constructor(
    readonly sessionPath: string,
    readonly adapter: EngineAdapter,
    readonly client: RpcClient,
  ) {}

  /** 挂接 wire 事件监听（重建时旧监听先退订） */
  attachEvents(listener: Parameters<EngineAdapter["events"]>[0]): void {
    this.detachEvents();
    this.offEvent = this.adapter.events(listener).unsubscribe;
  }

  detachEvents(): void {
    this.offEvent?.();
    this.offEvent = null;
  }
}

/** 单会话在途回合行（runningTurn 表值）：sessionPath 键——别名 id 与 durable id 同文件
 * 同路，409 判定/收尾结算按路径天然同判（multi-session-parallel T3）。sessionId 记接受
 * 回合时的 API id（别名回合落盘复核后原地升级 durable）。 */
interface TurnRow {
  sessionPath: string;
  sessionId: string;
  /** 收尾监视定时器（仅本回合进行中运行，严禁常态化轮询） */
  settleTimer: ReturnType<typeof setInterval> | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
}

/** 开门车道请求（任务 6，C3 单车道）：open = createSession 显式参数（provider/model/
 *  thinkingLevel，随车道直达首开——替代旧序「ensure 裸开 + 二次同路径参数 open 覆盖」
 *  两连发，attach 幂等语义不变）；durableHint = 调用方已知的 API 会话 id（store 行
 *  解析值），开门成功后点亮 activeId；forceOpen = 绑定态已在也要真实重开（runTraced
 *  撞 no_active_session 的兑底重开 / forkSession 的绑定还原开），快路径不复用。 */
interface OpenLaneRequest {
  open?: { provider?: string; modelId?: string; thinkingLevel?: EngineThinkingLevel; permissionPreset?: string };
  durableHint?: string;
  forceOpen?: boolean;
}

/** 车道产物：state = 开门成功的绑定态；id/durable/sessionPath = 扇出 durable 解析
 *  结果（createSession 返回值供源——引擎认领路径与 durable 判定都在扇出内完成；
 *  快路径产物仅 state 面有意义，解析字段无创建者）。 */
interface OpenLaneOutcome {
  state: SessionEngine;
  id: string;
  durable: boolean;
  sessionPath: string;
}

/** prompt 投递输入形状（公开 prompt 面、排队透传与实投共用——同一引用传递保字节级原样） */
type PromptInput = {
  text: string;
  images?: EnginePromptInput["images"];
  model?: string;
  thinkingLevel?: EngineThinkingLevel;
  streamingBehavior?: EnginePromptInput["streamingBehavior"];
};

/** 启动期排队条目（engine-ux-visibility 任务 5）：引擎 starting/backoff/开门车道
 *  在途期收到的 prompt，服务端先接住（200 排队语义），ready 事件触发原样投递一次。
 *  input 持原引用不复制不改写（byte-once 铁律：字节级原样、恰好一次）。 */
interface QueuedStartupPrompt {
  sessionPath: string;
  /** 排队时的 API 会话 id（durable 或别名，投递原样回传） */
  sessionId: string;
  input: PromptInput;
  queuedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

/** 启动期排队等待上限：排队等待覆盖的是整段启动旅程——ensureRunning 建进程、引擎冷
 *  启动初始化（撞引擎内 30s 应答超时时管理器按进展同进程原地重发，2026-11-27）+
 *  开门车道有界等就绪 15s。启动的兜底上限是 STARTUP_PATIENCE_MS（10 分钟，只兜「一直在
 *  干活却永远起不来」；真卡死由管理器按无进展判失败，连续两次转不可用，届时排队消息
 *  立即转失败通知），排队上限取它加车道等待：正常慢启动不会在这里超时。 */
export const QUEUED_STARTUP_PROMPT_TIMEOUT_MS = STARTUP_PATIENCE_MS + 15_000;

/** 启动期持有 navigate 条目（分支切换第二批 C2，2026-12-17）：引擎 starting/backoff/
 *  开门车道在途期到达的树导航，服务端先接住（HTTP 请求挂起，不排队回执），ready 后
 *  执行恰好一次再回执。每会话路径一个独立单槽（不与 prompt 共槽）；prompt 优先：
 *  已有排队 prompt 时 navigate 直接 409 already_processing，持有中又来 prompt 则丢弃
 *  持有的 navigate（向其等待者回 409 superseded）。 */
interface HeldNavigate {
  sessionPath: string;
  sessionId: string;
  input: EngineNavigateTreeInput;
  queuedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  resolve: (result: EngineNavigateTreeResult) => void;
  reject: (err: unknown) => void;
}

/** 启动期持有 navigate 等待上限（C2）：冷启动实测 12–33s、大会话 85s，取 120s 兜底；
 *  到期合成 503 engine_not_ready 回执（不沿用 prompt 排队的 10 分钟上界——那是
 *  「消息已接受」语义，导航挂的是 HTTP 请求）。前端请求超时须略大于此值。 */
export const HELD_NAVIGATE_TIMEOUT_MS = 120_000;

/** 运行中允许整树读取（get_tree）的文件大小上限：引擎 get_tree 无分页无字段裁剪，回包超 worker
 *  单帧 16MB 会被隔离 worker、拗断在途回合（25MB/39MB 会话实录）；8MB 文件的树序列化后远小于 16MB */
export const TREE_WHILE_RUNNING_MAX_BYTES = 8 * 1024 * 1024;

/** waitTurnEnd 探询间隔：回合行清位由 agent_settled 事件驱动，这里只做有界兜底探询，
 *  仅在一次控制面操作（计划暂停）内运行。 */
const TURN_END_POLL_MS = 100;

/** 首条消息回执后等会话文件落盘的上限：引擎懒落盘（omo-ai 5.1.158 起 open 不建空文件），
 *  首条用户消息写盘可能略晚于 prompt 回执；正常毫秒级，等满仍不在才算未落盘。 */
const PERSIST_RECEIPT_WAIT_MS = 5_000;
const PERSIST_RECEIPT_POLL_MS = 50;

/** 单项目运行时（multi-session-parallel T3）：项目内全部会话引擎绑定态挂管 + 每会话
 * 回合表。引擎即会话（T1 键迁移），驾驶操作经 ensureForSession 解析目标会话专属引擎
 * 直驱；项目级互斥链/切换链/单槽（chain-runExclusive/switchTo/streamingId-streamingPath/
 * commandsList 垫路由）已退役。 */
export class ProjectRuntime {
  /** 会话引擎绑定态表：sessionPath → 绑定态（每会话一台引擎，T1 键迁移） */
  private readonly engines = new Map<string, SessionEngine>();
  /** 每会话在途回合表：sessionPath → 回合行（跨会话并行，可 N 行 running） */
  private readonly runningTurns = new Map<string, TurnRow>();
  /** 启动期排队表：sessionPath → 排队条目（每会话至多一条——第二个 prompt 撞 409
   *  already_processing 与在途回合同族；键=sessionPath 与回合表同口径，别名/durable
   *  同文件同判）。 */
  private readonly queuedStartupPrompts = new Map<string, QueuedStartupPrompt>();
  /** 启动期持有 navigate 表（C2）：sessionPath → 持有条目（每会话至多一个，第二个撞 409
   *  already_processing；与排队表分槽，互斥规则见 HeldNavigate） */
  private readonly heldNavigates = new Map<string, HeldNavigate>();
  /** 显式恢复进行中的会话（kickColdOpen：recover 先于车道登记，恢复流程里 unavailable→stopped
   *  的一瞬不是终态；2026-11-28 线上实录重发 3ms 后被误判“引擎已被停止”） */
  private readonly recovering = new Set<string>();
  /** manager state_changed 订阅（按需挂/卸：仅排队存在期间持有，队列清空即退订，
   *  无排队零常驻监听）。 */
  private offManagerEvent: (() => void) | null = null;
  /** wire sessionId → durable id 映射 miss 刷新防抖（跨引擎共享一轮） */
  private refreshInFlight = false;
  /** 未落盘新会话的 holder UUID → sessionPath 别名（仅内存，禁止持久化）。恒稳直查：
   * 别名是会话文件级事实（fork 别名指向的路径与源引擎绑定无关），不随单引擎崩溃清空。 */
  private readonly aliases = new Map<string, string>();
  /** 引擎已认领 durable id、首条消息回执后会话文件仍未落盘（docs08-2026-10-23-24-batch
   * 任务 6，t1 根因形态：引擎认领 sessionFile 却不写盘）。2026-12-19 起只在 prompt 回执
   * 复核失败时登记（引擎懒落盘：新会话 open 不建空文件，首条消息前文件不在是正常态，
   * 开门扇出不登记）。id → 认领的 sessionPath；resolveSession 对这类 id 报结构化
   * session_not_persisted 而非笼统 404，落盘补齐后解除。会话文件级机制与引擎数无关，
   * 不随单引擎绑定态弃置清空（保留不得删，删则 session_not_persisted 退化 404）。 */
  private readonly unpersistedClaims = new Map<string, string>();
  /** 已计过未读的 assistant 消息 id（幂等去重；封顶防泄漏）。条目 id 全局唯一，
   * 跨会话引擎共享不去重面（单引擎弃置不清——磁盘条目仍在，重读不重复计数）。 */
  private readonly countedMessages = new Set<string>();
  /** A5 速度环容量：每会话保留最近 N 条 assistant 消息 tok/s 样本（endedAt 序滑动） */
  private static readonly TURN_RING_CAPACITY = 20;
  /** 速度环在途起点封顶（end 缺席如引擎崩溃时不无限积累，同 countedMessages 处置） */
  private static readonly TURN_START_CAP = 200;

  constructor(
    private readonly manager: EngineProcessManager,
    readonly projectPath: string,
    private readonly opts: EngineRuntimeOptions,
  ) {}

  /** 项目内就绪会话引擎集合（读态/探询/命令面的项目级「就绪」判定基准；每会话一引擎） */
  private readyEngines(): SessionEngine[] {
    const out: SessionEngine[] = [];
    for (const state of this.engines.values()) {
      if (this.manager.getStatus(state.sessionPath)?.state === "ready") out.push(state);
    }
    return out;
  }

  /**
   * 开门单车道（任务 6，C3；ensuring Map 推广）：同 sessionPath 的一切 open——首开
   *  （ensureForSession）、参数开（createSession）、兑底重开（runTraced 撞
   *  no_active_session）、还原开（forkSession）——合并在途车道共享同一次建
   *  adapter+open_session。02:52:50 实录（webui-2026-11-06.log seq 0190-0194）引擎
   *  就绪瞬间五个并发网关 op 各自建 adapter 五路 open_session，引擎 in-flight 守卫
   *  全数拒绝（5×500）+ t9 诊断的 session_path_in_use 撞路，都在车道层消弭：引擎
   *  一次只见一路 open。合并等待者完成后各自套用自身 durableHint（与快路径同
   *  语义）。adapter 层 opening/reopening 在途合并保留为安全网（车道之下的第二道
   *  闸，不拆）。
   *  管理器崩溃自动重启后会造新 client：车道检测到 client 更换即弃置旧绑定态重建
   *  （旧 adapter 挂着死连接；回合在途先 crashSettleSession 合成收尾）。
   */
  private readonly openLanes = new Map<string, Promise<OpenLaneOutcome>>();

  private openLaneResolved(sessionPath: string, request: OpenLaneRequest = {}): Promise<OpenLaneOutcome> {
    const inFlight = this.openLanes.get(sessionPath);
    if (inFlight) {
      return inFlight.then((outcome) => {
        if (request.durableHint !== undefined) outcome.state.activeId = request.durableHint;
        return outcome;
      });
    }
    const run = this.runOpenLane(sessionPath, request).finally(() => {
      if (this.openLanes.get(sessionPath) === run) this.openLanes.delete(sessionPath);
    });
    this.openLanes.set(sessionPath, run);
    return run;
  }

  /** 状态面入口（ensureForSession/runTraced 兑底重开/forkSession 还原开用）：只要绑定态 */
  private openLane(sessionPath: string, request: OpenLaneRequest = {}): Promise<SessionEngine> {
    return this.openLaneResolved(sessionPath, request).then((outcome) => outcome.state);
  }

  private async runOpenLane(sessionPath: string, request: OpenLaneRequest): Promise<OpenLaneOutcome> {
    await this.manager.ensureRunning(sessionPath, this.projectPath);
    // 有界等待就绪（冷启动窗口竞态修复）：ensureRunning 返回时可能仍在 starting，
    // 立即 503 迫使用户手动重试三四次；改为等待握手完成（上限 15s，250ms 轮询）
    const deadline = Date.now() + (this.opts.laneReadyWaitMs ?? 15_000);
    let client = this.manager.getClient(sessionPath);
    while (client === undefined || this.manager.getStatus(sessionPath)?.state !== "ready") {
      if (Date.now() >= deadline) {
        throw new ApiError(503, "engine_not_ready", `项目引擎未就绪：${this.projectPath}`);
      }
      await new Promise((r) => setTimeout(r, 250));
      client = this.manager.getClient(sessionPath);
    }
    const existing = this.engines.get(sessionPath);
    if (existing && existing.client === client && !request.forceOpen) {
      // 快路径：绑定态在且 client 未换（落表后置不变量：表内条目的 open 必已成功）
      if (request.durableHint !== undefined) existing.activeId = request.durableHint;
      return { state: existing, id: existing.activeId ?? sessionPath, durable: false, sessionPath };
    }
    if (existing && existing.client !== client) {
      // client 更换（崩溃重启）：旧绑定态作废。回合若仍在途走 crashSettleSession
      // 合成收尾（幂等：进程崩溃事件已结算则此处空转）——不再沿用旧 ensure 的静默
      // 清位，静默清位会让前端流式态挂死（restartProject 注释同一缺陷形态）。
      this.crashSettleSession(sessionPath);
    }
    // 复用判定：forceOpen（绑定丢失重开/还原开）复用既有绑定态与 adapter——open 会
    // 刷新 adapter.active；首开/client 更换则新造（adapter.start 就绪探测期间车道
    // 在途，并发调用共享同一次建 adapter+探测，不再五路竞门）
    const state =
      existing && existing.client === client
        ? existing
        : await this.buildEngine(sessionPath, client);
    // 绑定 open（attach 幂等）：首开/重开不携 provider/model（沿用会话自身存档，
    // 与 T1 管理器裸 open 同形态，process-manager session bind 不携 provider/model）；
    // createSession 的参数开随车道直达。permissionPreset 全路径携带（入口 B）：车道
    // 请求显式值优先，缺省回落项目偏好 → full-access——client 来源命名模式是子代
    // 继承的唯一通道，不携带则子代落 ask（无宿主应答即永久卡死）
    const openArgs = {
      sessionPath,
      permissionPreset: this.resolvePermissionPreset(),
      ...request.open,
    };
    try {
      const opened = await state.adapter.openSession(openArgs);
      // 落表后置（02:53 病灶真身）：open 成功才落表——旧序先 set 后 open，落败
      //  adapter 占住 engines 表（active=null 永不自愈）→ 连环 no_active_session
      //  33 秒（webui-2026-11-06.log seq 0239-0326）；失败路径车道槽 finally 清空、
      //  条目不落，后续 op 重走车道自愈
      this.engines.set(sessionPath, state);
      const resolution = await this.fanOutAfterOpen(state, opened, request.durableHint);
      return { state, ...resolution };
    } catch (err) {
      // 三码可重开兜底（2026-11-24 事故修复）：开门阶段撞 session_closing 等三码（引
      // 擎侧 session worker 隔离态）时，既有三层兜底全部旁路——adapter rpcOp 只包会
      // 话 op、runTraced runBody 兑底在 ensure 之后、switchModel 只包模型切换——错误
      // 直达 500 internal（11-22 14:42 / 11-24 10:58:40 实录：引擎拉起后首个操作即
      // 撞 closing，全部会话端点同症）。此处车道内单点兑底：同 state/adapter 立即真
      // 实重开一次（重开=换新 worker 恢复会话，落盘 jsonl 不受损，与 rpcOp/runTraced
      // 兑底同语义），仍败映射 503 session_reopen_failed（对齐 switchModel 映射语
      // 义，客户端净错可重试）。注意重试在车道内进行，并发调用仍共享同一次 in-flight，
      // 不开重开风暴。
      if (!isSessionReopenableError(err)) {
        // 新造绑定态未落表即失败：退订 wire 监听防悬挂；已落表的 forceOpen 重开失败
        // 不清表（条目保留，后续 op 重走车道自愈——与旧 runTraced 兑底语义一致）
        if (state !== existing) state.detachEvents();
        throw err;
      }
      log.warn("gw", "openLane.reopen", {
        proj: projHash8(this.projectPath),
        session: sessionPath,
        reason: err instanceof Error ? err.message : String(err),
        rid: currentRid(),
      });
      try {
        const reopened = await state.adapter.openSession(openArgs);
        this.engines.set(sessionPath, state);
        const resolution = await this.fanOutAfterOpen(state, reopened, request.durableHint);
        return { state, ...resolution };
      } catch (reopenErr) {
        if (state !== existing) state.detachEvents();
        throw new ApiError(
          503,
          "session_reopen_failed",
          `会话重开失败（${reopenErr instanceof Error ? reopenErr.message : String(reopenErr)}），请稍后重试或重启引擎`,
        );
      }
    }
  }

  /** 建 adapter + 绑定态（首开/client 更换）：wire 事件监听先于 open 挂接——open
   *  窗口内到达的事件也有归属面；车道失败路径 detachEvents 防悬挂。 */
  private async buildEngine(sessionPath: string, client: RpcClient): Promise<SessionEngine> {
    const adapter: SenpiAdapter = new SenpiAdapter({
      projectDir: this.projectPath,
      agentDir: this.opts.agentDir ?? defaultAgentDir(),
      clientFactory: () => wrapLifecycleClient(client),
    });
    await adapter.start();
    const state = new SessionEngine(sessionPath, adapter, client);
    // 回合结束信号：abort 与正常收尾都会发 agent_end / agent_settled
    // （docs/verification/01 abort 实证），清单驱动标记与收尾监视。
    state.attachEvents((event) => this.onEngineEvent(state, event));
    return state;
  }

  /** 有界等待会话文件落盘（首条消息回执复核用）：已在则立即 true，否则轮询到上限。 */
  private async waitPersisted(sessionPath: string): Promise<boolean> {
    const deadline = Date.now() + (this.opts.persistReceiptWaitMs ?? PERSIST_RECEIPT_WAIT_MS);
    for (;;) {
      if (existsSync(sessionPath)) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, PERSIST_RECEIPT_POLL_MS));
    }
  }

  /** 开门成功后的固定扇出清单（任务 6，C3）：车道收编四处 open 调用点（首开/
   *  createSession 参数开/runTraced 兑底重开/forkSession 还原开）后，开门后的状态
   *  传播收敛为本函数一处（此前散落在 doEnsure/createSession/forkSession 各写各的）。
   *  固定清单四项：
   *  ① activeId ← durableHint（缺省用 open 响应会话 id——新会话未落盘时为 holder
   *     别名，仅内存态禁止持久化）；
   *  ② handleToDurable 映射回填：open 响应顶层 sessionId（routing handle，wire 事件
   *     同源）→ durable 即时记 + activeSessions 行回填（权威来源，
   *     docs/verification/05 P1-1：list_sessions 行含 durableSessionId）；
   *  ③ 管理器点亮：reportSessionActive（runningSessions 收录 routingId +
   *     lastActivityAt 重置——刚开门的引擎不落「开完即闲置」窗口；回合结束的
   *     agent_end/session_closed wire 事件按同 handle 摘除，忙判定口径归管理器）；
   *  ④ durable 升级：活跃行命中 durableSessionId → 认领即采信为会话身份，durable
   *     判定以磁盘为准（existsSync 复核，t1 铁律：口头认领不可信）——文件在：
   *     activeId 升级磁盘真身 id + 解除 unpersistedClaims；文件不在：正常的新会话
   *     首条消息前形态（2026-12-19 起引擎懒落盘，open 不再建空文件），durable=false
   *     进别名表但不登记 unpersistedClaims——落盘复核改在首条消息回执后（prompt），
   *     那时文件仍不在才登记并报结构化 session_not_persisted。
   *     aliases 保留（在途旧 id 请求仍需解析，不随升级清）。
   *  返回 durable 解析结果（id/durable/引擎认领 sessionPath——createSession 返回值
   *  供源）。
   *  不碰清单（do-NOT-touch，任务 6 固化）：runningTurns 回合表生命周期、PidRegistry、
   *  引擎侧两套注册态（process-manager 的 runningSessions/待答权限记账）只经
   *  reportSessionActive 等既有上报口触及，不越界直写；PM 绑定开（= 车道第一相位）
   *  留在 process-manager 不并入 adapter、probe 裸 send 语义
   *  不改；adapter 层 opening/reopening 保留为安全网不拆。 */
  private async fanOutAfterOpen(
    state: SessionEngine,
    opened: EngineOpenSessionResult,
    durableHint: string | undefined,
  ): Promise<{ id: string; durable: boolean; sessionPath: string }> {
    state.activeId = durableHint ?? opened.sessionId;
    this.rememberHandleFor(state, opened.routingId, durableHint);
    let id = state.activeId;
    let durable = false;
    try {
      const rows = await state.adapter.activeSessions();
      this.rememberHandleRows(state, rows);
      const row = rows.find((r) => r.sessionPath === opened.sessionPath && r.durableSessionId);
      if (row?.durableSessionId) {
        id = row.durableSessionId;
        durable = existsSync(opened.sessionPath);
        state.activeId = row.durableSessionId;
        this.rememberHandleFor(state, opened.routingId, row.durableSessionId);
        if (durable) {
          this.unpersistedClaims.delete(row.durableSessionId);
        }
        // 文件不在：新会话首条消息前的正常形态（引擎懒落盘），不登记 unpersistedClaims
      }
    } catch {
      // 活跃行查询失败不影响开门主链路（降级：activeId=durableHint/别名态）
    }
    // 管理器点亮（③）：放 try 外——扇出异常不应反噬已成功的 open
    this.manager.reportSessionActive(state.sessionPath, opened.routingId);
    return { id, durable, sessionPath: opened.sessionPath };
  }

  /** 单引擎 wire 事件（T3：监听器绑定具体会话引擎，结算作用域=本引擎唯一会话的回合行） */
  private onEngineEvent(state: SessionEngine, event: unknown): void {
    const wire = event as {
      type?: string;
      sessionId?: unknown;
      id?: unknown;
      entry?: { type?: unknown; id?: unknown; message?: { role?: unknown } };
      message?: { role?: unknown; usage?: unknown };
    };
    const type = wire.type;
    if (type === "agent_end" || type === "agent_settled" || type === "agent_idle") {
      // 事件归属校验（决策 9a 原语义保留，作用域收缩为本引擎；2026-11-06 A→B 双键
      // 口径补丁）：wire sessionId（routing handle）先按源引擎绑定态解析 durable，
      // 解析命中须等于回合行 sessionId 才触发 onRoundSettled——不等 = 兄弟会话错触
      // （与 2026-11-05 A→B 串显同源：跨引擎同槽别名撞值），只清位不触发；绑定态
      // 解析 miss 回退裸 handle 等值判定（见下方语句内注释）：别名回合自身 handle
      // 即身份证明放行，错触的兄弟 handle 归属未证明同样只清位不触发（宁漏触发，
      // 由 settle watchdog 合成路径兜底）。兄弟会话回合挂在各自引擎监听器下互不受
      // 扰（T3 必修面：旧项目级单监听按 projectPath 结算会误清兄弟回合）。
      const turn = this.runningTurns.get(state.sessionPath);
      const settleInfo =
        turn && typeof wire.sessionId === "string"
          ? this.captureSettleInfo(
              turn,
              // 绑定态解析 miss 回退裸 handle 等值：别名回合（回合行 sessionId 即
              // wire handle）由此放行；错触的兄弟 handle 与本会话身份不等 → null。
              this.durableSessionIdFor(wire.sessionId, state.sessionPath) ?? wire.sessionId,
            )
          : null;
      if (turn) this.settleTurn(turn, `frame:${type}`);
      if (settleInfo) this.opts.onRoundSettled?.(this.projectPath, settleInfo, type);
      return;
    }
    // A5 回合速度环挂点：assistant 消息 message_start 记起点、message_end 取
    // message.usage.output 配对（05 P1-4：消息级 usage 落在 message_end 上）。
    // user 消息同样产生两事件但无 usage 实证（05 P1-4），一律忽略。
    if (type === "message_start" || type === "message_end") {
      this.recordTurnSpeedEvent(state, wire, type);
      return;
    }
    // 未读计数接线（todo 15 发现刷新归零）：assistant 消息条目落地即 unread+1。
    // 事件源取 entry_appended（entry.type==="message" 且 role=assistant）——
    // entry.id 是磁盘条目 id，天然满足「按 entryId 幂等」；message_end 的
    // message 体无 id 字段（实证），不作未读源。
    // 设计取舍：主动查看中的会话同样递增——前端在回合落定时对当前选中会话
    // 补发 POST /:id/read（清零+last_read），服务端不做「正在看」判定。
    if (type === "entry_appended" && wire.entry && wire.entry.type === "message") {
      const role = wire.entry.message?.role;
      const entryId = typeof wire.entry.id === "string" ? wire.entry.id : undefined;
      const handle = typeof wire.sessionId === "string" ? wire.sessionId : undefined;
      if (role === "assistant" && entryId && handle) {
        this.recordUnreadFor(handle, entryId, state.sessionPath);
      }
    }
  }

  /** 入口 B（senpi#6670 族）：本项目 open_session 应携带的权限预设。
   *  链：车道请求显式值（调用方传入）> 项目偏好（组合根接 readProjectPreferences）
   *  > full-access（与引擎无名会话根档同档：根行为不变，子代从 ask 升到与根同级）。
   *  非法档位名回退 full-access（引擎对未知名字报 invalid_launch_profile 拒开）。 */
  private resolvePermissionPreset(): string {
    const pref = this.opts.projectPermissionPreset?.(this.projectPath) ?? null;
    return PERMISSION_PRESET_NAMES.includes(pref as (typeof PERMISSION_PRESET_NAMES)[number])
      ? (pref as string)
      : "full-access";
  }

  /** 驾驶操作路由：解析目标会话 → 确保其专属引擎就绪并返回绑定态（T3 会话路由：
   * 引擎即会话，无切换 RPC）。未知会话按 resolveSession 原语义 404。 */
  private async ensureForSession(sessionId: string): Promise<SessionEngine> {
    const row = await this.resolveSession(sessionId);
    // 思考档三链 A（修复 max 被引擎默认 high 覆盖的根因一）：重开既有会话显式带档——
    // 会话 jsonl 落定记录（最后一条 thinking_level_change）> 项目偏好 preferredThinkingLevel
    // > 不传（引擎自身 settings.json 默认）。链前位命中即不再后探。
    const level =
      readSessionThinkingLevel(row.path) ?? this.opts.projectThinkingLevel?.(this.projectPath) ?? undefined;
    return this.openLane(row.path, {
      durableHint: row.id,
      ...(level !== undefined ? { open: { thinkingLevel: level } } : {}),
    });
  }

  /** assistant 消息条目落地 → unread+1；按 entry id 幂等（同一 entry 只计一次）。
   * durable 解析按源引擎绑定作用域（双键口径，与 SSE 信封注入同源）。 */
  private recordUnreadFor(handle: string, entryId: string, sessionPath: string): void {
    if (this.countedMessages.has(entryId)) return;
    this.countedMessages.add(entryId);
    if (this.countedMessages.size > 2000) {
      // Set 保持插入序，裁掉最早的半量，防长驻进程缓慢泄漏
      for (const key of [...this.countedMessages].slice(0, 1000)) this.countedMessages.delete(key);
    }
    const durable = this.durableSessionIdFor(handle, sessionPath);
    if (durable) this.opts.recordUnread?.(this.projectPath, durable);
  }

  /** A5 挂点实现：assistant 消息 start/end 配对 → tok/s 样本入环。
   * 配对口径铁律：仅 assistant 消息；起点按 wire sessionId 存取（同 handle 同时至多
   * 一条 assistant 在途的串行假设，见字段注释）；无配对起点、output ≤ 0、elapsed ≤ 0
   * 或非有限值的样本一律丢弃。
   * durable 解析用回调作用域内现成的 durableSessionIdFor（prompt 回执已回填映射，
   * assistant 事件到达时正常命中）；miss 时起点快照存 undefined，end 再解析一次。 */
  private recordTurnSpeedEvent(
    state: SessionEngine,
    wire: { sessionId?: unknown; message?: { role?: unknown; usage?: unknown } },
    phase: "message_start" | "message_end",
  ): void {
    if (wire.message?.role !== "assistant") return;
    const handle = typeof wire.sessionId === "string" ? wire.sessionId : undefined;
    if (handle === undefined) return;
    if (phase === "message_start") {
      if (state.messageStartAt.size >= ProjectRuntime.TURN_START_CAP) {
        // Map 保持插入序，裁掉最早半量残留（end 缺席样本不再积累）
        for (const key of [...state.messageStartAt.keys()].slice(0, ProjectRuntime.TURN_START_CAP / 2)) {
          state.messageStartAt.delete(key);
        }
      }
      state.messageStartAt.set(handle, {
        at: Date.now(),
        durable: this.durableSessionIdFor(handle, state.sessionPath),
      });
      return;
    }
    const start = state.messageStartAt.get(handle);
    state.messageStartAt.delete(handle);
    if (!start) return;
    const usage = (wire.message.usage ?? null) as Record<string, unknown> | null;
    const output = usage && typeof usage === "object" ? Number(usage.output) : NaN;
    const elapsedMs = Date.now() - start.at;
    if (!Number.isFinite(output) || output <= 0 || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
    const durable = start.durable ?? this.durableSessionIdFor(handle, state.sessionPath);
    if (!durable) return;
    const ring = state.turnSpeedByDurable.get(durable) ?? [];
    ring.push({ tokPerSec: output / (elapsedMs / 1000), endedAt: new Date().toISOString() });
    if (ring.length > ProjectRuntime.TURN_RING_CAPACITY) ring.shift();
    state.turnSpeedByDurable.set(durable, ring);
  }

  /** A5 速度环只读快照（turns 为拷贝防外泄内部数组；空环 averageTokPerSec=0；
   * 样本归属目标会话引擎的环） */
  private turnSpeedSnapshot(state: SessionEngine, durable: string): EngineTurnSpeed {
    const ring = state.turnSpeedByDurable.get(durable) ?? [];
    const turns = ring.map((t) => ({ ...t }));
    const averageTokPerSec =
      turns.length > 0 ? turns.reduce((sum, t) => sum + t.tokPerSec, 0) / turns.length : 0;
    return { turns, averageTokPerSec };
  }

  // ---- 收尾监视（todo 16 实证：个别回合收尾 wire 事件全部缺席）----
  // prompt 接受后以 settlePollMs 间隔 get_state 辅助监视：引擎确实空闲
  // （isStreaming=false）且宽限期内真实收尾事件未到 → 合成 agent_settled
  //（synthetic:true）进事件流，保证下游「回合结束」语义完整。仅在回合
  // 进行中运行，回合正常收尾即停；消息内容补全靠前端 GET messages 兜底。

  /** 回合接受后启动收尾监视（幂等；每回合一个轮询，仅回合进行中运行，严禁常态化轮询） */
  private startSettleWatch(turn: TurnRow): void {
    if (turn.settleTimer) return;
    const pollMs = this.opts.settlePollMs ?? 2000;
    turn.settleTimer = setInterval(() => {
      void this.checkSettle(turn).catch(() => undefined);
    }, pollMs);
    turn.settleTimer.unref?.();
  }

  private stopTurnWatch(turn: TurnRow): void {
    if (turn.settleTimer) {
      clearInterval(turn.settleTimer);
      turn.settleTimer = null;
    }
    if (turn.graceTimer) {
      clearTimeout(turn.graceTimer);
      turn.graceTimer = null;
    }
  }

  private async checkSettle(turn: TurnRow): Promise<void> {
    // 回合已被结算/替换：停本轮询（行身份判定，替代旧 roundSeq 过期判定）
    if (this.runningTurns.get(turn.sessionPath) !== turn) {
      this.stopTurnWatch(turn);
      return;
    }
    const state = this.engines.get(turn.sessionPath);
    const client = state?.client;
    if (!state || !client) {
      this.stopTurnWatch(turn);
      return;
    }
    let isStreaming: unknown;
    try {
      const resp = await (client as unknown as { getState: () => Promise<{ isStreaming?: unknown }> }).getState();
      isStreaming = resp.isStreaming;
    } catch {
      return; // get_state 偶发失败不判收尾，下一轮再查
    }
    if (isStreaming !== false || this.runningTurns.get(turn.sessionPath) !== turn) return;
    // 引擎已空闲但真实收尾事件未到：宽限一次（真实事件迟到则落定后跳过）
    if (turn.graceTimer) return;
    turn.graceTimer = setTimeout(() => {
      turn.graceTimer = null;
      if (this.runningTurns.get(turn.sessionPath) !== turn) return;
      this.synthesizeSettled(turn);
    }, this.opts.settleGraceMs ?? 5000);
    turn.graceTimer.unref?.();
  }

  /** 清位前捕获回合收尾信息（同会话配对校验，决策 9a 原语义保留）。
   * resolvedDurable 为 wire sessionId 的 durable 解析结果：非 undefined 时必须
   * 等于回合行 sessionId（归属证明），不一致返回 null（并发错触防护）。 */
  private captureSettleInfo(
    turn: TurnRow,
    resolvedDurable: string | undefined,
  ): { sessionId: string; sessionPath: string } | null {
    if (resolvedDurable !== undefined && resolvedDurable !== turn.sessionId) return null;
    return { sessionId: turn.sessionId, sessionPath: turn.sessionPath };
  }

  /** 合成 agent_settled：带 synthetic 标记；sessionId 直接用回合行 id（流式中的
   * 会话必已 open，identity 已知），前端信封回退路径可直接路由。 */
  private synthesizeSettled(turn: TurnRow): void {
    const sessionId = turn.sessionId;
    // 合成路径 sessionId 即回合行 id（knownDurable 令信封 durableLookup 直认
    // durable 形态）；settleInfo 清位前捕获，onRoundSettled reason="settle_watchdog"
    const settleInfo = { sessionId, sessionPath: turn.sessionPath };
    this.settleTurn(turn, "settle_watchdog");
    this.opts.onRoundSettled?.(this.projectPath, settleInfo, "settle_watchdog");
    this.opts.publishSyntheticEvent?.(this.projectPath, {
      type: "agent_settled",
      synthetic: true,
      sessionId,
      reason: "settle_watchdog",
    });
  }

  /** 回合落定：清回合行（GET /api/sessions active/runState 随之清位）+ 停该回合监视；
   *  reason 为结算路径留痕（观测面补点 2026-11-18：回合簿记与前端 [fe.run] 迁移日志
   *  对齐，runState 三态的回合侧证据） */
  private settleTurn(turn: TurnRow, reason = "settled"): void {
    this.stopTurnWatch(turn);
    if (this.runningTurns.get(turn.sessionPath) === turn) {
      this.runningTurns.delete(turn.sessionPath);
      log.info("gw", "turn.end", {
        session: turn.sessionId.slice(0, 8),
        proj: projHash8(this.projectPath),
        reason,
        rid: currentRid(),
      });
    }
  }

  /** 单会话引擎崩溃/不可用（multi-session-parallel T3 必修：事件按 sessionPath 路由
   * 到本方法，只结算该会话回合——旧按 projectPath 全结会误杀同项目兄弟回合）：
   * 回合进行中则先合成收尾事件（reason:"engine_crash"）——前端 agent_settled 驱动
   * settleStreaming 立即解锁、可继续发新 prompt（消息内容缺口靠 GET messages 兜底）；
   * 随后弃置该引擎绑定态（ensure 按 client 更换重建）。不合成则前端流式态挂死至手动刷新。 */
  crashSettleSession(sessionPath: string): void {
    const turn = this.runningTurns.get(sessionPath);
    if (turn) {
      const sessionId = turn.sessionId;
      this.settleTurn(turn, "engine_crash");
      this.opts.publishSyntheticEvent?.(this.projectPath, {
        type: "agent_settled",
        synthetic: true,
        sessionId,
        reason: "engine_crash",
      });
    }
    this.invalidateEngine(sessionPath);
  }

  /** 项目级结算（restartProject 用）：全部在途回合逐会话合成收尾后弃置全部引擎绑定态
   * （旧 crashSettle 的项目级入口，T3 后逐会话执行互不误伤）。 */
  crashSettleAll(): void {
    for (const path of [...this.runningTurns.keys()]) this.crashSettleSession(path);
    for (const path of [...this.engines.keys()]) this.invalidateEngine(path);
  }

  /** 单会话引擎绑定态弃置（崩溃/重启/停用）：事件退订 + 状态整体丢弃，ensure 按
   * client 更换重建。句柄/速度环随绑定态消失：旧 handle 属于已死进程，保留只会误映射。
   * 别名表与 unpersistedClaims 是会话文件级机制（跨引擎恒稳），不在单引擎清理面内——
   * 清了会误伤兄弟会话的在途解析（T3 收编注记）。 */
  private invalidateEngine(sessionPath: string): void {
    const state = this.engines.get(sessionPath);
    if (!state) return;
    state.detachEvents();
    this.engines.delete(sessionPath);
  }

  /** 全停清态（stopAll 原语义：不合成收尾）——回合行清位（停监视定时器）+ 全部引擎
   * 绑定态弃置；别名/认领一并清（旧 invalidate 全量口径）。 */
  invalidateAll(): void {
    // 启动期排队随全停失效：等待载体（引擎）已被全停清空，逐条走超时路径（合成
    // queued_prompt_timeout，消息不投递——byte-once 铁律下载体状态不确定绝不投）
    for (const path of [...this.queuedStartupPrompts.keys()]) this.expireQueuedStartupPrompt(path);
    for (const turn of [...this.runningTurns.values()]) {
      this.stopTurnWatch(turn);
      this.runningTurns.delete(turn.sessionPath);
      log.info("gw", "turn.end", {
        session: turn.sessionId.slice(0, 8),
        proj: projHash8(this.projectPath),
        reason: "invalidate_all",
        rid: currentRid(),
      });
    }
    for (const path of [...this.engines.keys()]) this.invalidateEngine(path);
    this.aliases.clear();
    this.unpersistedClaims.clear();
  }

  /** 引擎就绪时的**回合进行中**会话路径并集（active 字段语义 = 回合进行中，todo 15 修复；
   * T3 后项目内全部会话引擎并集，可多行）。无就绪引擎返回 null（不触发 spawn）。 */
  async activeSessionPaths(): Promise<string[] | null> {
    const rows = await this.probeRunStates();
    return rows === null ? null : [...rows.keys()];
  }

  /** 运行态三态探询（docs08-r6 任务 11，EngineGateway.peekRunStates 供源；T3 后
   *  每会话一引擎、可 N 行）：只读现有状态三源推导——回合行占用（sessionPath 键）；
   *  该会话引擎快照 pendingPermissions 非空（引擎粒度记账，随 T3 归位到目标会话）；
   *  流式会话 pendingQuestions 非空（阻塞型提问挂起回合）。仅回合在途引擎才发 RPC
   *  （activeSessions 回填 + get_state 探询），空闲引擎零常态 RPC；失败按无未决
   *  提问降级不炸列表。无就绪引擎返回 null（不触发 spawn，active 同口径）。 */
  private async probeRunStates(): Promise<Map<string, ServerSessionRunState> | null> {
    const states = this.readyEngines();
    if (states.length === 0) return null;
    const out = new Map<string, ServerSessionRunState>();
    const probes: string[] = [];
    for (const state of states) {
      const turn = this.runningTurns.get(state.sessionPath);
      if (!turn) continue;
      // open 态行有副产物价值：顺带回填 handle→durable 映射（权威来源）
      try {
        const rows = await state.adapter.activeSessions();
        this.rememberHandleRows(state, rows);
      } catch {
        // 探询失败不阻塞 active 判定
      }
      const permission =
        (this.manager.getStatus(state.sessionPath)?.pendingPermissions ?? []).length > 0;
      let question = false;
      try {
        question = (await state.adapter.pendingQuestions()).length > 0;
      } catch {
        // get_state 失败按无未决提问降级：runState 落 running，不因探询失败炸整个列表
      }
      out.set(state.sessionPath, deriveSessionRunState({ streaming: true, permission, question }));
      probes.push(
        `${state.sessionPath.slice(-16)}:${out.get(state.sessionPath)}(${permission ? "perm" : question ? "question" : "streaming"})`,
      );
    }
    // 探询留痕（观测面补点 2026-11-18）：非 idle 结果落一行推导证据（回合占用 +
    // permission/question 源），服务端真相源与前端 resync/reconcile 对账的衔接证据；
    // 仅非空时记（空闲列表零噪音）
    if (out.size > 0) {
      log.info("gw", "probe", { proj: projHash8(this.projectPath), rows: probes, rid: currentRid() });
    }
    return out;
  }

  /** 运行态三态探询（EngineGateway.peekRunStates 供源，见 probeRunStates） */
  async peekRunStates(): Promise<Map<string, ServerSessionRunState> | null> {
    return this.probeRunStates();
  }

  /** 活跃会话行的 handle→durableSessionId 回填（list_sessions 行两个字段都有，权威来源；
   * 行归属其会话引擎的映射表） */
  private rememberHandleRows(
    state: SessionEngine,
    rows: Array<{ sessionId?: string; durableSessionId?: string }>,
  ): void {
    for (const row of rows) {
      if (row.sessionId && row.durableSessionId) {
        state.handleToDurable.set(row.sessionId, row.durableSessionId);
        state.knownDurable.add(row.durableSessionId);
      }
    }
  }

  private rememberHandleFor(state: SessionEngine, handle: string | undefined, durableId: string | undefined): void {
    if (!handle || !durableId) return;
    state.handleToDurable.set(handle, durableId);
    state.knownDurable.add(durableId);
  }

  /** wire sessionId（routing handle）→ durable id：帧归属以源引擎绑定为准（双键口径）。
   * sessionPath（引擎键）提供时只查该引擎绑定态——holder 别名（rpc-N）每引擎进程独立
   * 编号，跨全部引擎 first-hit-wins 会把同槽别名解析到兄弟会话（A→B 输出串显事故
   * 2026-11-05，排查报告 notes/facts/senpi-webui-ab-stream-crossdisplay-2026-11-05.md）;
   * 绑定已弃置（引擎死亡/重启）返回 undefined，不跨引擎猜。sessionPath 缺席为
   * 兼容/诊断路径：knownDurable 直认（durable id 全局唯一无撞值面）+ 项目内仅一台
   * 绑定引擎时查其 handleToDurable（多引擎下别名歧义宁缺毋串）；合成事件的
   * sessionId 本身是 durable id，由此直认。miss 时异步刷新绑定引擎活跃会话行
   * （去重防事件风暴期间 RPC 刷屏）。 */
  durableSessionIdFor(handle: string, sessionPath?: string): string | undefined {
    if (sessionPath !== undefined) {
      const state = this.engines.get(sessionPath);
      if (state === undefined) return undefined;
      const hit = state.handleToDurable.get(handle);
      if (hit !== undefined) return hit;
      if (state.knownDurable.has(handle)) return handle;
      this.scheduleHandleRefresh([state]);
      return undefined;
    }
    for (const state of this.engines.values()) {
      if (state.knownDurable.has(handle)) return handle;
    }
    if (this.engines.size === 1) {
      const state = [...this.engines.values()][0]!;
      const hit = state.handleToDurable.get(handle);
      if (hit !== undefined) return hit;
    }
    this.scheduleHandleRefresh([...this.engines.values()]);
    return undefined;
  }

  /** 映射 miss 刷新防抖（跨绑定共享一轮；单引擎绑定态只刷自身，零兄弟引擎 RPC） */
  private scheduleHandleRefresh(states: SessionEngine[]): void {
    if (this.refreshInFlight || states.length === 0) return;
    this.refreshInFlight = true;
    void Promise.allSettled(
      states.map(async (state) => {
        try {
          this.rememberHandleRows(state, await state.adapter.activeSessions());
        } catch {
          // 单引擎刷新失败不影响其余
        }
      }),
    ).finally(() => {
      this.refreshInFlight = false;
    });
  }

  /** 采集增强批：上次 store 扫描指纹（path+modified 汇总哈希 8 位；变化记 info——抓 CLI 跨进程双写/外部改动） */
  private storeFingerprint: string | undefined;

  /** SDK 直读会话库（不依赖引擎进程，sessionsList 不走 rpc；T3 后每次用临时裸
   * adapter 直读——磁盘读不挂任何引擎绑定态，与运行时引擎零耦合） */
  async listStore(): Promise<EngineSessionSummary[]> {
    const adapter = new SenpiAdapter({
      projectDir: this.projectPath,
      agentDir: this.opts.agentDir ?? defaultAgentDir(),
    });
    const rows = await adapter.sessionsList(this.projectPath);
    this.observeStoreScan(rows);
    return rows;
  }

  /** 采集增强批：store 扫描观测（行数+指纹；指纹变化 info 一行——外部改动现形）。观测失败不影响主链路 */
  private observeStoreScan(rows: EngineSessionSummary[]): void {
    try {
      const fp = createHash("sha256")
        .update(rows.map((r) => `${r.path}:${r.modified}`).join("|"))
        .digest("hex")
        .slice(0, 8);
      const prev = this.storeFingerprint;
      this.storeFingerprint = fp;
      if (prev !== undefined && prev !== fp) {
        log.info("gw", "store.changed", { proj: projHash8(this.projectPath), rows: rows.length, fp, prev });
      }
      if (log.isDebugEnabled()) {
        log.debug("gw", "store.scan", { proj: projHash8(this.projectPath), rows: rows.length, fp });
      }
    } catch {
      // 指纹/观测异常静默：不干扰主链路
    }
  }

  /** 在本项目中按 id 查会话（活跃态 → store 行 → 未落盘别名）；查不到抛 404。
 *  采集增强批：命中层级逐次观测（debug），404 miss 时 warn 带全量上下文
 *  （index/activeId/aliases/claims/磁盘行数）——「session 找不到」确诊主数据源 */
  async resolveSession(sessionId: string): Promise<EngineSessionSummary> {
    const tResolve = performance.now();
    let hit = "?";
    let rowsSeen = -1;
    try {
    // 引擎认领却从未落盘的会话（t1 根因形态）：先于三级查找报结构化错误——
    // 笼统 404「会话不存在」会让用户误以为删库，实际是引擎承诺的 sessionFile
    // 从未写盘（任务 6 消静默）。409 与 exportSessionHtml 的 session_not_persisted 同码。
    const claimedPath = this.unpersistedClaims.get(sessionId);
    if (claimedPath) {
      // 自愈：若引擎此后补写了文件（懒落盘），解除认领记录按正常会话解析
      if (existsSync(claimedPath)) {
        this.unpersistedClaims.delete(sessionId);
      } else {
        hit = "claim_unpersisted";
        log.warn("gw", "resolve.claim", {
          session: sessionId.slice(0, 8),
          proj: projHash8(this.projectPath),
          claimed: claimedPath.slice(-48),
          rid: currentRid(),
        });
        throw new ApiError(
          409,
          "session_not_persisted",
          `会话被引擎认领但从未落盘（${claimedPath}），数据可能未持久化：${sessionId}`,
        );
      }
    }
    // 活跃会话快捷路径：刚创建未落盘的会话不在 store 行内，活跃态即可定位
    // （T3：跨全部会话引擎查活跃行——每引擎唯一会话，命中即其绑定路径）
    for (const st of this.engines.values()) {
      if (st.activeId !== sessionId) continue;
      const active = st.adapter.getActiveSession();
      if (active) {
        hit = "active";
        return {
          path: active.sessionPath,
          id: sessionId,
          cwd: this.projectPath,
          created: new Date().toISOString(),
          modified: new Date().toISOString(),
          messageCount: 0,
          firstMessage: "",
        };
      }
    }
    const rows = await this.listStore();
    rowsSeen = rows.length;
    const row = rows.find((r) => r.id === sessionId);
    if (row) {
      hit = "store";
      return row;
    }
    const aliasPath = this.aliases.get(sessionId);
    if (aliasPath) {
      hit = "alias";
      return {
        path: aliasPath,
        id: sessionId,
        cwd: this.projectPath,
        created: new Date().toISOString(),
        modified: new Date().toISOString(),
        messageCount: 0,
        firstMessage: "",
      };
    }
    hit = "miss";
    throw new ApiError(404, "session_not_found", `会话不存在（项目 ${this.projectPath}）：${sessionId}`);
    } catch (err) {
    if (err instanceof ApiError && err.code === "session_not_found") {
      log.warn("gw", "resolve.miss", {
        session: sessionId.slice(0, 8),
        proj: projHash8(this.projectPath),
        rows: rowsSeen,
        aliases: this.aliases.size,
        claims: this.unpersistedClaims.size,
        engines: this.engines.size,
        rid: currentRid(),
        ms: Math.round(performance.now() - tResolve),
      });
    }
    throw err;
    } finally {
    if (hit !== "miss" && log.isDebugEnabled()) {
      log.debug("gw", "resolve", {
        session: sessionId.slice(0, 8),
        proj: projHash8(this.projectPath),
        hit,
        rows: rowsSeen,
        ms: Math.round(performance.now() - tResolve),
        rid: currentRid(),
      });
    }
    }
  }

  /** Fix0 性能埋点（docs08-2026-10-22-batch 任务 1；UL_OMO_WEBUI_DEBUG_PERF 默认关）：
   * 包一层 ④ensure 计时，body 内部自记 ①rpc 段（T3：②runExclusive 排队与 ③switchTo
   * 开仓段随互斥链/切换链退役消失）；收尾（含失败）统一落一行 [perf] 日志。关闭路径
   * 与原实现等价：不建 span、不计时，仅 body 写入共享哑对象（无读者）。 */
  private runTraced<T>(op: string, sessionId: string, body: (span: PerfSpan, state: SessionEngine) => Promise<T>): Promise<T> {
    // 采集增强批：gateway op 观测行（失败 warn / 慢于 1s info / 其余 debug）。
    //  与 [perf] 行契约并行互不干扰；默认 info 级下只有失败与慢 op 落盘零噪。
    //  非 DEBUG_PERF 路径不读共享哑 span（其段字段是历史写入残留，不可信），仅记总耗时。
    const tOp = performance.now();
    let seenErr: unknown;
    const logGw = (span: PerfSpan | null): void => {
      const ms = performance.now() - tOp;
      const failed = seenErr !== undefined;
      if (!failed && !log.isDebugEnabled() && ms <= 1000) return;
      const f: Record<string, LogVal> = {
        op,
        session: sessionId.slice(0, 8),
        proj: projHash8(this.projectPath),
        ms: Math.round(ms),
        rid: currentRid(),
      };
      if (span) {
        if (span.ensureMs !== undefined) f.ensureMs = span.ensureMs;
        if (span.queueWaitMs !== undefined) f.queueWaitMs = span.queueWaitMs;
        if (span.switchToMs !== undefined) f.switchToMs = span.switchToMs;
        if (span.rpcMs !== undefined) f.rpcMs = span.rpcMs;
        if (span.entries !== undefined) f.entries = span.entries;
      }
      if (failed) {
        f.err = perfErrCode(seenErr);
        log.warn("gw", "op", f);
      } else if (ms > 1000) {
        log.info("gw", "op", { ...f, slow: 1 });
      } else {
        log.debug("gw", "op", f);
      }
    };
    // no_active_session 兜底重开（2026-11-06 02:53 实录，server/data/logs/webui-2026-11-06.log
    //  seq 0239-0326）：开局竞态落败的 adapter（active=null）占住 engines 表后，UI 轮询
    //  messages/usage/queueList 连环 no_active_session 33 秒（02:53:00.511→02:53:33.760）
    //  直到用户刷新——adapter 层 rpcOp 兜底只包 RPC 调用，requireActive() 在其之外抛出
    //  即被旁路，错误直达本层只落 logGw 无自愈。此处单点兜底：鸭子判定命中 → 同路径
    //  （openLane forceOpen，任务 6）同路径重开一次（并发失败共享同一次重开，不开重开风暴）
    //  → body 恰好重试一次；重试仍败按原样抛，不吞其它错误、不改变请求语义。
    const runBody = async (span: PerfSpan, state: SessionEngine): Promise<T> => {
      try {
        return await body(span, state);
      } catch (err) {
        if (!isSessionReopenableError(err)) throw err;
        log.info("gw", "op.reopen", {
          op,
          session: sessionId.slice(0, 8),
          proj: projHash8(this.projectPath),
          rid: currentRid(),
        });
        // 车道收编（任务 6）：兑底重开走同 sessionPath 单车道（forceOpen）——并发
        // 失败共享同一次重开（车道 + adapter 层 reopening 双层合并），不开重开风暴；
        // 扇出（handle 映射回填/管理器点亮）由 fanOutAfterOpen 统一承担
        await this.openLane(state.sessionPath, { forceOpen: true, durableHint: sessionId });
        return body(span, state);
      }
    };
    if (!debugPerfOn()) {
      // 关闭路径与原实现等价：解析目标会话专属引擎（ensure 内联）后直驱
      return this.ensureForSession(sessionId)
        .then((state) => runBody(INERT_PERF_SPAN, state))
        .then(
          (r) => {
            logGw(null);
            return r;
          },
          (err: unknown) => {
            seenErr = err;
            logGw(null);
            throw err;
          },
        );
    }
    const span: PerfSpan = { op, proj: projHash8(this.projectPath), session: sessionId };
    const t0 = performance.now();
    return this.ensureForSession(sessionId)
      .catch((err) => {
        span.ensureMs = performance.now() - t0;
        span.err = perfErrCode(err);
        throw err;
      })
      .then((state) => {
        span.ensureMs = performance.now() - t0;
        return runBody(span, state);
      })
      .catch((err) => {
        seenErr = err;
        span.err ??= perfErrCode(err);
        throw err;
      })
      .finally(() => {
        logPerfSpan(span);
        logGw(span);
      });
  }

  // T3 退役注记：runExclusive 互斥链/switchTo 切换链/项目级 requireAdapter 单槽取用面
  // 随会话路由重建移除（引擎即会话，操作经 ensureForSession 取绑定态直驱；句柄回填
  // 收编为 rememberHandleFor/rememberHandleRows 按绑定态直写）。

  async createSession(opts: {
    provider?: string;
    modelId?: string;
    thinkingLevel?: EngineThinkingLevel;
  }): Promise<{ id: string; sessionPath: string; durable: boolean }> {
    // T3 收口（原 T1 过渡语义定版）：新会话路径由运行时预生成（uuid 文件名落项目会话
    // 库目录，编码与引擎同算法；引擎接受任意文件名的既有实证 = probe gate 试写探针）。
    // 车道即建该会话专属引擎并绑定 open 路径，「每引擎只绑死自己会话」的键不变量
    // 从建会话起成立；显式参数（provider/model/thinkingLevel）随车道首开直达
    // （F5：open_session 逐会话覆盖）。路径权威永久归运行时。
    const sessionPath = join(
      this.opts.agentDir ?? defaultAgentDir(),
      "sessions",
      encodeCwdToSessionDirName(this.projectPath),
      `${randomUUID()}.jsonl`,
    );
    // 车道收编（任务 6）：显式参数随车道直达首开（provider/model/thinkingLevel 一次
    // open 生效，替代旧「ensure 裸开 + 二次同路径参数 open 覆盖」两连发，attach 幂等
    // 语义不变）；durable 解析/别名登记/unpersistedClaims/管理器点亮收敛在
    // fanOutAfterOpen 固定清单（活跃行命中即采信 durable 身份；磁盘复核/别名退化为
    // 仅内存 holder 别名）
    const lane = await this.openLaneResolved(sessionPath, {
      open: { provider: opts.provider, modelId: opts.modelId, thinkingLevel: opts.thinkingLevel },
    });
    if (!lane.durable) {
      // 未落盘：id 为引擎认领的会话身份（未落盘时仅在内存别名表可解析）；引擎懒落盘
      // 下这是新会话首条消息前的正常形态，落盘复核在首条消息回执后
      this.aliases.set(lane.id, lane.sessionPath);
    }
    return { id: lane.id, sessionPath: lane.sessionPath, durable: lane.durable };
  }

  async messages(sessionId: string, cursor?: string): Promise<EngineMessagesPage> {
    return this.runTraced("messages", sessionId, async (span, state) => {
      const tRpc = performance.now();
      const page = await state.adapter.messages(cursor);
      span.rpcMs = performance.now() - tRpc;
      span.entries = page.entries.length;
      return page;
    });
  }

  async prompt(
    sessionId: string,
    input: PromptInput,
  ): Promise<{ disposition: string; durableSessionId?: string; appliedModel?: string; queued?: boolean }> {
    // 启动期排队门（engine-ux-visibility 任务 5，97s 冷启事故修复）：引擎
    // starting/backoff/开门车道在途期收到 prompt → 立即接住（200 排队语义，
    // disposition="queued"+queued 标志），ready 事件触发原样投递一次。冷态
    //（未就绪且无在途启动：stopped/unavailable/stopping——事故取证 23:31:18.551
    // prompt 到达、75ms 后引擎才 stopped→starting，即 prompt 自身 ensure 拉起引擎，
    // 冷态同步等 spawn+probe+bind-open 正是 84s 503 错误卡的入口）同样接住排队并
    // kick open；对可 open 的良构 prompt，冷态同步 503 路径不可达。引擎就绪的
    // prompt 走原直投路径（行为零变化）。
    const row = await this.resolveSession(sessionId);
    const startupJourney = this.startupQueuePending(row.path);
    const coldStart = !startupJourney && this.coldStartPending(row.path);
    if (startupJourney || coldStart) {
      // 回合占用优先于排队（单驱动约束，与下方 deliverPrompt 内同族 409）：启动窗口
      // 撞在途回合（如 crash 重启中回合未结算）不排队不双驾驶。
      if (this.runningTurns.has(row.path)) {
        throw new ApiError(
          409,
          "already_processing",
          `该会话已有进行中的回合（单驱动约束）：${row.path}，请先 abort 或等待回合结束`,
        );
      }
      if (this.queuedStartupPrompts.has(row.path)) {
        throw new ApiError(
          409,
          "already_processing",
          `该会话已有启动期排队中的消息（单驱动约束）：${row.path}，请等待投递或先 abort 撤回`,
        );
      }
      // C2 prompt 优先：持有中的导航与即将起回合的 prompt 矛盾，丢弃导航（回 409 superseded）
      this.supersedeHeldNavigate(row.path);
      this.enqueueStartupPrompt(row.path, sessionId, input);
      if (coldStart) this.kickColdOpen(row.path, row.id);
      return { disposition: "queued", queued: true };
    }
    return this.deliverPrompt(sessionId, input);
  }

  // ---- 启动期 prompt 排队（engine-ux-visibility 任务 5）----
  // 2026-11-06 23:31 生产实录（97 秒冷启事故）：引擎 starting 期发消息 → prompt 在
  // ensure 链里等满 84s 收 503 engine_not_ready 错误卡（消息未进引擎）→ ready 后
  // 用户手动重发。修法：启动旅程中的 prompt 先接住，ready 后自动补投。

  /** 排队条件：引擎处于启动旅程中（starting/backoff），或开门车道在途而引擎未就绪
   *  （stopped-with-open-in-progress：ensure 已触发的 stopped 瞬态）。 */
  private startupQueuePending(sessionPath: string): boolean {
    const alive = this.manager.getStatus(sessionPath)?.state;
    if (alive === "starting" || alive === "backoff") return true;
    return this.openLanes.has(sessionPath) && alive !== "ready";
  }

  /** 冷态判定（FIXUP：97s 事故真实入口）：非就绪且非启动旅程且无在途车道
   *  （stopped/unavailable/stopping/无状态行）——prompt 自身触发 open 的入口形态。
   *  冷态 prompt 同样接住排队，由 kickColdOpen 复用既有 openLane/ensureRunning 链
   *  拉起引擎；ready 后与其他排队同路径补投。 */
  private coldStartPending(sessionPath: string): boolean {
    const alive = this.manager.getStatus(sessionPath)?.state;
    return alive !== "ready" && !this.startupQueuePending(sessionPath);
  }

  /** 冷态触发 open（FIXUP）：复用既有 openLane/ensureRunning 链（不发明新 spawn
   *  路径），fire-and-forget——HTTP 已回排队回执，车道结局异步收敛：成功则随
   *  ready 事件补投；终态失败（如 unavailable 的 ensure 拒绝/open_failed）时排队
   *  条目若仍在（未被 ready 投递/撤回/超时取走）→ 立即合成 queued_prompt_failed
   *  （宁让用户立刻重试，不白挂 120s；不确定送达依旧绝不投递，byte-once 不变）。 */
  private kickColdOpen(sessionPath: string, durableHint: string): void {
    void (async () => {
      // 用户主动发消息 = 显式重试（2026-11-27）：unavailable 不自动重启是为防死循环，不拦
      // 用户动作——否则一次卡死后每次发送都立即失败，只能重启服务才能恢复
      if (this.manager.getStatus(sessionPath)?.state === "unavailable") {
        // 恢复流程先 unavailable→stopped 再 starting，而车道要等恢复完才登记：这一瞬的 stopped
        // 不是终态（2026-11-28 线上实录：重发 3ms 后被误判“引擎已被停止”），标记恢复中让监听器放过
        this.recovering.add(sessionPath);
        try {
          await this.manager.recover(sessionPath);
        } finally {
          this.recovering.delete(sessionPath);
        }
      }
      await this.openLaneResolved(sessionPath, { durableHint });
    })()
      .then(() => undefined)
      .catch((err: unknown) => {
        // 车道等就绪到期（engine_not_ready）不是终态（2026-11-30 线上两次事故：第一次
        // 启动失败后引擎 7–30s 内二次就绪，车道却在 ensureRunning 返回后再等 15s 就把
        // 消息判失败）：引擎仍在启动/重试中就不动这条消息——就绪照常补投，转不可用/
        // 停止由排队监听器失败，总超时兜底
        if (err instanceof ApiError && err.code === "engine_not_ready" && this.queuedStartupPrompts.has(sessionPath)) {
          const state = this.manager.getStatus(sessionPath)?.state;
          if (state === "starting" || state === "backoff") {
            log.info("gw", "queued_prompt.keep_waiting", {
              session: this.queuedStartupPrompts.get(sessionPath)!.sessionId.slice(0, 8),
              proj: projHash8(this.projectPath),
              state,
              rid: currentRid(),
            });
            return;
          }
        }
        const entry = this.dequeueStartupPrompt(sessionPath);
        if (!entry) return;
        const reason = err instanceof Error ? err.message : String(err);
        log.warn("gw", "queued_prompt.open_kick_failed", {
          session: entry.sessionId.slice(0, 8),
          proj: projHash8(this.projectPath),
          reason,
          rid: currentRid(),
        });
        // 给用户看的原因（2026-11-27）：ensureRunning 的不可用拒绝文案是面向开发者的
        // （“需调用 recover() 显式重试”），换成引擎最后一次启动失败的原因
        const lastError = this.manager.getStatus(sessionPath)?.lastError;
        const userReason = /引擎不可用/.test(reason)
          ? `引擎启动失败，已停止自动重试：${lastError ?? "原因未知"}`
          : /未就绪/.test(reason) && lastError
            ? `引擎未能在限定时间内就绪：${lastError}`
            : reason;
        this.opts.publishSyntheticEvent?.(this.projectPath, {
          type: "queued_prompt_failed",
          synthetic: true,
          sessionId: entry.sessionId,
          code: err instanceof ApiError || err instanceof EngineAdapterError ? err.code : "internal",
          reason: userReason,
          text: entry.input.text,
        });
      });
  }

  /** 排队登记：挂 ready 监听 → 竞态复查（挂监听前一瞬恰已迁 ready 的 state_changed
   *  已发过收不到，登记后复查一次状态补收）→ 挂超时定时器（有界等待）。 */
  private enqueueStartupPrompt(sessionPath: string, sessionId: string, input: PromptInput): void {
    const entry: QueuedStartupPrompt = { sessionPath, sessionId, input, queuedAt: Date.now(), timer: null };
    this.queuedStartupPrompts.set(sessionPath, entry);
    this.attachManagerListener();
    if (this.manager.getStatus(sessionPath)?.state === "ready") {
      // 竞态补收：挂监听器前状态恰已迁移 ready。不等待事件，立即投递（异步，
      // HTTP 已可先回排队回执——消息已接受语义不变）
      this.dequeueAndFlushStartupPrompt(sessionPath);
      return;
    }
    entry.timer = setTimeout(() => this.expireQueuedStartupPrompt(sessionPath), QUEUED_STARTUP_PROMPT_TIMEOUT_MS);
    entry.timer.unref?.();
  }

  /** 按需挂 manager 监听（幂等；队列清空后 detachManagerListenerIfIdle 退订） */
  private attachManagerListener(): void {
    if (this.offManagerEvent) return;
    const listener = (event: EngineManagerEvent): void => {
      if (event.type !== "state_changed") return;
      if (event.to === "ready") {
        this.dequeueAndFlushStartupPrompt(event.sessionPath);
        this.flushHeldNavigate(event.sessionPath);
        return;
      }
      // 启动旅程以不可用/停止收场（2026-11-27）：排队消息等不到就绪，立即转失败通知，
      // 不再干等超时——此前连续失败转 unavailable 后占位要挂到超时才消。停止时若有开门
      // 车道在途（冷态 prompt 自带的 kick）则车道会重新拉起引擎，不算终态。
      if (event.to === "unavailable") {
        this.failQueuedStartupPrompt(
          event.sessionPath,
          "engine_unavailable",
          `引擎启动失败，已停止自动重试：${this.manager.getStatus(event.sessionPath)?.lastError ?? "原因未知"}`,
        );
        // C2：持有的导航同样等不到就绪，立即合成失败回执（不等 120s）
        this.failHeldNavigate(
          event.sessionPath,
          new ApiError(
            503,
            "engine_not_ready",
            `引擎启动失败，已停止自动重试：${this.manager.getStatus(event.sessionPath)?.lastError ?? "原因未知"}`,
          ),
          "engine_unavailable",
        );
      } else if (event.to === "stopped" && !this.openLanes.has(event.sessionPath) && !this.recovering.has(event.sessionPath)) {
        this.failQueuedStartupPrompt(event.sessionPath, "engine_stopped", "引擎已被停止，消息未发出");
        this.failHeldNavigate(
          event.sessionPath,
          new ApiError(503, "engine_not_ready", "引擎已被停止，导航未执行"),
          "engine_stopped",
        );
      }
    };
    this.offManagerEvent = this.manager.onEvent(listener);
  }

  private detachManagerListenerIfIdle(): void {
    if (this.queuedStartupPrompts.size > 0 || this.heldNavigates.size > 0) return;
    this.offManagerEvent?.();
    this.offManagerEvent = null;
  }

  /** 原子取走排队条目（get+delete 同步段完成：ready 事件重放、竞态复查、撤回与超时
   *  多路互斥，至多一方取到——byte-once 保证点）。 */
  private dequeueStartupPrompt(sessionPath: string): QueuedStartupPrompt | undefined {
    const entry = this.queuedStartupPrompts.get(sessionPath);
    if (!entry) return undefined;
    this.queuedStartupPrompts.delete(sessionPath);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.detachManagerListenerIfIdle();
    return entry;
  }

  /** 取走并异步投递：复用 deliverPrompt 同一提交路径，input 原引用传递（字节级
   *  原样）。投递失败不重试（不确定是否送达即不再送——双重投递风险优先于可用性），
   *  合成 queued_prompt_failed 事件可观测，用户可重发。 */
  private dequeueAndFlushStartupPrompt(sessionPath: string): void {
    const entry = this.dequeueStartupPrompt(sessionPath);
    if (!entry) return;
    void this.deliverPrompt(entry.sessionId, entry.input).then(
      (receipt) => {
        log.info("gw", "queued_prompt.delivered", {
          session: entry.sessionId.slice(0, 8),
          proj: projHash8(this.projectPath),
          disposition: receipt.disposition,
          ...(receipt.appliedModel !== undefined ? { model: receipt.appliedModel } : {}),
          waitedMs: Date.now() - entry.queuedAt,
          rid: currentRid(),
        });
        // 补投成功即合成 queue_update（ordered:[]）清前端乐观占位（2026-11-07 #22）：
        // 补投走直投开回合、全程不进引擎队列，引擎永不发 queue_update（ordered 全量
        // 真相只在真入队/出队时宣布），而占位清除只认这帧——用户在线不重连时待发卡
        // 永挂。合成帧语义正确且幂等：该会话引擎队列此刻确实为空；sessionId 用
        // durable id（SSE 信封无 sessionPath，前端回退 wire sessionId 路由恰好落对
        // 会话），前端既有分流零改动直接清占位+顺带触发会话列表刷新（delivered 检测）。
        this.opts.publishSyntheticEvent?.(this.projectPath, {
          type: "queue_update",
          synthetic: true,
          sessionId: entry.sessionId,
          ordered: [],
        });
      },
      (err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err);
        log.warn("gw", "queued_prompt.flush_failed", {
          session: entry.sessionId.slice(0, 8),
          proj: projHash8(this.projectPath),
          reason,
          rid: currentRid(),
        });
        this.opts.publishSyntheticEvent?.(this.projectPath, {
          type: "queued_prompt_failed",
          synthetic: true,
          sessionId: entry.sessionId,
          code: err instanceof ApiError || err instanceof EngineAdapterError ? err.code : "internal",
          reason,
          text: entry.input.text,
        });
      },
    );
  }

  /** 终态失败路径（2026-11-27）：引擎转不可用/停止时清条目 + 合成 queued_prompt_failed
   *  （带原文 text 与原因 reason，前端据此撤掉待发占位、原文退回输入框并提示可重试），
   *  消息绝不投递（byte-once 不变）。 */
  private failQueuedStartupPrompt(sessionPath: string, code: string, reason: string): void {
    const entry = this.dequeueStartupPrompt(sessionPath);
    if (!entry) return;
    const waitedMs = Date.now() - entry.queuedAt;
    log.warn("gw", "queued_prompt.failed", {
      session: entry.sessionId.slice(0, 8),
      proj: projHash8(this.projectPath),
      code,
      reason,
      ms: waitedMs,
      rid: currentRid(),
    });
    this.opts.publishSyntheticEvent?.(this.projectPath, {
      type: "queued_prompt_failed",
      synthetic: true,
      sessionId: entry.sessionId,
      code,
      reason,
      text: entry.input.text,
      waitedMs,
    });
  }

  /** 超时路径：清条目 + 合成 queued_prompt_timeout 事件（前端常驻错误卡源，
   *  code=queued_timeout 可重试），消息绝不投递（引擎永久失败的 stale 形态由此
   *  兜底；迟到的 ready 事件命中空表自然空转）。 */
  private expireQueuedStartupPrompt(sessionPath: string): void {
    const entry = this.dequeueStartupPrompt(sessionPath);
    if (!entry) return;
    const waitedMs = Date.now() - entry.queuedAt;
    log.warn("gw", "queued_prompt.timeout", {
      session: entry.sessionId.slice(0, 8),
      proj: projHash8(this.projectPath),
      ms: waitedMs,
      rid: currentRid(),
    });
    this.opts.publishSyntheticEvent?.(this.projectPath, {
      type: "queued_prompt_timeout",
      synthetic: true,
      sessionId: entry.sessionId,
      code: "queued_timeout",
      reason: `等待引擎启动超时（${Math.round(waitedMs / 1000)} 秒），消息未发出`,
      text: entry.input.text,
      waitedMs,
    });
  }

  /** 实投路径（原 prompt 主体原样收存；排队 flush 复用同一提交路径保证字节级原样
   *  一次投递）。 */
  private async deliverPrompt(
    sessionId: string,
    input: PromptInput,
  ): Promise<{ disposition: string; durableSessionId?: string; appliedModel?: string }> {
    return this.runTraced("prompt", sessionId, async (span, state) => {
      // 单驱动约束（P2-11）：目标会话已有 webui 驱动回合时明确 409，不排队不双驾驶。
      // T3：回合按 sessionPath 键判定——别名 id 与 durable id 同文件同路天然同判。
      // docs08-r4 任务 11（spike 实证）：携带 streamingBehavior 时放行——prompt 入引擎
      // 队列（回执 "queued"），回合行保持占用（排队回合同一 run，run 尾才 settle 一次）。
      // 跨窗口 409 落点见下方 catch 的 already processing 映射，语义不变。
      const existingTurn = this.runningTurns.get(state.sessionPath);
      if (existingTurn && !input.streamingBehavior) {
        // T7：文案携 sessionPath 占用详情，前端撞车常驻错误卡原样呈现
        throw new ApiError(
          409,
          "already_processing",
          `该会话已有进行中的回合（单驱动约束）：${state.sessionPath}，请先 abort 或等待回合结束`,
        );
      }
      const tRpc = performance.now();
      // docs08-r6 任务 8 ②：切换成功的模型行归一 "provider/model" 随回执带回（回执可观测）；
      // 排队请求（streamingBehavior）不走此分支——排队剥模型铁律在 api.ts 注入点，服务端此处不变
      let appliedModel: string | undefined;
      if (input.model) {
        const row = await this.switchModel(state, input.model);
        appliedModel = `${row.provider}/${row.id}`;
      }
      try {
        const receipt = await state.adapter.prompt({
          text: input.text,
          images: input.images,
          thinkingLevel: input.thinkingLevel,
          streamingBehavior: input.streamingBehavior,
        });
        span.rpcMs = performance.now() - tRpc;
        // 任务 7（C4-B）探活窗档位翻档点：消息回执成功 = 用户活动铁证——引擎转
        // 正常档（idleTimeoutMs 梯子），不再受 5 分钟探活窗约束。任何成功回执都算
        // （含 disposition=queued 排队与 handled 斜杠命令）；失败路径不翻档
        this.manager.markUserActivity(state.sessionPath);
        // disposition="handled"（如 /命令）表示没有开启回合，不等 agent_settled
        if (receipt.disposition !== "handled") {
          const turn: TurnRow = {
            sessionPath: state.sessionPath,
            sessionId,
            settleTimer: null,
            graceTimer: null,
          };
          this.runningTurns.set(state.sessionPath, turn);
          state.activeId = sessionId;
          this.startSettleWatch(turn);
          // 回合建账留痕（观测面补点 2026-11-18）：GET /api/sessions runState 三态的
          // 回合侧证据——waiting 毒化排查时与前端 [fe.run] state 帧序列对齐
          log.info("gw", "turn.begin", {
            session: sessionId.slice(0, 8),
            proj: projHash8(this.projectPath),
            disposition: receipt.disposition,
            rid: currentRid(),
          });
        }
        // 首条消息落盘回执补全（缺陷修复：新会话首条用户消息不显示）：未落盘别名会话
        // 此刻已被引擎写盘，durable id 就绪。立即回填 handle→durable 映射——本轮后续
        // wire 事件（assistant 流式等）即时携带 durableSessionId，不再依赖 miss 时的
        // 防抖刷新；并把真实 id 随回执带回，前端即时换 key。
        const aliasPath = this.aliases.get(sessionId);
        if (aliasPath === state.sessionPath) {
          try {
            const rows = await state.adapter.activeSessions();
            this.rememberHandleRows(state, rows);
            const row = rows.find((r) => r.sessionPath === aliasPath && r.durableSessionId);
            if (row?.durableSessionId) {
              // 落盘复核（任务 6）：引擎此时认领了 durable id 但文件仍不存在，
              // 说明回合结果不会持久化——立即回传结构化错误，绝不静默放行
              // （否则下游 messages/resolve 全部 404「会话不存在」，t1 事发现场形态）。
              // 引擎懒落盘（2026-12-19 起）：首条用户消息写盘可能略晚于 prompt 回执，
              // 先有界等待再判
              if (!(await this.waitPersisted(aliasPath))) {
                this.unpersistedClaims.set(row.durableSessionId, aliasPath);
                throw new ApiError(
                  409,
                  "session_not_persisted",
                  `引擎已认领会话 ${row.durableSessionId} 但会话文件未落盘（${aliasPath}），回合结果无法持久化`,
                );
              }
              this.unpersistedClaims.delete(row.durableSessionId);
              // 别名保留（resolveSession 仍需兜底在途的旧 id 请求）；活跃/回合位切到
              // 真实 id——单驱动 409 守卫按 sessionPath 比较，前端换 key 后以真实 id
              // 再来也拦得住
              state.activeId = row.durableSessionId;
              const turn = this.runningTurns.get(state.sessionPath);
              if (turn && turn.sessionId === sessionId) turn.sessionId = row.durableSessionId;
              return { disposition: receipt.disposition, durableSessionId: row.durableSessionId, appliedModel };
            }
          } catch (err) {
            // 落盘复核的结构化错误必须上抛（消静默）；仅活跃行查询失败才退回原回执
            if (err instanceof ApiError) throw err
          }
        }
        return appliedModel !== undefined ? { ...receipt, appliedModel } : receipt;
      } catch (err) {
        // 外部驱动或事件丢失兜底：引擎进程内守卫的报错映射为同一 409 语义。
        // T7（IS-4）：外部 CLI 与 webui 同开一会话的撞认领面——文案携被占会话的
        // sessionPath 与处置指引，前端合成常驻错误卡原样呈现，不再是无路径的泛化文案
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("already processing")) {
          throw new ApiError(
            409,
            "already_processing",
            `会话文件被外部回合占用：${state.sessionPath}（等外部回合落定，或去 CLI 侧中断）`,
          );
        }
        // prompt 等待超时族（session-polish 任务 1，2026-11-07 01:27 事故）：网关
        // RpcClient 请求期限 30s 到期（引擎可能迟到补跑）→ 独立码 prompt_timeout。
        // HTTP 仍 500（与今日 generic internal 兕底同状态，仅 code+server message 变化），
        // 409 already_processing 与其余错误语义不变；前端命中注册表出「勿立即重发」文案。
        if (isPromptWaitTimeoutError(err)) {
          throw new ApiError(
            500,
            "prompt_timeout",
            `prompt 等待响应超时（引擎可能仍在处理并迟到投递）：${state.sessionPath}，请稍候查看输出，勿立即重发`,
          );
        }
        throw err;
      }
    });
  }

  /** 排队对账快照（断线重连/初次渲染各拉一次；增量走 queue_update wire 事件透传） */
  async queueList(sessionId: string): Promise<EngineQueueSnapshot> {
    // 任务 14（F4 二轮 IS-2 残留：打开会话 reconcilePendingState 的 queue 对账冷
    // spawn）：无活跃绑定返回中性空快照，不经 runTraced/ensure 链。判定同 usage
    // （任务 13）/commandsList 先例：绑定态在表 + 存活档（ready/starting）+
    // getActiveSession 非空；探活窗回收后自然命中中性档。中性体 {steering:[],
    // followUp:[], ordered:[]} 与 adapter.queueList 空队列回执（normalizeQueueSnapshot
    // 从宽甄别后的形态）同构，前端零改动。有活跃绑定时照旧 RPC（语义不变）。
    const row = await this.resolveSession(sessionId);
    const state = this.engines.get(row.path);
    const alive = this.manager.getStatus(row.path)?.state;
    // 启动期排队消息不在引擎队列里（就绪前存服务端内存），快照单独带出（2026-11-30：
    // 刷新/重连对账此前拿不到它，待发卡必丢而消息照发）
    const queued = this.queuedStartupPrompts.get(row.path);
    const extra = queued === undefined
      ? { steering: [] as string[], followUp: [] as string[] }
      : queued.input.streamingBehavior === "steer"
        ? { steering: [queued.input.text], followUp: [] }
        : { steering: [], followUp: [queued.input.text] };
    if (!state || (alive !== "ready" && alive !== "starting") || !state.adapter.getActiveSession()) {
      return { ...extra, ordered: [] };
    }
    return this.runTraced("queueList", sessionId, async (span, state) => {
      const tRpc = performance.now();
      const snapshot = await state.adapter.queueList();
      span.rpcMs = performance.now() - tRpc;
      span.entries = snapshot.ordered.length;
      return { ...snapshot, steering: [...snapshot.steering, ...extra.steering], followUp: [...snapshot.followUp, ...extra.followUp] };
    });
  }

  /** 整队清空（返回清空后的快照；单条撤销由前端清空后保留项重新入队实现）。
   *  启动期排队消息不在引擎队列里：有则直接撤掉（不拉引擎、不走 ensure 链）。 */
  async queueClear(sessionId: string): Promise<EngineQueueSnapshot> {
    const row = await this.resolveSession(sessionId);
    const entry = this.dequeueStartupPrompt(row.path);
    if (entry) {
      log.info("gw", "queued_prompt.cleared", {
        session: entry.sessionId.slice(0, 8),
        proj: projHash8(this.projectPath),
        ms: Date.now() - entry.queuedAt,
      });
      return { steering: [], followUp: [], ordered: [] };
    }
    const state = await this.ensureForSession(sessionId);
    return state.adapter.queueClear();
  }

  /** 未决提问对账快照（q1 提问卡片；同 queue 口径——前端会话打开时拉一次，
   *  增量走 SSE 的 question 帧透传；get_state 快照无 sessionId，此处注入本会话 id） */
  async questionsList(sessionId: string): Promise<EngineQuestionFrame[]> {
    // 任务 14（F4 二轮 IS-2 残留）：同 queueList 免拉起门——无活跃绑定返回中性空列表
    // （与 adapter.pendingQuestions 无未决提问回执同构，且快照帧本就需注入 sessionId，
    // 空列表无从注入，前端零改动）；有活跃绑定时照旧 RPC（语义不变）。
    const row = await this.resolveSession(sessionId);
    const state = this.engines.get(row.path);
    const alive = this.manager.getStatus(row.path)?.state;
    if (!state || (alive !== "ready" && alive !== "starting") || !state.adapter.getActiveSession()) {
      return [];
    }
    return this.runTraced("questionsList", sessionId, async (span, state) => {
      const tRpc = performance.now();
      const frames = await state.adapter.pendingQuestions();
      span.rpcMs = performance.now() - tRpc;
      span.entries = frames.length;
      // 快照帧不带会话归属（引擎侧 per-session 存储，出队即知归属）——注入当前
      // 请求的会话 id（REST 层的 :id 即 durable/别名，前端 store 键口径一致）
      return frames.map((f) => ({ ...f, sessionId }));
    });
  }

  /** adapter 无模型切换面（接口未含 setModel）；直接走协议命令，仅作用于当前活跃会话
   * （T3 后即目标会话专属引擎的唯一会话）。docs08-r6 任务 8 ①：显式取绑定态 client
   * （ensure 失败早在上游 503 上抛，此处 client 恒在），绝不静默跳过；成功回模型行
   * （SDK setModel 契约 {provider,id}，connection-handler set_model success 行）供回执取 appliedModel */
  private async switchModel(state: SessionEngine, model: string): Promise<{ provider: string; id: string }> {
    const slash = model.indexOf("/");
    if (slash <= 0) {
      throw new ApiError(400, "invalid_model", `model 需为 "provider/model" 形态：${model}`);
    }
    const provider = model.slice(0, slash);
    const modelId = model.slice(slash + 1);
    try {
      return await state.client.setModel(provider, modelId);
    } catch (err) {
      // prompt 兜底（2026-11-06 04:09-04:10 实录：绑定丢失态 prompt 撞 switchModel 直 500
      // 三连零兜底——runTraced 兜底只包 body 抛错，setModel 在 adapter rpcOp 之外裸抛旁路）：
      // 三码可重开错误 → 同路径 openSession 重开（并发共享 adapter opening 在途合并）
      // → rememberHandleFor 同步新 routingId → 恰好重试一次。
      if (!isSessionReopenableError(err)) throw err;
      log.warn("gw", "switchModel.reopen", {
        session: state.sessionPath.slice(0, 8),
        reason: err instanceof Error ? err.message : String(err),
        rid: currentRid(),
      });
      try {
        await state.adapter.openSession({ sessionPath: state.sessionPath, permissionPreset: this.resolvePermissionPreset() });
      } catch (reopenErr) {
        // 重开失败（如 session_path_in_use / open_failed）结构化 503 上抛，不裸 500
        throw new ApiError(
          503,
          "session_reopen_failed",
          `会话重开失败（${reopenErr instanceof Error ? reopenErr.message : String(reopenErr)}），请稍后重试或重启引擎`,
        );
      }
      this.rememberHandleFor(state, state.adapter.getActiveSession()!.routingId, state.activeId ?? undefined);
      return state.client.setModel(provider, modelId);
    }
  }

  async abort(sessionId: string): Promise<void> {
    // 启动期排队撤回（engine-ux-visibility 任务 5）：排队消息尚未投递，abort 即撤回
    //（不碰引擎——不走 ensure 链，排队本就发生在引擎未就绪期）；无排队走原路径。
    // 按 sessionPath 判（同会话 durable/别名任一身份发 abort 都能撤自己的排队消息）。
    const queuedRow = await this.resolveSession(sessionId);
    if (this.dequeueStartupPrompt(queuedRow.path)) {
      log.info("gw", "queued_prompt.cancelled", {
        session: sessionId.slice(0, 8),
        proj: projHash8(this.projectPath),
        rid: currentRid(),
      });
      return;
    }
    const state = await this.ensureForSession(sessionId);
    // r11 todo 11（task-10 spike §2.2 定向）：权限等待态的中止在引擎面是静默 no-op
    // ——abort 200/11ms 后零帧、回合悬起 >5min、仅引擎重建可解除（实测取证：
    // .omo/evidence/r11/task-10-abort-spike.md §2.2）。修法：中止前把本回合挂起
    // 的权限请求经既有应答通道逐个取消（{cancelled:true}，与前端权限卡「忽略」
    // 同 wire 形态且对四型请求通用）：挂起工具以取消结果返回 → 回合自然收束 →
    // agent_end 可达（与提问等待 abort 的 question_resolved 收尾同机制，spike
    // §2.3 实证 +176ms）。仅当目标会话确为 webui 驱动回合（回合行占用）才执行，
    // 防跨会话误拒；快照按目标会话引擎读取（T3：权限记账随引擎粒度归位）。
    // 内联 adapter.permissionRespond + reportPermissionAnswered（与公开
    // permissionRespond 同通道）而非复用公开方法，保持「先解权限门、后中止回合」
    // 的帧序不被并发应答插队。
    if (this.runningTurns.has(state.sessionPath)) {
      const pending = this.manager.getStatus(state.sessionPath)?.pendingPermissions ?? [];
      for (const requestId of pending) {
        await state.adapter.permissionRespond(requestId, { cancelled: true });
        this.manager.reportPermissionAnswered(state.sessionPath, requestId);
      }
    }
    await state.adapter.abort();
  }

  async permissionRespond(sessionId: string, requestId: string, reply: EnginePermissionReply): Promise<void> {
    const state = await this.ensureForSession(sessionId);
    await state.adapter.permissionRespond(requestId, reply);
    // 应答 wire 上无事件回声，必须显式上报解除忙判定（todo 8 空闲回收口径；
    // T3 后按目标会话引擎键上报）
    this.manager.reportPermissionAnswered(state.sessionPath, requestId);
  }

  async usage(sessionId: string): Promise<EngineUsageStats> {
    // 任务 13（F4 IS-2 纯看免拉起）：会话无活跃引擎绑定时返回中性快照（零值 + 速度环
    // 最近值），不经 runTraced/ensureForSession——该链冷态即 openLane→manager.
    // ensureRunning spawn 引擎（status-bar/use-context-usage 会话打开必发
    // GET /api/usage，是「纯看拉引擎」主入口）。判定同 commandsList 先例：绑定态在
    // 表 + 存活档（ready/starting）+ getActiveSession 非空；探活窗回收（任务 7）删
    // 绑定态后自然命中中性档。有活跃绑定时照旧 RPC（语义不变）。
    const row = await this.resolveSession(sessionId);
    const state = this.engines.get(row.path);
    const alive = this.manager.getStatus(row.path)?.state;
    if (!state || (alive !== "ready" && alive !== "starting") || !state.adapter.getActiveSession()) {
      const neutral: EngineUsageStats = {
        sessionId,
        sessionFile: row.path,
        userMessages: 0,
        assistantMessages: 0,
        toolCalls: 0,
        toolResults: 0,
        totalMessages: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        cost: 0,
        contextUsage: { tokens: 0, contextWindow: 0, percent: 0 },
      };
      // 最近值：进程停/绑定丢失但绑定态仍在（02:53 形态）时带内存速度环最近样本；
      // 直查映射表面不触发 handle 刷新 RPC（中性档零引擎面）；零样本前端按
      //「暂无数据」降级（toUsageStats 容错缺字段）。
      const durable = state
        ? state.knownDurable.has(sessionId)
          ? sessionId
          : state.handleToDurable.get(sessionId)
        : undefined;
      return state && durable ? { ...neutral, turnSpeed: this.turnSpeedSnapshot(state, durable) } : neutral;
    }
    return this.runTraced("usage", sessionId, async (span, state) => {
      const tRpc = performance.now();
      const stats = await state.adapter.usage();
      span.rpcMs = performance.now() - tRpc;
      // A5：附加内存速度环快照（durable 键，样本归属本会话引擎的环）。别名 id（未落盘
      // 窗口）无映射则不下发 turnSpeed，前端按"暂无数据"降级；此时环内也尚无样本
      // （样本归属真实 durable id）。
      const durable = this.durableSessionIdFor(sessionId, state.sessionPath);
      return durable ? { ...stats, turnSpeed: this.turnSpeedSnapshot(state, durable) } : stats;
    });
  }

  /** 手动压缩（docs08-r5 任务 8）：流式守卫 → 协议面 compact → 压缩后 usage 快照。
   *  引擎侧失败形态映射（spike 实证）："Already compacted"/"Nothing to compact"
   *  → 409 业务码（前端明示，不静默）；其余原样上抛（route 包装统一 500）。 */
  async compact(sessionId: string): Promise<{ result: EngineCompactResult; usage: EngineUsageStats }> {
    const state = await this.ensureForSession(sessionId);
    // 单驱动纪律：回合中拒绝——引擎 manual compact 会先 abort 活动回合
    // （agent-session.compact "Aborts the current agent operation first"），
    // webui 语义下隐式中断用户回合不可接受，明确 409 与 prompt 同码（回合行判定，
    // T3 后仅目标会话在途才拒，兄弟会话回合不阻断压缩）。
    if (this.runningTurns.has(state.sessionPath)) {
      throw new ApiError(409, "already_processing", "该会话回合进行中，压缩前请先等待回合结束或中断");
    }
    let result: EngineCompactResult;
    try {
      result = await state.adapter.compactSession();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("Already compacted")) {
        throw new ApiError(409, "already_compacted", "上下文已压缩过，无新的可压缩内容");
      }
      if (message.includes("Nothing to compact")) {
        throw new ApiError(409, "nothing_to_compact", "会话上下文还很小，暂无需压缩");
      }
      throw err;
    }
    // 压缩后权威水位：同引擎顺序取快照，前端 toast 与水位环直接对比 tokensBefore
    const stats = await state.adapter.usage();
    return { result, usage: stats };
  }

  async modelsList(): Promise<EngineModelInfo[]> {
    // 引擎未就绪时不为模型列表触发冷启动 spawn，直接走模型目录降级
    //（models-store.json 目录缓存 + models.json 自定义，同 id 自定义覆盖——
    // 自定义模型不依赖引擎拉起即可见，修复"下拉只显示套餐目录"缺陷）。
    // 三路径统一携带 upstreamId（任务 18）：两条降级路径经 readModelsFallback
    // 自定义覆盖自然携带；活跃会话路径由 mergeUpstreamIds 按 provider/id 补齐。
    // T3：项目级「活跃会话」= 任一绑定会话已 open 的就绪引擎（每会话一引擎）。
    const ready = this.readyEngines().find((st) => st.adapter.getActiveSession());
    const agentDir = this.opts.agentDir ?? defaultAgentDir();
    let rows: EngineModelInfo[];
    if (!ready) {
      // 无活跃会话时协议面报 missing_session_id（多会话模式命令需会话路由）。
      // 降级：直读引擎同一份模型目录 models-store.json（W0 实证格式
      // {provider:{models:[{id,reasoning,cost,contextWindow,thinkingLevelMap,...}]}}）
      // 并入 models.json 自定义（同 id 覆盖）。
      // 与协议面的差异：协议面按当前 provider 过滤，此处为全 provider 超集。
      rows = readModelsFallback(agentDir);
    } else {
      rows = mergeUpstreamIds(await ready.adapter.modelsList(), agentDir);
    }
    // 2026-11-30：空列表留痕 warn（此前 200+空列表零日志，前端下拉空时无从区分
    // "引擎返回空"与"降级直读目录缺失"）：via=engine 走活跃会话协议面，fallback
    // 直读 models-store.json + models.json；store=1 目录文件存在；customs=自定义条数。
    if (rows.length === 0) {
      log.warn("models", "empty", {
        proj: projHash8(this.projectPath),
        via: ready ? "engine" : "fallback",
        store: existsSync(join(agentDir, "models-store.json")) ? 1 : 0,
        customs: readCustomModels(agentDir).length,
      });
    }
    return rows;
  }

  async commandsList(): Promise<EngineCommandInfo[] | null> {
    // T3（D11 退役定版）：项目级「当前会话」单槽不存在后，2026-11-04 的「未起即
    // ensure 拉起 + 垫最新会话路由」失去载体，命令面回归 EngineGateway 契约原文：
    // 遍历项目内全部存活会话引擎，取任一绑定会话已 open 的引擎命令（命令集按项目
    // scope，任一会话同值，取首个命中）；不 ensure 不 spawn，无存活引擎/全部无活跃
    // 会话/引擎异常一律降级 null（端点 available=false），不 5xx。
    // 2026-11-06 实录（对话进行中输 / 只剩 compact）：筛选原仅认 manager 'ready'
    // 档，对话进行中（引擎忙/运行档）被误排除。放宽为存活档（ready/starting）即
    // 可入选，真正门槛是活跃绑定（getActiveSession 非空）——绑定缺失一律降级 null。
    for (const state of this.engines.values()) {
      const st = this.manager.getStatus(state.sessionPath)?.state;
      if (st !== "ready" && st !== "starting") continue;
      if (!state.adapter.getActiveSession()) continue;
      try {
        // 注意 await：oxc 降级编译下 try 内裸 return promise 会绕开 catch（实测）
        return await state.adapter.commands();
      } catch {
        // 单引擎命令面异常继续尝试其余会话引擎；全失败降级 null
      }
    }
    return null;
  }

  async deleteSession(sessionId: string): Promise<{ sessionPath: string; fileExisted: boolean }> {
    const row = await this.resolveSession(sessionId);
    const bound = this.engines.get(row.path);
    if (bound) {
      // 目标会话的绑定引擎（T3：引擎即会话）：先撤在途回合（若有）再关会话；会话
      // 删除后其引擎失去存在意义——停用进程并弃置绑定态（旧项目单引擎不能停，
      // 会话化后引擎随会话生命周期走）。
      const turn = this.runningTurns.get(row.path);
      if (turn) {
        await bound.adapter.abort().catch(() => undefined);
        this.settleTurn(turn, "session_delete");
      }
      await bound.adapter.closeSession().catch(() => undefined);
      await this.manager.stop(row.path).catch(() => undefined);
      bound.detachEvents();
      this.engines.delete(row.path);
    }
    // 引擎无会话删除协议面（rpc-client 全方法核对）——直接删磁盘会话文件。
    // 打开既有会话会追加扩展 bookkeeping 条目是正常语义，删除同理属文件级操作。
    let fileExisted = false;
    try {
      unlinkSync(row.path);
      fileExisted = true;
    } catch {
      // 文件尚未落盘（空会话）或已被删：仅清元数据
    }
    // 同清理 open_session 预建的 <sessionFile 去 .jsonl>-artifacts 目录
    //（todo 15 实证残留空目录）；存在才删，删失败不阻塞主删除。
    const artifactsDir = row.path.replace(/\.jsonl$/, "") + "-artifacts";
    try {
      if (existsSync(artifactsDir) && statSync(artifactsDir).isDirectory()) {
        rmSync(artifactsDir, { recursive: true, force: true });
      }
    } catch {
      // 残留不阻塞删除主流程
    }
    this.aliases.delete(sessionId);
    this.unpersistedClaims.delete(sessionId);
    this.countedMessages.clear();
    return { sessionPath: row.path, fileExisted };
  }

  async exportSessionHtml(sessionId: string): Promise<{ html: string; row: EngineSessionSummary }> {
    const row = await this.resolveSession(sessionId);
    if (!existsSync(row.path)) {
      throw new ApiError(409, "session_not_persisted", "会话尚未落盘（空会话），无法导出");
    }
    // --export 是 CLI 子命令（spawnSync），不依赖引擎进程活跃（exportHtml 不走 rpc）；
    // T3 后一律用裸 SenpiAdapter 携带正确的 agentDir/projectDir，不挂任何绑定态。
    const adapter = new SenpiAdapter({
      projectDir: this.projectPath,
      agentDir: this.opts.agentDir ?? defaultAgentDir(),
    });
    const tmp = join(tmpdir(), `ul-omo-webui-export-${randomUUID()}.html`);
    try {
      await adapter.exportHtml(row.path, tmp);
      return { html: readFileSync(tmp, "utf8"), row };
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  async forkSession(
    sessionId: string,
    entryId: string,
    position: "before" | "at" = "before",
  ): Promise<{ id: string; sessionPath: string; durable: boolean; text: string }> {
    const bound = await this.ensureForSession(sessionId);
    // fork 会让引擎 teardown 当前活跃会话并切换到 fork 新会话——源会话存在 webui
    // 驱动回合时拒绝（单驱动纪律，P2-11）。D11 放宽：仅源会话在途即拒；兄弟会话的
    // 回合不再阻断 fork（旧项目级拒绝是单引擎切换链的产物）。
    if (this.runningTurns.has(bound.sessionPath)) {
      throw new ApiError(409, "already_processing", "该会话回合进行中，fork 前请等待回合结束或 abort");
    }
    let forked: { text: string; cancelled: boolean };
    try {
      forked = await bound.client.fork(entryId, { position });
    } catch (err) {
      // 引擎侧条目校验：position="before" 仅接受 user 消息条目（agent-session-runtime fork）
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("Invalid entry ID")) {
        throw new ApiError(400, "invalid_entry", `entryId 不能作为 fork 点（${position} 语义不接受该条目）`);
      }
      if (message.includes("has not been saved yet")) {
        throw new ApiError(409, "session_not_persisted", "会话尚未落盘，无法 fork");
      }
      throw err;
    }
    if (forked.cancelled) {
      throw new ApiError(409, "fork_cancelled", "fork 被扩展取消");
    }
    // fork 后引擎活跃会话已切换为新会话（createBranchedSession 即物化落盘并写
    // parentSession 血缘）；durable id 解析同 createSession：活跃行 sessionPath
    // 匹配 durableSessionId 为准，退化用 getState().sessionId + 内存别名。
    const forkedState = await (
      bound.client as unknown as { getState: () => Promise<{ sessionId?: unknown; sessionFile?: unknown }> }
    ).getState();
    const forkPath = typeof forkedState.sessionFile === "string" ? forkedState.sessionFile : "";
    if (!forkPath) {
      throw new ApiError(500, "fork_failed", "fork 后未取得新会话文件路径");
    }
    let id = typeof forkedState.sessionId === "string" ? forkedState.sessionId : "";
    let durable = false;
    try {
      const rows = await bound.adapter.activeSessions();
      this.rememberHandleRows(bound, rows);
      const row = rows.find((r) => r.sessionPath === forkPath && r.durableSessionId);
      if (row?.durableSessionId) {
        id = row.durableSessionId;
        durable = true;
      }
    } catch {
      // 活跃行查询失败不影响 fork，退化为别名
    }
    if (!durable) {
      if (!id) throw new ApiError(500, "fork_failed", "fork 后未取得新会话 id");
      this.aliases.set(id, forkPath);
    }
    // 引擎绑定还原（T3 关键差异）：引擎注册表键是源会话路径，绑定必须回到源会话，
    // 否则源会话的后续驾驶操作会路由进 fork 会话文件（破坏「引擎即会话」不变量）。
    // fork 新会话不在此绑定——用户驱动它时 ensureForSession 按其路径懒起专属引擎，
    // 与 CLI「新会话新进程」同构。adapter.active 只有 openSession 会更新，显式重开
    // 对齐（历史走查教训：active 与引擎活跃错位时按 id 的操作会落到错误会话文件）。
    // 车道收编（任务 6）：还原开走单车道（forceOpen），routingId→源会话 durable 映射
    // 回填/activeId 点亮/管理器点亮由 fanOutAfterOpen 固定清单统一承担
    await this.openLane(bound.sessionPath, { forceOpen: true, durableHint: sessionId });
    return { id, sessionPath: forkPath, durable, text: typeof forked.text === "string" ? forked.text : "" };
  }

  /** 会话树读取（session-branching todo 3）：引擎 get_tree RPC（适配层 getTree）。
   *  文件缺席回退树源/在途叶对账两用；ensureForSession 懒起与 forkSession 同链。
   *  运行中大会话总闸（2026-12-20）：先用不拉起引擎的 resolveSession 取文件路径，有在途回合且文件
   *  超过上限直接拒 413，不进车道不出网；stat 失败（新会话未落盘）放行。调用方按"退回文件末条"兑底。 */
  async treeGet(sessionId: string): Promise<{ tree: EngineTreeNode[]; leafId: string | null }> {
    const row = await this.resolveSession(sessionId);
    if (this.runningTurns.has(row.path)) {
      try {
        const size = statSync(row.path).size;
        if (size > this.treeWhileRunningMaxBytes) {
          log.info("gw", "tree.blocked", { session: sessionId.slice(0, 8), size });
          throw new ApiError(
            413,
            "tree_too_large_while_running",
            `会话运行中且文件 ${size} 字节超过整树读取上限，本次不读引擎树`,
          );
        }
      } catch (err) {
        if (err instanceof ApiError) throw err;
        // stat 失败（文件未落盘等）：放行
      }
    }
    const bound = await this.ensureForSession(sessionId);
    return bound.adapter.getTree();
  }

  /** 运行中允许整树读取的文件上限（路由层不可达核对同口径设闸） */
  get treeWhileRunningMaxBytes(): number {
    return this.opts.treeWhileRunningMaxBytes ?? TREE_WHILE_RUNNING_MAX_BYTES;
  }

  /** 轻量取引擎当前叶（适配层 leafSince）：叶子对账用它，不拉整树；适配层无此面回 null */
  async engineLeaf(sessionId: string, sinceId?: string): Promise<string | null> {
    const bound = await this.ensureForSession(sessionId);
    if (!bound.adapter.leafSince) return null;
    return bound.adapter.leafSince(sinceId);
  }

  /** 树导航（navigate_tree）：单驱动纪律守卫（forkSession 409 already_processing
   *  同款先例）；引擎侧业务拒绝（寻址/stale_leaf/流式互斥）由适配层映射后原样上抛。
   *  C2（2026-12-17）：引擎启动旅程中（starting/backoff/开门车道在途）到达的导航先持有
   *  （HTTP 挂起，上限 HELD_NAVIGATE_TIMEOUT_MS），ready 后执行一次再回执；冷态（stopped
   *  无车道）不进持有，仍走 ensureForSession 同步拉起。 */
  async treeNavigate(sessionId: string, input: EngineNavigateTreeInput): Promise<EngineNavigateTreeResult> {
    const row = await this.resolveSession(sessionId);
    if (this.startupQueuePending(row.path)) {
      if (this.runningTurns.has(row.path)) {
        throw new ApiError(409, "already_processing", "该会话回合进行中，导航前请等待回合结束或 abort");
      }
      if (this.queuedStartupPrompts.has(row.path)) {
        throw new ApiError(
          409,
          "already_processing",
          `该会话已有启动期排队中的消息（单驱动约束）：${row.path}，导航与之矛盾，请等待投递或先 abort 撤回`,
        );
      }
      if (this.heldNavigates.has(row.path)) {
        throw new ApiError(409, "already_processing", `该会话已有等待引擎就绪的导航：${row.path}，请等待其完成`);
      }
      return this.holdNavigate(row.path, sessionId, input);
    }
    return this.executeNavigate(sessionId, input);
  }

  /** 导航执行体（直驱与持有后执行共用）：取绑定态 → 回合占用守卫 → 适配层 navigateTree */
  private async executeNavigate(sessionId: string, input: EngineNavigateTreeInput): Promise<EngineNavigateTreeResult> {
    const bound = await this.ensureForSession(sessionId);
    if (this.runningTurns.has(bound.sessionPath)) {
      throw new ApiError(409, "already_processing", "该会话回合进行中，导航前请等待回合结束或 abort");
    }
    return bound.adapter.navigateTree(input);
  }

  /** 持有登记（C2）：挂 ready 监听 → 竞态复查（挂监听前一瞬恰已迁 ready）→ 挂超时
   *  定时器（120s 上界）。HTTP 请求随返回的 promise 挂起。 */
  private holdNavigate(sessionPath: string, sessionId: string, input: EngineNavigateTreeInput): Promise<EngineNavigateTreeResult> {
    return new Promise<EngineNavigateTreeResult>((resolve, reject) => {
      const entry: HeldNavigate = { sessionPath, sessionId, input, queuedAt: Date.now(), timer: null, resolve, reject };
      this.heldNavigates.set(sessionPath, entry);
      this.attachManagerListener();
      log.info("gw", "navigate.held", {
        session: sessionId.slice(0, 8),
        proj: projHash8(this.projectPath),
        entryId: input.entryId ?? input.targetId ?? "",
        intent: input.intent,
        rid: currentRid(),
      });
      if (this.manager.getStatus(sessionPath)?.state === "ready") {
        this.flushHeldNavigate(sessionPath);
        return;
      }
      entry.timer = setTimeout(() => {
        this.takeHeldNavigate(sessionPath);
        log.warn("gw", "navigate.hold_timeout", {
          session: sessionId.slice(0, 8),
          proj: projHash8(this.projectPath),
          waitedMs: Date.now() - entry.queuedAt,
          rid: currentRid(),
        });
        entry.reject(new ApiError(503, "engine_not_ready", "等待引擎就绪超时（120 秒），导航未执行"));
      }, HELD_NAVIGATE_TIMEOUT_MS);
      entry.timer.unref?.();
    });
  }

  /** 原子取走持有条目（ready 执行、superseded、终态失败与超时多路互斥，至多一方取到） */
  private takeHeldNavigate(sessionPath: string): HeldNavigate | undefined {
    const entry = this.heldNavigates.get(sessionPath);
    if (!entry) return undefined;
    this.heldNavigates.delete(sessionPath);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.detachManagerListenerIfIdle();
    return entry;
  }

  /** ready 后执行一次（复用 executeNavigate；回执带 heldMs 供路由留痕） */
  private flushHeldNavigate(sessionPath: string): void {
    const entry = this.takeHeldNavigate(sessionPath);
    if (!entry) return;
    const heldMs = Date.now() - entry.queuedAt;
    void this.executeNavigate(entry.sessionId, entry.input).then(
      (result) => {
        log.info("gw", "navigate.hold_delivered", {
          session: entry.sessionId.slice(0, 8),
          proj: projHash8(this.projectPath),
          heldMs,
          leaf: String(result.leafId ?? "").slice(0, 8),
          rid: currentRid(),
        });
        entry.resolve({ ...result, heldMs });
      },
      (err: unknown) => {
        log.warn("gw", "navigate.hold_failed", {
          session: entry.sessionId.slice(0, 8),
          proj: projHash8(this.projectPath),
          heldMs,
          reason: err instanceof Error ? err.message : String(err),
          rid: currentRid(),
        });
        entry.reject(err);
      },
    );
  }

  /** 终态失败（unavailable/stopped 无车道）：立即合成 503 回执，不等超时 */
  private failHeldNavigate(sessionPath: string, err: ApiError, reason: string): void {
    const entry = this.takeHeldNavigate(sessionPath);
    if (!entry) return;
    log.warn("gw", "navigate.hold_failed", {
      session: entry.sessionId.slice(0, 8),
      proj: projHash8(this.projectPath),
      waitedMs: Date.now() - entry.queuedAt,
      reason,
      rid: currentRid(),
    });
    entry.reject(err);
  }

  /** prompt 优先（C2）：排队 prompt 到达时丢弃持有的导航，向其等待者回 409 superseded */
  private supersedeHeldNavigate(sessionPath: string): void {
    const entry = this.takeHeldNavigate(sessionPath);
    if (!entry) return;
    log.info("gw", "navigate.hold_superseded", {
      session: entry.sessionId.slice(0, 8),
      proj: projHash8(this.projectPath),
      waitedMs: Date.now() - entry.queuedAt,
      rid: currentRid(),
    });
    entry.reject(new ApiError(409, "superseded", "该会话有新消息排队，导航已让位，请回合结束后重试"));
  }

  /** assistant 回复编辑（edit_assistant_message，todo 9）：单驱动纪律守卫同 treeNavigate；
   *  改写副本成新叶不自动续跑（续跑由 treeContinueFromLeaf 触发）。 */
  async treeEditAssistant(sessionId: string, input: EngineAssistantEditInput): Promise<EngineAssistantEditResult> {
    const bound = await this.ensureForSession(sessionId);
    if (this.runningTurns.has(bound.sessionPath)) {
      throw new ApiError(409, "already_processing", "该会话回合进行中，编辑前请等待回合结束或 abort");
    }
    return bound.adapter.editAssistantMessage(input);
  }

  /** 从当前叶无新 prompt 续跑（continue_from_leaf，todo 9）：编辑后的 assistant 副本
   *  就位后触发真实回合；引擎自身对流式态拒绝 streaming（适配层映射 409），
   *  运行时层守卫与其双层兑底。 */
  async treeContinueFromLeaf(sessionId: string, input?: { expectedLeafId?: string }): Promise<void> {
    const bound = await this.ensureForSession(sessionId);
    if (this.runningTurns.has(bound.sessionPath)) {
      throw new ApiError(409, "already_processing", "该会话回合进行中，续跑前请等待回合结束或 abort");
    }
    await bound.adapter.continueFromLeaf(input);
  }

  /** 会话回合在途探询（不触发 spawn）：activeSessionPaths 并集判据（回合进行中口径）。 */
  async sessionRunning(sessionPath: string): Promise<boolean> {
    const paths = await this.activeSessionPaths();
    return paths !== null && paths.includes(sessionPath);
  }

  /** 等目标会话回合结束：只读回合表（不碰其生命周期），清位即 true；期限内仍在途 false。 */
  async waitTurnEnd(sessionId: string, timeoutMs: number): Promise<boolean> {
    const row = await this.resolveSession(sessionId);
    const deadline = Date.now() + timeoutMs;
    while (this.runningTurns.has(row.path)) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, TURN_END_POLL_MS));
    }
    return true;
  }
}

/** 引擎网关：路由层唯一入口。按项目懒加载运行时，会话 id 全局反查。 */
export class EngineRuntimeRegistry implements EngineGateway {
  private readonly runtimes = new Map<string, ProjectRuntime>();
  /** sessionId → 运行时索引（createSession 填充 + 已知项目扫描回填） */
  private readonly index = new Map<string, ProjectRuntime>();

  constructor(
    private readonly manager: EngineProcessManager,
    private readonly opts: EngineRuntimeOptions,
  ) {
    // 引擎崩溃/不可用：按 sessionPath 路由到该会话的 crashSettle（multi-session-
    // parallel T3 必修：旧按 projectPath 全结会误杀同项目兄弟会话的在途回合）。
    // 回合进行中先合成收尾事件（前端解锁），再弃置该引擎绑定态（ensure 按 client
    // 更换重建）。
    manager.onEvent((event) => {
      if (event.type === "process_crashed" || event.type === "engine_unavailable") {
        const { projectPath, sessionPath } = event as { projectPath?: string; sessionPath?: string };
        const rt = projectPath ? this.runtimes.get(projectPath) : undefined;
        if (!rt) return;
        if (sessionPath) {
          rt.crashSettleSession(sessionPath);
        } else {
          // 兜底：事件缺 sessionPath（类型上三事件恒带，理论不可达）——无法定位会话时
          // 退回旧项目级全结口径：漏结算会让前端流式态挂死（不可自愈），过结算只多一次
          // 可恢复的合成收尾，取过杀方向安全。
          rt.crashSettleAll();
        }
      }
    });
  }

  listProjectPaths(): string[] {
    return this.opts.listProjects();
  }

  private runtimeFor(project: string): ProjectRuntime {
    let rt = this.runtimes.get(project);
    if (!rt) {
      rt = new ProjectRuntime(this.manager, project, this.opts);
      this.runtimes.set(project, rt);
    }
    return rt;
  }

  /** 全局反查会话所属项目（索引 → 已知项目逐个扫 store；扫描不触发 spawn）。
 *  采集增强批：路由观测（index 命中/逐项目扫描/全局 miss 三态） */
  private async resolveRuntime(sessionId: string): Promise<ProjectRuntime> {
    const s8 = sessionId.slice(0, 8);
    const hit = this.index.get(sessionId);
    if (hit) {
      if (log.isDebugEnabled()) log.debug("gw", "route", { session: s8, via: "index" });
      return hit;
    }
    let scanned = 0;
    for (const project of this.opts.listProjects()) {
      scanned++;
      const rt = this.runtimeFor(project);
      try {
        await rt.resolveSession(sessionId);
      } catch {
        continue;
      }
      this.index.set(sessionId, rt);
      log.debug("gw", "route", { session: s8, via: "scan", scanned });
      return rt;
    }
    // 全局 miss（404 第一现场）：扫描项目数与候选项目指纹全量留痕
    log.warn("gw", "route.miss", {
      session: s8,
      scanned,
      projects: this.opts
        .listProjects()
        .map((p) => projHash8(p))
        .join(","),
      rid: currentRid(),
    });
    throw new ApiError(404, "session_not_found", `会话不存在于任何已知项目：${sessionId}`);
  }

  async sessionsList(project: string): Promise<EngineSessionSummary[]> {
    return this.runtimeFor(project).listStore();
  }

  async createSession(
    project: string,
    opts: { provider?: string; modelId?: string; thinkingLevel?: EngineThinkingLevel },
  ): Promise<{ id: string; sessionPath: string; durable: boolean }> {
    const rt = this.runtimeFor(project);
    const created = await rt.createSession(opts);
    this.index.set(created.id, rt);
    return created;
  }

  async messages(sessionId: string, cursor?: string): Promise<EngineMessagesPage> {
    const rt = await this.resolveRuntime(sessionId);
    return rt.messages(sessionId, cursor);
  }

  /** 任务 16：会话 jsonl 路径反查（SDK 直读，不 spawn 引擎） */
  async sessionPath(sessionId: string): Promise<string> {
    const rt = await this.resolveRuntime(sessionId);
    const row = await rt.resolveSession(sessionId);
    return row.path;
  }

  async prompt(
    sessionId: string,
    input: {
      text: string
      images?: EnginePromptInput["images"]
      model?: string
      thinkingLevel?: EngineThinkingLevel
      streamingBehavior?: EnginePromptInput["streamingBehavior"]
    },
  ): Promise<{ disposition: string; durableSessionId?: string; appliedModel?: string; queued?: boolean }> {
    const rt = await this.resolveRuntime(sessionId);
    return rt.prompt(sessionId, input);
  }

  async queueList(sessionId: string): Promise<EngineQueueSnapshot> {
    const rt = await this.resolveRuntime(sessionId);
    return rt.queueList(sessionId);
  }

  async queueClear(sessionId: string): Promise<EngineQueueSnapshot> {
    const rt = await this.resolveRuntime(sessionId);
    return rt.queueClear(sessionId);
  }

  async abort(sessionId: string): Promise<void> {
    const rt = await this.resolveRuntime(sessionId);
    return rt.abort(sessionId);
  }

  async waitTurnEnd(sessionId: string, timeoutMs: number): Promise<boolean> {
    const rt = await this.resolveRuntime(sessionId);
    return rt.waitTurnEnd(sessionId, timeoutMs);
  }

  async permissionRespond(sessionId: string, requestId: string, reply: EnginePermissionReply): Promise<void> {
    const rt = await this.resolveRuntime(sessionId);
    return rt.permissionRespond(sessionId, requestId, reply);
  }

  async questionsList(sessionId: string): Promise<EngineQuestionFrame[]> {
    const rt = await this.resolveRuntime(sessionId);
    return rt.questionsList(sessionId);
  }

  async usage(sessionId: string): Promise<EngineUsageStats> {
    const rt = await this.resolveRuntime(sessionId);
    return rt.usage(sessionId);
  }

  async compact(sessionId: string): Promise<{ result: EngineCompactResult; usage: EngineUsageStats }> {
    const rt = await this.resolveRuntime(sessionId);
    return rt.compact(sessionId);
  }

  async modelsList(project: string): Promise<EngineModelInfo[]> {
    return this.runtimeFor(project).modelsList();
  }

  favoriteModels(): string[] {
    return readFavoriteModels(this.opts.agentDir ?? defaultAgentDir());
  }

  favoriteModelsWithLevel(): FavoriteModelEntry[] {
    return readFavoriteModelsWithLevel(this.opts.agentDir ?? defaultAgentDir());
  }

  defaultModel(): { provider: string; model: string; thinkingLevel: string | null } | null {
    return readDefaultModel(this.opts.agentDir ?? defaultAgentDir());
  }

  async commandsList(project: string): Promise<EngineCommandInfo[] | null> {
    return this.runtimeFor(project).commandsList();
  }

  async deleteSession(sessionId: string): Promise<{ sessionPath: string; fileExisted: boolean }> {
    const rt = await this.resolveRuntime(sessionId);
    const result = await rt.deleteSession(sessionId);
    this.index.delete(sessionId);
    return result;
  }

  async exportSessionHtml(sessionId: string): Promise<{ html: string; row: EngineSessionSummary }> {
    const rt = await this.resolveRuntime(sessionId);
    return rt.exportSessionHtml(sessionId);
  }

  async forkSession(
    sessionId: string,
    entryId: string,
    position?: "before" | "at",
  ): Promise<{ id: string; sessionPath: string; durable: boolean; text: string }> {
    const rt = await this.resolveRuntime(sessionId);
    const forked = await rt.forkSession(sessionId, entryId, position);
    this.index.set(forked.id, rt);
    return forked;
  }

  async peekActiveSessionPaths(project: string): Promise<string[] | null> {
    // T3：项目运行时不存在或无就绪引擎均返回 null（不触发 spawn；就绪并集判据
    // 收敛在 probeRunStates 内按 readyEngines 判定）
    const rt = this.runtimes.get(project);
    if (!rt) return null;
    return rt.activeSessionPaths();
  }

  async peekRunStates(project: string): Promise<Map<string, ServerSessionRunState> | null> {
    const rt = this.runtimes.get(project);
    if (!rt) return null;
    return rt.peekRunStates();
  }

  async treeGet(sessionId: string): Promise<{ tree: EngineTreeNode[]; leafId: string | null }> {
    const rt = await this.resolveRuntime(sessionId);
    return rt.treeGet(sessionId);
  }

  async engineLeaf(sessionId: string, sinceId?: string): Promise<string | null> {
    const rt = await this.resolveRuntime(sessionId);
    return rt.engineLeaf(sessionId, sinceId);
  }

  get treeWhileRunningMaxBytes(): number {
    return TREE_WHILE_RUNNING_MAX_BYTES;
  }

  async treeNavigate(sessionId: string, input: EngineNavigateTreeInput): Promise<EngineNavigateTreeResult> {
    const rt = await this.resolveRuntime(sessionId);
    return rt.treeNavigate(sessionId, input);
  }

  async treeEditAssistant(sessionId: string, input: EngineAssistantEditInput): Promise<EngineAssistantEditResult> {
    const rt = await this.resolveRuntime(sessionId);
    return rt.treeEditAssistant(sessionId, input);
  }

  async treeContinueFromLeaf(sessionId: string, input?: { expectedLeafId?: string }): Promise<void> {
    const rt = await this.resolveRuntime(sessionId);
    return rt.treeContinueFromLeaf(sessionId, input);
  }

  async peekSessionRunning(sessionId: string): Promise<boolean> {
    // 不触发 spawn：sessionPath 反查（SDK 直读）+ 各项目运行时在途并集匹配；
    // 会话不可解析（未落盘新会话/别名）按不在途处理
    try {
      const path = await this.sessionPath(sessionId);
      for (const rt of this.runtimes.values()) {
        if (await rt.sessionRunning(path)) return true;
      }
    } catch {
      // 解析失败不炸树读取（activeLeafId 退回文件口径）
    }
    return false;
  }

  /** wire sessionId（routing handle）→ durable id（SSE 信封注入用）。
   * sessionPath（桥附源引擎绑定）透传进双键查表：提供时仅解析该绑定，缺席走
   * 兼容/诊断查表（多引擎下无绑定不猜，宁缺毋串）。不触发引擎 spawn；项目运行时
   * 不存在或映射不明返回 undefined（透传不猜）。 */
  durableSessionIdFor(projectPath: string, handle: string, sessionPath?: string): string | undefined {
    return this.runtimes.get(projectPath)?.durableSessionIdFor(handle, sessionPath);
  }

  /** sessionId → 会话 store 行（title-gen 取数：path 供 jsonl 直读、name 供触发
   * 条件判定）。不触发引擎 spawn（resolveSession 走活跃态/store 直查/别名三级）；
   * 查不到返回 null。 */
  async resolveSessionRow(sessionId: string): Promise<EngineSessionSummary | null> {
    for (const project of this.opts.listProjects()) {
      const rt = this.runtimeFor(project);
      try {
        return await rt.resolveSession(sessionId);
      } catch {
        continue;
      }
    }
    return null;
  }

  async restartProject(project: string): Promise<void> {
    // 重建 = 停旧进程 + 会话态失效。W1 #4：用 crashSettle 而非裸 invalidate——停进程
    // 时回合若在流式中，先合成 agent_settled（reason:"engine_crash"）解锁前端流式态，
    // 再清态；裸 invalidate 不发合成收尾，前端流式标记挂死（与崩溃路径同一缺陷形态）。
    // 重放侧陈旧权限请求由 state_changed(to=stopped) 墓碑 + 本合成收尾双保险滤除。
    // T3（multi-session-parallel）：引擎按会话键后项目级重启 = 停该项目全部会话引擎
    // + 逐会话合成收尾；不再立即重拉——下次访问按需 ensure 即用新 spawn 参数
    //（懒起语义，EngineGateway 契约原文「下次访问懒加载重建」）。
    await this.manager.stopProject(project);
    this.runtimeFor(project).crashSettleAll();
  }

  async stopAll(): Promise<void> {
    await this.manager.stopAll();
    // 引擎全停即会话态全失效：清全部回合行（停收尾监视定时器）+ 弃置全部绑定态
    for (const rt of this.runtimes.values()) rt.invalidateAll();
  }
}
