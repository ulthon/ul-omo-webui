/**
 * per-session 引擎子进程管理器（计划 todo 8 起步；multi-session-parallel T1 键迁移）。
 *
 * 进程模型（multi-session-parallel D1/D14，CLI 同构）：每个活跃会话一个 `--multi-session`
 * stdio 子进程，注册表键 = sessionPath，spawn 健康检查通过后由管理器完成「会话绑定
 * open」（open 失败走既有退避→unavailable 路径，引擎换代重拉时随 doStart 重新 open）。
 * 官方 RpcClient 单连接同一时刻只驾驶一个活跃会话（01 结论 4 的限制），并发驾驶需
 * `--listen` socket 多连接形态；本管理器把 client 作为"主连接 + 健康检查 + 事件源"
 * 暴露，接口不锁死单连接语义。键迁移后单连接约束与「每引擎只绑死一个会话」一一对应。
 * spawn cwd 与权限预设等附加参数仍按 ProjectEngine.projectPath 取值（buildSpawnOptions
 * 取值面不变）；projectPath 由调用方在 ensureRunning(sessionPath, projectPath) 显式传入，
 * 存入 ProjectEngine 与 PidRegistry 记录对，重启恢复/孤儿清扫读记录对，不做 sessionPath
 * 反推解码。
 *
 * 状态机：
 *   stopped --ensureRunning--> starting --健康检查过--> ready
 *     starting 期的 open（会话绑定）撞引擎未应答超时 → 看进展：引擎进程 CPU 时间在涨
 *     就同进程原地重发，不杀进程不换代；不涨即卡死，判失败重拉（2026-11-27）
 *   ready --crash/transport 断--> backoff --退避到点--> starting（1s/2s/4s...上限 60s）
 *   连续失败达上限（默认 5）/ 连续卡死达上限（默认 2）--> unavailable（停止自动重启，需显式 recover，不死循环）
 *   ready/starting --stop()--> stopping --> stopped
 *   ready --空闲超时--> stopping --> stopped（空闲回收，下次访问 ensureRunning 重启）
 *
 * 空闲定义（docs/verification/02 实证约束）：无运行中会话 **且** 无挂起未应答的
 * 权限请求——未应答权限请求会无限阻塞该会话 agent，回收即孤儿化，必须视为忙。
 *
 * 预热设计（docs/verification/01 注意事项 4：open_session 有 3.5-4.9s worker
 * runtime 延迟）：管理器只做进程级预热——上层在用户打开项目页时即可调
 * ensureRunning()，把 spawn + 握手的 2-5s 藏在用户浏览期；会话级预热（预 open
 * 一个空闲会话消化 open_session 延迟）由 adapter 注入 warmup 钩子完成——
 * open_session 需要 provider/model 等驾驶参数，属 adapter（todo 7）的会话语义，
 * 管理器不越权 open。钩子在 ready 后 fire-and-forget，失败只记日志不回滚 ready。
 *
 * spawn 规范（docs/verification/01/03 实证）：cli 本体 realpath 解析（bun isolated
 * 布局经 .bun/omo-ai@<ver>/node_modules/ 取官配对，不走提升解析）、
 * `--extension <omo-ai>/plugin --multi-session`、env 显式 OMO_CODING_AGENT_DIR/
 * SENPI_CODING_AGENT_DIR（指向 config.agentDir()——2026-10-15 起缺省 ~/.omo/agent，
 * 与命令行版 omo 同库；显式注入纪律保留：不带它跑引擎会按引擎自家缺省整目录迁移）、
 * HOME 与其余环境变量经 RpcClient 的 {...process.env} 自然继承透传，cwd=项目目录。
 */

import { RpcClient } from "@code-yeongyu/senpi"
import { createRequire } from "node:module"
import { existsSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { isCompiledBinary, releaseRoot, selfDir } from "../runtime-paths"
import { log } from "../obs/logger"
import { PidRegistry } from "./pid-registry"
import { RPC_CLIENT_CAPABILITIES_ENV } from "./rpc-capabilities"
import {
  linuxProcProbe,
  reapOrphanEngines,
  type OrphanReapResult,
  type ProcProbe,
} from "./orphan-reaper"

export type RpcClientOptions = NonNullable<ConstructorParameters<typeof RpcClient>[0]>
export type RpcClientEvent = Parameters<Parameters<RpcClient["onEvent"]>[0]>[0]

/** 管理器实际依赖的 client 最小面（真实 RpcClient 结构兼容；测试注入 fake）。 */
export interface EngineClientLike {
  start(): Promise<void>
  stop(): Promise<void>
  onEvent(listener: (event: RpcClientEvent) => void): () => void
  getStderr(): string
}

export type EngineClientFactory = (opts: RpcClientOptions) => EngineClientLike

export type EngineState =
  | "stopped"
  | "starting"
  | "ready"
  | "backoff"
  | "unavailable"
  | "stopping"

export interface EngineManagerOptions {
  /** 创建 RpcClient 的工厂（测试注入 fake）。 */
  clientFactory?: EngineClientFactory
  /** 引擎 agent 目录（spawn 规范：显式 OMO_CODING_AGENT_DIR；缺省见 config.agentDir()，2026-10-15 起 ~/.omo/agent）。 */
  agentDir?: string
  /** spawn 时的默认 provider/model（成对生效；多会话模式下 open_session 可逐会话覆盖）。 */
  defaultProvider?: string
  defaultModel?: string
  /** 空闲回收超时（默认 3 天，可配置）。 */
  idleTimeoutMs?: number
  /** 探活窗档（任务 7，C4-B）：未发过消息的引擎（纯看/仅 RPC 面拉起）按 wire 活动
   *  时钟判收——wire 静默 ≥ activityWindowMs 且非真忙即回收（双门，单门静默不算
   *  空闲）。<=0 = 关闭该档（回落正常档 idleTimeoutMs 梯子，灰度逃生口，同
   *  meta_kv engine.activityWindowMinutes="never" 口径）。缺省 5 分钟。 */
  activityWindowMs?: number
  /** 重启退避基数（默认 1s，第 n 次连续失败退避 base*2^(n-1)）。 */
  backoffBaseMs?: number
  /** 重启退避上限（默认 60s）。 */
  backoffMaxMs?: number
  /** 连续失败达此数标记 unavailable（默认 5）。 */
  maxConsecutiveFailures?: number
  /** 健康检查轮询间隔（默认 1s；冷启动可超 30s，verification/03）。 */
  readyProbeIntervalMs?: number
  /** 健康检查轮询上限（默认 40 次）。 */
  readyProbeMaxAttempts?: number
  /** 健康守卫 ping 超时（默认 3s，短有界：挂死引擎快速判死走重拉）。ping 未过时先看这扇窗内
   *  引擎进程 CPU 时间有没有涨（HEALTH_PROGRESS_TICKS）：在涨 = 忙而不卡，照常复用不杀。 */
  healthPingTimeoutMs?: number
  /** 优雅关停宽限（默认 3s）。 */
  stopGraceMs?: number
  /** 崩溃监督轮询间隔（默认 1s）。RpcClient 的 stdio 进程路径崩溃时**不回调**
   * onDisconnect（实测 2026.10.10：exit 只设 exitError，socket 路径才回调），
   * 崩溃检测必须由管理器按 pid 存活轮询自持。 */
  crashPollMs?: number
  /** PID 登记表路径（默认 server/data/engine-processes.json）。 */
  registryPath?: string
  /** 按项目的 spawn 附加参数（如 meta_kv 权限预设 → ["--permission-preset", 值]）。
   * spawn 参数级：变更后需重启项目引擎进程才生效。 */
  extraSpawnArgs?: (projectPath: string) => string[]
  /** 会话后台任务探测（multi-session-parallel T2 空闲回收第三判据）：返回 true 视为
   * 忙不回收——防 2026-11-04 3h53m 误杀事故（安静后台长任务被 idle_timeout 连根杀）
   * 在多引擎下回归。装配层（index.ts）注入 api/background-tasks 的 sessionBackgroundRunning
   * （jsonl 探测半边，mtime+size 指纹缓存摊销、读到的是当前落盘态非快照）；内存
   * backgroundTaskLedger 是 api 层状态，按计划不取。engine 层不 import api 层
   * （:307 就地复制纪律同源），故回调注入；缺省未注入 = 无第三判据（现状行为）。
   * 回调异常由 isIdle 有界捕获按 false 降级（不炸状态机）。 */
  sessionBackgroundRunning?: (sessionPath: string) => boolean
  /** 排队豁免（任务 7 第四判据）：返回 true 视为忙不回收——排队工作永不因空闲
   *  被杀。数据面为 wire queue_update 帧（引擎整队变动必发，清空也发；组合根
   *  index.ts 订阅 manager engine_event 维护会话粒度集合后注入，同
   *  sessionBackgroundRunning 先例——排队语义不进 manager）。缺省未注入 = 无
   *  第四判据。回调异常由 isIdle 有界捕获按 false 降级（不炸状态机）。 */
  sessionQueuedWork?: (sessionPath: string) => boolean
  /** 时钟（测试注入）。 */
  now?: () => number
  /** 进程探针（测试注入；默认 Linux /proc）。 */
  probe?: ProcProbe
  /** 就绪试写门禁开关（docs08-2026-10-23-24-batch 任务 7）：on=会话绑定 open 时校验
   * 落盘（绑定文件在 open 前不存在则 open 后须落盘）通过才标 ready；off=现行为（t5
   * 健康检查 + 绑定通过即 ready）。缺省按环境变量 SENPI_ENGINE_PROBE_GATE 解析（默认
   * 开，见 parseProbeGateEnv）。2026-11-27 起不再另开一次性探针会话。 */
  probeGate?: boolean
  /** 启动期 open 调用的有界等待上限（默认 90s）：只兜引擎 RPC 客户端自带 30s 应答
   *  超时失效的悬挂，正常冷启动轮不到它（等待长短见 startupPatienceMs）。 */
  probeWriteTimeoutMs?: number
  /** 绑定会话落盘校验的有界等待（默认 5s）：open 成功后等绑定文件落盘的上限。 */
  bindPersistWaitMs?: number
  /** 启动兜底上限（默认 STARTUP_PATIENCE_MS）：从进入 starting 起算。慢不算失败——引擎
   *  进程 CPU 时间在涨就一直等（同进程重发 open）；超过本上限仍未就绪、或一个应答窗内
   *  CPU 时间不涨（卡死）才判失败走崩溃重拉。读不到 CPU 时间时退回
   *  STARTUP_PATIENCE_UNMEASURED_MS。 */
  startupPatienceMs?: number
  /** 连续卡死的启动达此次数 → unavailable（默认 2）；其它失败仍按 maxConsecutiveFailures。 */
  maxStalledStarts?: number
  /** 超时后重发撞上自己上一次还没处理完的打开（session_path_in_use）时，同进程继续等的上限
   *  毫秒（默认 60000，从首个超时起算）；等满仍被拒按失败（连续两次转不可用）。 */
  inUseOpenWaitMs?: number
  /** 上述等待期看 CPU 进展的窗口毫秒（默认 10000）：一个窗口内引擎进程 CPU 时间不涨判卡死。 */
  inUseProgressWindowMs?: number
}

/** 启动分段耗时（2026-11-26 排查增强）：doStart 各段的墙钟耗时与原地重发次数，就绪/
 *  失败日志的数据源。冷启动慢在哪一段（握手/协议/绑定）由此直接可见。 */
export interface EngineStartupPhases {
  /** spawn + launcher 握手（client.start） */
  handshakeMs: number
  /** get_protocol_info 轮询到协议就绪 */
  protocolMs: number
  /** 会话绑定 open（含引擎未应答时的原地重发等待与落盘校验） */
  bindMs: number
  /** 本次启动内的原地重发次数 */
  retries: number
}

/** 启动阶段名：失败日志的 step 字段，也是分段计时的游标。 */
type StartupStep = "handshake" | "protocol" | "session_bind" | "ready"

export interface EngineStatusSnapshot {
  projectPath: string
  /** 引擎键：本引擎绑定的会话文件路径（multi-session-parallel T1） */
  sessionPath: string
  state: EngineState
  pid: number | undefined
  consecutiveRestarts: number
  /** 换件累计计数（engine-ux-visibility 任务 1）：每次实际进入换件调度
 * （scheduleRestart 计数处）+1，成功 ready 不清零——区别于 consecutiveRestarts
 * 的“连续失败”语义，服务监控面板“状态+换件次数”展示。 */
  restartCount: number
  lastError: string | undefined
  startedAt: number | undefined
  /** 最近一次 starting→ready 启动耗时（ms）；未完成过一次启动为 undefined */
  lastStartupMs: number | undefined
  /** 当前/最近一次进入 starting 的时刻（startupMs 差分用） */
  startingAt: number | undefined
  lastActivityAt: number
  runningSessions: string[]
  pendingPermissions: string[]
}

/** 空闲回收事实面（engine-ux-visibility 任务 2）：reclaimTier/isIdle 判定的只读
 *  输入子集，供 metrics 派生剩余存活倒计时/豁免态。派生逻辑在 metrics 侧镜像
 *  判定序，本体（双门/豁免）零改动——本接口只是暴露面，不是行为面。 */
export interface EngineReclaimFacts {
  /** 本进程生命周期内已收到用户消息回执（任务 7）：true = 正常档 */
  userPrompted: boolean
  /** 真实运行回合计数（agentRunning；探活窗档忙判据之一） */
  agentRunningCount: number
  /** 探活窗档窗长（meta_kv engine.activityWindowMinutes；<=0 = 关窗回落正常档） */
  activityWindowMs: number
  /** 正常档窗长（meta_kv engine.idleTimeoutMinutes；<=0 = never 总逃生口） */
  idleTimeoutMs: number
}

/** 引擎管理器事件。sessionPath = 引擎键（标识哪个引擎）；projectPath = 所属项目
 * （multi-session-parallel 后定态：消费方均已会话粒度化——SSE 墓碑按会话可解析性
 * 判杀（T4）、死亡接线/后台任务账本按死亡引擎的 sessionPath 收缩（F2 修复）、
 * 崩溃路由按事件 sessionPath 结算（T3）；projectPath 仅作记录与项目级查询面）。 */
export type EngineManagerEvent =
  | { type: "state_changed"; projectPath: string; sessionPath: string; from: EngineState; to: EngineState }
  /** 引擎 wire 事件透传（todo 10 事件桥汇聚用）。 */
  | { type: "engine_event"; projectPath: string; sessionPath: string; event: RpcClientEvent }
  | {
      type: "process_crashed"
      projectPath: string
      sessionPath: string
      pid: number | undefined
      consecutiveRestarts: number
      /** P1a：exit 事件可用时携带退出码/信号/存活时长（轮询检测路径缺省） */
      exit?: { code: number | null; signal: NodeJS.Signals | null; uptimeMs: number }
    }
  | {
      type: "engine_unavailable"
      projectPath: string
      sessionPath: string
      reason: string
      /** true = 因连续启动卡死（无进展判定失败）转不可用，而非连续失败计数触顶 */
      stalled?: boolean
    }
  | { type: "engine_reclaimed"; projectPath: string; sessionPath: string; reason: "idle_timeout" | "activity_window" }

/** 上层在进程 ready 后可注入的会话级预热钩子（如预 open 一个空闲会话）。
 *  T1 冲突注记（multi-session-parallel）：生产装配（index.ts）不注入本钩子；
 *  多引擎下启用时钩子内 open 必须限定 engine.sessionPath——projectPath 在
 *  每会话一引擎口径下不再唯一定位引擎，按项目 open 会误认领兄弟会话引擎。 */
export type WarmupHook = (projectPath: string, client: RpcClient) => void | Promise<void>

/** 四型对话框请求（verification/02）+ question（q1 提问卡片）；
 * notify/setStatus/setWidget/setTitle 为 fire-and-forget 型不计。
 * question 的落定有双通道：客户端应答走 reportPermissionAnswered（与其他型同），
 * 引擎侧超时/取消走 question_resolved 事件（trackWireEvent 清除）。 */
const DIALOG_UI_METHODS = new Set(["select", "confirm", "input", "editor", "question"])

/**
 * 引擎宿主会话级 idle 逐出默认档。实证：@code-yeongyu/senpi
 * dist/modes/rpc/host-idle-policy.js 的 DEFAULT_SESSION_IDLE_EVICTION_MS = 30min，
 * 可经 env SENPI_RPC_SESSION_IDLE_EVICTION_MS（同文件 RPC_SESSION_IDLE_EVICTION_MS_ENV）
 * 覆盖，引擎在 rpc 启动时 resolveHostIdlePolicy 读一次。该常量与 env 名常量均未从包根
 * 导出，此处本地对齐副本（改引擎版本时需同步核对）。
 */
const ENGINE_SESSION_IDLE_EVICTION_DEFAULT_MS = 30 * 60_000

/** 启动兜底上限：引擎 RPC 客户端等宿主应答有硬编码 30s 上限（senpi
 *  rpc-request-deadline.js REQUEST_DEADLINE_MS，无配置项），而冷启动引擎自身初始化要
 *  16-31s，初始化期宿主不应答——11-22 至 11-26 真实服务 19 次门禁失败全部是该超时，
 *  判死后杀进程重拉等于把已完成的初始化丢弃重来（2026-11-26 先改成 150s 固定预算）。
 *  2026-11-27 改为看进展：预算只兜「一直在干活却永远起不来」，取 10 分钟；真正的卡死
 *  由 STARTUP_STALL_TICKS 在一个应答窗内识别，不会等满。冷态排队消息的等待上限与
 *  之对齐（engine-runtime QUEUED_STARTUP_PROMPT_TIMEOUT_MS）。 */
export const STARTUP_PATIENCE_MS = 600_000;
/** 读不到引擎进程 CPU 时间时（无 /proc 的平台）无从判断进展，退回固定预算（原 150s）。 */
export const STARTUP_PATIENCE_UNMEASURED_MS = 150_000;
/** 无进展判定：一次 open 应答窗（30s）内引擎进程 CPU 时间增长不足此值即视为卡死
 *  （时钟滴答，用户态 100 滴答/秒 → 500ms）。冷启动加载 36 个组件约 3-4s CPU，正常
 *  轮转的宿主远高于此；卡在无人应答的确认上时趋近 0。 */
export const STARTUP_STALL_TICKS = 50;
/** 健康守卫看进展的阈值（时钟滴答，1 滴答 = 10ms）：ping 窗（healthPingTimeoutMs，默认 3s）内
 *  引擎进程 CPU 时间增长达到此值即「忙而不卡」，不杀。取下限 1——3 秒里正常干活的宿主远不止
 *  10ms，真卡死（等一个没人应答的确认）为 0；再高只会把偶尔应慢的忙引擎重新划回误杀。 */
const HEALTH_PROGRESS_TICKS = 1;
/** 进展未断时的重发间隔上限：立即重发即可，留 1s 余量防宿主事件队列堆积。 */
const STARTUP_RETRY_MS = 1_000;

const DEFAULTS = {
  // 2026-11-04 用户定版：对齐 openchamber 常驻理念（它不回收引擎进程）。旧值 30 分钟
  // 曾误杀安静后台长任务（诊断实锤：另一机器 ai-chuangzuo 后台任务跑 3h53m 后被
  // idle_timeout 回收连根杀）。2026-11-07 用户定版：加 3 天档并改默认 3 天，可经
  // meta_kv engine.idleTimeoutMinutes 配置，"never"（=0）永不回收；设置页改档
  // 即时生效（setIdleTimeoutMs）。
  idleTimeoutMs: 3 * 24 * 60 * 60 * 1000,
  // 任务 7（C4-B）探活窗：纯看引擎 5 分钟 wire 静默即收（双门之一；另一门是
  // isIdle 四判据）。发过消息（markUserActivity）即转正常档 idleTimeoutMs 梯子。
  // meta_kv engine.activityWindowMinutes 可调/可关（"never"=0 关闭回落正常档）。
  activityWindowMs: 5 * 60 * 1000,
  backoffBaseMs: 1000,
  backoffMaxMs: 60 * 1000,
  maxConsecutiveFailures: 5,
  maxStalledStarts: 2,
  readyProbeIntervalMs: 1000,
  readyProbeMaxAttempts: 40,
  healthPingTimeoutMs: 3000,
  stopGraceMs: 3000,
  crashPollMs: 1000,
  // 2026-11-05 深夜事故：重负载下引擎冷启 10-26s（F3 实测两次超窗）致 session_bind
  // probe 超时连续失败 5 次打穿 unavailable（23:28 journal 实证）。窗放宽到 45s 覆盖
  // 观测最坏值仍有界防挂；读探针周期不变。
  // 2026-11-24 再修：45s 正好卡在实测冷启临界线（正常冷启 open_session 就要 40-60s，
  // 11-22~11-24 三起同型事故：10-55:02 发消息拉起 → 10-55:41 探针超时判死 → backoff
  // 循环 2-4 分钟才 ready，期间还叠加 senpi rpc host stall）。放宽到 90s 覆盖实测
  // 最坏值仍有界；判死后 backoff 重试链不变。
  // 2026-11-26 更正：11-22 至 11-26 真实服务 19 次门禁失败全部走"异常"路径（引擎内
  // 30s 应答超时），本窗一次都没轮到；冷启动的等待改由 startupPatienceMs 承担。
  probeWriteTimeoutMs: 90000,
  // 绑定会话落盘校验的有界等待：引擎在 open 应答前后写会话文件，正常毫秒级
  bindPersistWaitMs: 5000,
  startupPatienceMs: STARTUP_PATIENCE_MS,
  inUseOpenWaitMs: 60_000,
  inUseProgressWindowMs: 10_000,
} as const

interface ProjectEngine {
  /** 所属项目（spawn cwd 与权限预设等附加参数取值面；调用方显式传入，不反推） */
  projectPath: string
  /** 引擎键：本引擎绑定的会话文件路径（multi-session-parallel T1） */
  sessionPath: string
  state: EngineState
  client: EngineClientLike | null
  pid: number | undefined
  startPromise: Promise<void> | null
  consecutiveRestarts: number
  /** 换件累计计数（不清零；见 EngineStatusSnapshot.restartCount） */
  restartCount: number
  lastError: string | undefined
  startedAt: number | undefined
  /** 最近一次 starting 进入时刻（启动耗时差分） */
  startingAt: number | undefined
  /** 最近一次完成的 starting→ready 耗时（ms） */
  lastStartupMs: number | undefined
  lastActivityAt: number
  runningSessions: Set<string>
  /** 真实运行回合标记（agent_start 派生）。runningSessions 含 reportSessionActive
   *  的点亮项（open ≠ run），探活窗档的忙判定只认本集——点亮会话静默满窗仍可回收
   *  （t6 证据：纯看引擎恒有点亮项，点亮计忙会让探活窗永不触发，即 GAP-5 本体）。 */
  agentRunning: Set<string>
  /** 本进程生命周期内已收到用户消息回执（prompt 成功，任务 7）：true = 正常档
   *  （idleTimeoutMs 梯子）；false = 探活窗档。换代（createEngine）自然归零重计。 */
  userPrompted: boolean
  pendingPermissions: Set<string>
  idleTimer: ReturnType<typeof setTimeout> | null
  backoffTimer: ReturnType<typeof setTimeout> | null
  supervisorTimer: ReturnType<typeof setInterval> | null
  unsubEvent: (() => void) | null
  /** P1a（2026-11-05）：子进程 exit 事件退订；null = 无挂点（RpcClient 未暴露句柄等） */
  unsubExit: (() => void) | null
  /** P1a：最近一次 exit 事件携带的死因（code/signal/uptime）；轮询检测路径无此信息 */
  lastExit: { code: number | null; signal: NodeJS.Signals | null; uptimeMs: number } | null
  /** 连续卡死的启动失败次数（启动真失败且属卡死形态才累加；启动成功——包括重试后才
   *  成功——与其它结果都清零；达 maxStalledStarts 转 unavailable）。 */
  stalledStarts: number
  /** 最近一次启动的分段耗时与重发次数（就绪/失败日志的数据源）。 */
  startupPhases: EngineStartupPhases
  /** 监督轮询缓存的最近一次宿主进程常驻内存（kB）；未采样过为 undefined。 */
  lastRssKb: number | undefined
}

/**
 * 解析引擎 cli 本体与 omo 插件目录（01/03 实证 spawn 规范）。
 * realpath 解析 omo-ai：bun isolated 布局下官配 senpi 在 .bun/omo-ai@<ver>/node_modules/
 * 旁路，直接从 omo-ai 包 createRequire 会被解析到宿主直依赖（04 号文档路径解析坑）。
 *
 * 三形态：
 * - npm 安装形态：esbuild 单文件 bundle 内 import.meta 位置推导失效，从自身
 *   require.resolve 解析 omo-ai；官配 senpi 在 omo-ai 的嵌套 node_modules 里
 *   （顶层被宿主直依赖 senpi 占位时 npm 自动嵌套，版本即官配对）
 * - 编译形态（历史，已退役）：发行包随附 engine/node_modules/，锚定可执行文件目录
 * - 源码形态：仓库 node_modules（bun isolated 旁路布局或 npm 提升布局均可走
 *   realpath/嵌套两级候选），锚定仓库根
 */
let resolvedEnginePaths: { cliPath: string; pluginDir: string } | null = null

const pkgRequire = createRequire(import.meta.url)

export function resolveEnginePaths(): { cliPath: string; pluginDir: string } {
  if (resolvedEnginePaths) return resolvedEnginePaths
  const candidates: string[] = []
  let pluginDir: string
  if (isCompiledBinary()) {
    // 发行包布局：engine/node_modules/{omo-ai, @code-yeongyu/senpi}
    const engineNm = join(releaseRoot(), "engine", "node_modules")
    pluginDir = join(engineNm, "omo-ai", "plugin")
    candidates.push(join(engineNm, "@code-yeongyu", "senpi", "dist", "bundle", "cli.js"))
  } else {
    // omo-ai 锚点：优先 require.resolve（npm 安装 bundle 形态唯一可行路径；
    // 源码形态下也可解析，失败退回源码相对推导）
    let omoRoot: string
    try {
      omoRoot = dirname(pkgRequire.resolve("omo-ai/package.json"))
    } catch {
      omoRoot = join(selfDir(), "..", "..", "node_modules", "omo-ai")
    }
    pluginDir = join(omoRoot, "plugin")
    try {
      const omoReal = realpathSync(omoRoot)
      // npm 布局：官配 senpi 嵌套在 omo-ai 自己的 node_modules 里（首选——版本即官配对）
      candidates.push(join(omoReal, "node_modules", "@code-yeongyu", "senpi", "dist", "bundle", "cli.js"))
      // bun isolated 布局：官配 senpi 是 omo-ai 的 .bun 旁路兄弟目录
      candidates.push(join(omoReal, "..", "@code-yeongyu", "senpi", "dist", "bundle", "cli.js"))
    } catch {
      // omo-ai 符号链接不可解析时退回常规布局
    }
    candidates.push(join(omoRoot, "node_modules", "@code-yeongyu", "senpi", "dist", "bundle", "cli.js"))
  }
  const cliPath = candidates.find((c) => existsSync(c))
  if (!cliPath) {
    const hint = isCompiledBinary()
      ? `发行包缺少引擎运行时（期望 ${candidates.join(" / ")}），请用 scripts/build-binary.ts 重新构建发行包`
      : `omo-ai 官配 senpi 引擎 bundle 缺失（已尝试：${candidates.join(" / ")}），请先安装依赖`
    throw new Error(hint)
  }
  resolvedEnginePaths = { cliPath, pluginDir }
  return resolvedEnginePaths
}

/** RpcClient 未公开进程句柄；内部 this.process 在 start() 后即引擎本体
 * （RpcClient spawn 时 pin SENPI_RUNTIME=node 阻断 launcher re-exec，execve 同 PID，
 * verification/04）。字段版本升级时需复核。 */
function extractPid(client: EngineClientLike): number | undefined {
  const proc = (client as unknown as { process?: { pid?: number } | null }).process
  return proc?.pid
}

/** RPC ping：get_protocol_info（verification/03 就绪轮询模式——超时只 reject 该次 pending，进程仍可用）。 */
async function protocolPing(client: EngineClientLike): Promise<boolean> {
  const raw = client as unknown as { send?: (m: unknown) => Promise<{ success?: boolean }> }
  if (typeof raw.send !== "function") return false
  try {
    const res = await raw.send({ type: "get_protocol_info" })
    return res?.success === true
  } catch {
    return false
  }
}

function withTimeout(p: Promise<void>, ms: number, label: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms)
    p.then(
      () => {
        clearTimeout(timer)
        resolve()
      },
      (err: unknown) => {
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(String(err)))
      },
    )
  })
}

/** 注册表 projectPath 合法性（docs08-2026-10-23-24-batch 任务 6）：拒绝文件系统根
 * （"/"、"//" 等 resolve 后为根的形态）与空串——10-24 事发现场曾登记过 "/" 项目。 */
export function isRegistrableProjectPath(projectPath: string): boolean {
  if (!projectPath) return false
  return resolve(projectPath) !== "/"
}

/** 就绪门禁环境变量解析（任务 7）：
 * - "0"/"false"/"off" → 关（一键逃生口）；
 * - "1"/"true"/"on" → 开；
 * - 未设置/空 → 默认开（计划书任务 7：开关默认开启但必须可一键关闭）；
 * - 其它值 → 按默认开处理并告警（每个不同非法值只告警一次，防日志刷屏）。 */
const probeGateWarnedValues = new Set<string>()
export function parseProbeGateEnv(value: string | undefined): boolean {
  const v = (value ?? "").trim().toLowerCase()
  if (v === "" ) return true
  if (["0", "false", "off"].includes(v)) return false
  if (["1", "true", "on"].includes(v)) return true
  if (!probeGateWarnedValues.has(v)) {
    probeGateWarnedValues.add(v)
    console.warn(
      `[process-manager] SENPI_ENGINE_PROBE_GATE 非法值 ${JSON.stringify(value)}，按默认（开）处理；合法值：1/true/on 开，0/false/off 关`,
    )
  }
  return true
}

/** 引擎 RPC 客户端等宿主应答超时（senpi rpc-request-deadline.js REQUEST_DEADLINE_MS=30s，
 *  硬编码）：宿主在期限内既没回结果也没回 queued 确认。按 code 或报文识别——错误经
 *  openBoundSession 包装成 "[session_bind_failed] …：<原文>" 后原文仍在 message 里。
 *  区别于本管理器自己的有界等待超时（"probe 超时（…ms）"）、进程断开与引擎拒绝。 */
function isEngineReplyTimeout(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  if ((err as { code?: unknown }).code === "rpc_request_timeout") return true
  return /Timeout waiting for response to open_session\b/.test(err.message)
}

/** 超时后重发被拒 session_path_in_use / retirement_store_unavailable（openBoundSession 的 [session_opening]
 *  标记）：自己上一次打开还在同一进程里处理，启动耐心继续等而不是判失败。 */
function isOpenStillInProgress(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith("[session_opening]")
}

/** 引擎结构化拒绝 open 时附在抛出 Error 上的引擎侧错误码与 errorData。start_failed 日志按字段落，
 *  不再只靠 message 的 300 字截断（2026-12-05 UA3 排查：errorData.action 正好被截掉，全文只剩页面弹框）。 */
const ENGINE_REFUSAL = "engineRefusal"
interface EngineRefusal {
  code: string
  data?: unknown
}
function withRefusal(err: Error, code: string, data?: unknown): Error {
  return Object.assign(err, { [ENGINE_REFUSAL]: { code, data } satisfies EngineRefusal })
}
function refusalOf(err: unknown): EngineRefusal | undefined {
  if (!(err instanceof Error)) return undefined
  return (err as Error & Record<string, unknown>)[ENGINE_REFUSAL] as EngineRefusal | undefined
}

const DEFAULT_FACTORY: EngineClientFactory = (opts) => new RpcClient(opts)

export class EngineProcessManager {
  private readonly opts: Required<Pick<EngineManagerOptions, "idleTimeoutMs" | "activityWindowMs" | "backoffBaseMs" | "backoffMaxMs" | "maxConsecutiveFailures" | "readyProbeIntervalMs" | "readyProbeMaxAttempts" | "healthPingTimeoutMs" | "stopGraceMs" | "probeWriteTimeoutMs" | "bindPersistWaitMs" | "startupPatienceMs" | "maxStalledStarts" | "inUseOpenWaitMs" | "inUseProgressWindowMs">> & EngineManagerOptions
  private readonly registry: PidRegistry
  private readonly probe: ProcProbe
  private readonly probeGateEnabled: boolean
  private readonly engines = new Map<string, ProjectEngine>()
  private readonly listeners = new Set<(e: EngineManagerEvent) => void>()
  private warmupHook: WarmupHook | null = null

  constructor(options: EngineManagerOptions = {}) {
    // 显式传入的 undefined 不得盖掉默认值（...options 在前）：调用方常把可选项以
    // undefined 键传入，盖掉后预算变 NaN、判定失真
    this.opts = {
      ...options,
      idleTimeoutMs: options.idleTimeoutMs ?? DEFAULTS.idleTimeoutMs,
      activityWindowMs: options.activityWindowMs ?? DEFAULTS.activityWindowMs,
      backoffBaseMs: options.backoffBaseMs ?? DEFAULTS.backoffBaseMs,
      backoffMaxMs: options.backoffMaxMs ?? DEFAULTS.backoffMaxMs,
      maxConsecutiveFailures: options.maxConsecutiveFailures ?? DEFAULTS.maxConsecutiveFailures,
      readyProbeIntervalMs: options.readyProbeIntervalMs ?? DEFAULTS.readyProbeIntervalMs,
      readyProbeMaxAttempts: options.readyProbeMaxAttempts ?? DEFAULTS.readyProbeMaxAttempts,
      healthPingTimeoutMs: options.healthPingTimeoutMs ?? DEFAULTS.healthPingTimeoutMs,
      stopGraceMs: options.stopGraceMs ?? DEFAULTS.stopGraceMs,
      probeWriteTimeoutMs: options.probeWriteTimeoutMs ?? DEFAULTS.probeWriteTimeoutMs,
      bindPersistWaitMs: options.bindPersistWaitMs ?? DEFAULTS.bindPersistWaitMs,
      startupPatienceMs: options.startupPatienceMs ?? DEFAULTS.startupPatienceMs,
      maxStalledStarts: options.maxStalledStarts ?? DEFAULTS.maxStalledStarts,
      inUseOpenWaitMs: options.inUseOpenWaitMs ?? DEFAULTS.inUseOpenWaitMs,
      inUseProgressWindowMs: options.inUseProgressWindowMs ?? DEFAULTS.inUseProgressWindowMs,
    }
    this.probe = options.probe ?? linuxProcProbe
    this.probeGateEnabled = options.probeGate ?? parseProbeGateEnv(process.env.SENPI_ENGINE_PROBE_GATE)
    // 缺省锚点：源码态 server/data；编译态发行包 data/（组合根恒显式传入，此处兜底）
    const defaultRegistryPath = isCompiledBinary()
      ? join(releaseRoot(), "data", "engine-processes.json")
      : join(selfDir(), "..", "..", "data", "engine-processes.json")
    this.registry = new PidRegistry(options.registryPath ?? defaultRegistryPath)
  }

  // ---- 查询 ----

  /** 按引擎键（sessionPath）查快照。 */
  getStatus(sessionPath: string): EngineStatusSnapshot | undefined {
    const engine = this.engines.get(sessionPath)
    return engine ? this.snapshot(engine) : undefined
  }

  getAllStatus(): EngineStatusSnapshot[] {
    return [...this.engines.values()].map((e) => this.snapshot(e))
  }

  /** 空闲回收事实面只读 getter（engine-ux-visibility 任务 2）：metrics 派生
   *  remainingIdleMs/豁免态的输入子集（档位配置 + userPrompted/agentRunning），
   *  与回收判定同源。纯读：不触发重排、不改任何回收行为；键不存在返回
   *  undefined（行已列出的引擎在同同步块内必命中）。 */
  getReclaimFacts(sessionPath: string): EngineReclaimFacts | undefined {
    const engine = this.engines.get(sessionPath)
    if (!engine) return undefined
    return {
      userPrompted: engine.userPrompted,
      agentRunningCount: engine.agentRunning.size,
      activityWindowMs: this.opts.activityWindowMs,
      idleTimeoutMs: this.opts.idleTimeoutMs,
    }
  }

  /** 运行时调整空闲回收时长（2026-11-04 设置页引擎分区）：ms<=0 为永不回收；
   * 已拉起引擎的既有定时器按新值重排（非空闲引擎无定时器，下次转空闲时自然用新值）。 */
  setIdleTimeoutMs(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return
    this.opts.idleTimeoutMs = Math.floor(ms)
    for (const engine of this.engines.values()) this.rescheduleIdleCheck(engine)
  }

  /** 运行时调整探活窗档（任务 7 灰度面，meta_kv engine.activityWindowMinutes）：
   *  ms<=0 为关窗（未发消息引擎回落正常档 idleTimeoutMs 梯子）；已拉起引擎的既有
   *  定时器按新值重排（同 setIdleTimeoutMs 语义）。 */
  setActivityWindowMs(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return
    this.opts.activityWindowMs = Math.floor(ms)
    for (const engine of this.engines.values()) this.rescheduleIdleCheck(engine)
  }

  /** 主连接（生产恒为官方 RpcClient；供 adapter 驾驶会话）。ready 前为 undefined。 */
  getClient(sessionPath: string): RpcClient | undefined {
    const engine = this.engines.get(sessionPath)
    if (!engine || engine.state !== "ready" || !engine.client) return undefined
    return engine.client as unknown as RpcClient
  }

  // ---- 事件订阅（todo 10 事件桥直接基础）----

  onEvent(listener: (e: EngineManagerEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(event: EngineManagerEvent): void {
    // 采集增强批：生命周期事件常开观测（engine_event 帧级在事件桥 publish 侧，不在此重复）
    switch (event.type) {
      case "state_changed":
        log.info("engine", "state", { proj: event.projectPath, sess: event.sessionPath, from: event.from, to: event.to })
        break
      case "process_crashed": {
        // P1a（2026-11-05）：死因入日志——此前 pid 轮询只能记“消失”，
        // code/signal 需跨机取证才能定性（2026-11-05 排障实锤）
        // 崩溃前最近一次采样的常驻内存（MB）：进程已退出时读不到现值，靠监督轮询的缓存
        log.warn("engine", "crash", {
          proj: event.projectPath,
          sess: event.sessionPath,
          pid: event.pid,
          restarts: event.consecutiveRestarts,
          code: event.exit?.code ?? "-",
          signal: event.exit?.signal ?? "-",
          uptimeMs: event.exit?.uptimeMs ?? "-",
          rssMB: this.rssMbOf(this.engines.get(event.sessionPath)),
        })
        break
      }
      case "engine_unavailable":
        log.error("engine", "unavailable", { proj: event.projectPath, sess: event.sessionPath, reason: event.reason })
        break
      case "engine_reclaimed": {
        // 回收发生在停进程之前：现采一次，读不到回落监督轮询的缓存
        log.info("engine", "reclaimed", {
          proj: event.projectPath,
          sess: event.sessionPath,
          reason: event.reason,
          rssMB: this.rssMbOf(this.engines.get(event.sessionPath)),
        })
        break
      }
      case "engine_event":
        break
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        // 订阅者异常不影响管理器
      }
    }
  }

  // ---- 预热钩子 ----

  setWarmupHook(hook: WarmupHook | null): void {
    this.warmupHook = hook
  }

  private fireWarmup(engine: ProjectEngine): void {
    const hook = this.warmupHook
    const client = engine.client
    if (!hook || !client) return
    Promise.resolve()
      .then(() => hook(engine.projectPath, client as unknown as RpcClient))
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        log.warn("engine", "warmup_fail", { proj: engine.projectPath, sess: engine.sessionPath, msg: msg.slice(0, 300) })
      })
  }

  // ---- 生命周期 ----

  /** 确保会话引擎已 spawn、健康检查通过并完成该会话的绑定 open（multi-session-parallel
   * T1：ensureRunning(sessionPath, projectPath)，projectPath 由调用方显式传入）。并发调用
   * 去重；unavailable 时抛错。projectPath 仅作 spawn cwd/附加参数取值面与记录对存储，
   * 引擎查找一律按 sessionPath 键。 */
  async ensureRunning(sessionPath: string, projectPath: string): Promise<EngineStatusSnapshot> {
    const engine = this.engines.get(sessionPath) ?? this.createEngine(sessionPath, projectPath)
    if (engine.state === "ready") {
      // 健康守卫（任务 5）：换引擎前先短超时 RPC ping 现有引擎——健康直接复用
      // （不重拉、不搅动注册表）；ping 失败/超时或 pid 已死按崩溃处理（杀残留
      // 进程、清注册表行）后走下方 doStart 重拉。ping 一次 get_protocol_info 是
      // 本地子进程单往返，量级远小于 spawn+握手，换取挂死引擎的快速自愈。
      const cpuStart = this.cpuTicksOf(engine)
      const ping = await this.pingBounded(engine)
      if (ping.ok) {
        return this.snapshot(engine)
      }
      // 迟到应答复查（2026-12-11）：超时可能只是网页版自己的主线程被卡住、定时器先于应答回调
      // 触发（UA3 01a212ac 误杀的时间线里网页版有 4-6 秒零输出）——那时引擎是好的，不该判死。
      if (await this.latePongHealthy(ping)) {
        log.warn("engine", "health_ping_late", {
          proj: engine.projectPath,
          sess: engine.sessionPath,
          pid: engine.pid,
          pingMs: this.opts.healthPingTimeoutMs,
        })
        return this.snapshot(engine)
      }
      // 2026-12-11（UA3 健康守卫误杀定因）：ping 未过不直接判死，先看 ping 窗内引擎进程 CPU
      // 时间有没有涨——大会话的引擎主线程忙着处理唤醒/写会话文件时 3s 应不上 ping 是常态
      // （ai-chuangzuo 230MB 会话 7 天 12 次全被误杀，后台任务随引擎连根杀）。CPU 在涨 = 忙而
      // 不卡，照常复用；不涨才是卡死，按崩溃处理重拉。读不到 CPU 时间（无 /proc 的平台）
      // 无从区分忙与卡，维持原行为（判失败）。代价：空转卡死（CPU 在涨但事件循环已 wedged）
      // 的引擎不再被这里自动杀。
      const cpuEnd = this.cpuTicksOf(engine)
      const busy = cpuStart !== undefined && cpuEnd !== undefined && cpuEnd - cpuStart >= HEALTH_PROGRESS_TICKS
      if (busy && engine.client && engine.pid !== undefined && this.probe.alive(engine.pid)) {
        log.warn("engine", "health_busy", {
          proj: engine.projectPath,
          sess: engine.sessionPath,
          pid: engine.pid,
          pingMs: this.opts.healthPingTimeoutMs,
          cpuMs: (cpuEnd - cpuStart) * 10,
        })
        return this.snapshot(engine)
      }
      const deadPid = engine.pid
      engine.lastError = `健康守卫：现有引擎 ping 未通过（pid=${deadPid ?? "?"}），按崩溃处理重拉`
      await this.discardClient(engine) // 杀仍存活的挂死进程 + 清注册表行
      this.emit({
        type: "process_crashed",
        projectPath: engine.projectPath,
        sessionPath: engine.sessionPath,
        pid: deadPid,
        consecutiveRestarts: engine.consecutiveRestarts + 1,
      })
      this.scheduleRestart(engine) // 计数/退避语义与真实崩溃一致；随后的 doStart 清退避定时器立即重拉
    }
    if (engine.state === "unavailable") {
      throw new Error(
        `项目引擎不可用（连续失败 ${engine.consecutiveRestarts} 次达上限）：${engine.lastError ?? "未知原因"}。需调用 recover() 显式重试`,
      )
    }
    if (engine.state === "stopping") {
      // 等关停落定再重启（避免新 client 与旧关停竞争）
      await this.stop(sessionPath)
    }
    if (!engine.startPromise) {
      engine.startPromise = this.doStart(engine).finally(() => {
        engine.startPromise = null
      })
    }
    await engine.startPromise
    return this.snapshot(engine)
  }

  /** 从 unavailable 显式恢复（清零失败计数重试；API/SSE 报错后的手动/自动恢复入口）。 */
  async recover(sessionPath: string): Promise<EngineStatusSnapshot> {
    const engine = this.engines.get(sessionPath)
    if (!engine) {
      // 键迁移后 projectPath 来自既有引擎记录对：从未 ensure 的键无 projectPath 可取，
      // 拒绝而非以空 cwd 起引擎（无生产调用方，测试均先 ensure）
      throw new Error(`recover 目标引擎不存在（从未 ensure）：${sessionPath}`)
    }
    if (engine.state === "unavailable") {
      engine.consecutiveRestarts = 0
      // 2026-12-11：显式恢复给一整轮新的尝试机会——连续卡死计数与连续失败计数同清，否则恢复后
      // 第一次卡死失败就凭旧计数立刻又转不可用（普通失败尚有 maxConsecutiveFailures 次机会）
      engine.stalledStarts = 0
      engine.lastError = undefined
      this.transition(engine, "stopped")
    }
    return this.ensureRunning(sessionPath, engine.projectPath)
  }

  private createEngine(sessionPath: string, projectPath: string): ProjectEngine {
    const engine: ProjectEngine = {
      projectPath,
      sessionPath,
      state: "stopped",
      client: null,
      pid: undefined,
      startPromise: null,
      consecutiveRestarts: 0,
      restartCount: 0,
      lastError: undefined,
      startedAt: undefined,
      startingAt: undefined,
      lastStartupMs: undefined,
      lastActivityAt: this.now(),
      runningSessions: new Set(),
      agentRunning: new Set(),
      userPrompted: false,
      pendingPermissions: new Set(),
      idleTimer: null,
      backoffTimer: null,
      supervisorTimer: null,
      unsubEvent: null,
      unsubExit: null,
      lastExit: null,
      stalledStarts: 0,
      startupPhases: { handshakeMs: 0, protocolMs: 0, bindMs: 0, retries: 0 },
      lastRssKb: undefined,
    }
    this.engines.set(sessionPath, engine)
    return engine
  }

  private buildSpawnOptions(engine: ProjectEngine): RpcClientOptions {
    const { cliPath, pluginDir } = resolveEnginePaths()
    const env: Record<string, string> = {
      // 显式注入 agentDir（缺省 ~/.omo/agent，与命令行版 omo 同库）：不注入时引擎按
      // 自家缺省做整目录迁移（verification/04 第 7 节陷阱——改锚后前提已变，纪律保留）
      OMO_CODING_AGENT_DIR: this.agentDir,
      SENPI_CODING_AGENT_DIR: this.agentDir,
      OMO_NATIVE: "1",
      PI_OFFLINE: "1",
      // 客户端能力声明（docs08-r6 任务 5）：本函数是生产组合（engine-runtime
      // clientFactory）实际走的 spawn 路径，引擎在 rpc-mode 启动时读一次该 env；
      // stdio 下 set_client_info 的能力面是静默空操作，env 缺失即提问卡片降级。
      // 单一来源见 ./rpc-capabilities.ts（与 senpi-adapter 自建 RpcClient 共用）。
      ...RPC_CLIENT_CAPABILITIES_ENV,
      // P0（2026-11-05）：宿主监督器空闲自退对齐本管理器回收档位。引擎 rpc 宿主自带
      // idleExit（默认 15 分钟），且其活动统计不含本网关的 stdio 流量（对接盲区，
      // 2026-11-05 对机实测 45 分钟周期自退）；本管理器已有带日志的空闲回收，
      // 引擎侧自退对齐同一档位即可（改档仅影响后续 spawn，运行中引擎由本管理器回收兜底）。
      // “永不回收”档（idleTimeoutMs<=0）用 persistent 冷启动表达（引擎侧此时 idleExit 视为无穷）。
      ...(this.opts.idleTimeoutMs > 0
        ? { SENPI_RPC_HOST_IDLE_EXIT_MS: String(this.opts.idleTimeoutMs) }
        : { SENPI_RPC_HOST_COLD_START: "persistent" }),
      // 会话级逐出对齐（engine-open-read-batch 任务 3）：引擎宿主对单个会话另有默认
      // 30min 逐出（见 ENGINE_SESSION_IDLE_EVICTION_DEFAULT_MS）。注入档位取
      // max(idleTimeoutMs, 引擎默认 30min)：引擎逐出恒不早于本管理器回收档，由本
      // 管理器先回收（有 engine_reclaimed 日志/账本），引擎侧只作兜底；档位上调
      // （如 7 天默认）时引擎侧同步放宽，避免引擎 30min 逐出先杀绑定（GAP-1 源头
      // 减频）。"永不回收"档（idleTimeoutMs<=0）注入 MAX_SAFE_INTEGER：引擎侧
      // parseIdleExitMs 只接受正整数，0/非法值会回落默认 30min，不能用 0 表达永不。
      // env 每次 spawn 现算（buildSpawnOptions），改档只影响后续 spawn，运行中引擎
      // 不受影响（由本管理器回收兜底）。
      ...(this.opts.idleTimeoutMs > 0
        ? {
            SENPI_RPC_SESSION_IDLE_EVICTION_MS: String(
              Math.max(this.opts.idleTimeoutMs, ENGINE_SESSION_IDLE_EVICTION_DEFAULT_MS),
            ),
          }
        : { SENPI_RPC_SESSION_IDLE_EVICTION_MS: String(Number.MAX_SAFE_INTEGER) }),
    }
    const args = ["--extension", pluginDir, "--multi-session"]
    // 按项目附加参数（权限预设等 meta_kv 派生；缺省无附加）
    args.push(...(this.opts.extraSpawnArgs?.(engine.projectPath) ?? []))
    // RpcClient 约束：单 --provider 是 CLI 错误，必须成对
    const provider = this.opts.defaultProvider
    const model = this.opts.defaultModel
    return {
      cliPath,
      cwd: engine.projectPath,
      args,
      env,
      provider: provider && model ? provider : undefined,
      model: provider && model ? model : undefined,
      onDisconnect: (error) => {
        this.handleDisconnect(engine, error)
      },
    }
  }

  private async doStart(engine: ProjectEngine): Promise<void> {
    this.clearTimers(engine)
    this.transition(engine, "starting")
    // 分段计时（2026-11-26 排查增强）：每段耗时与失败发生的阶段进就绪/失败日志；每次启动从零起，不残留上一次的数值
    const phases: EngineStartupPhases = { handshakeMs: 0, protocolMs: 0, bindMs: 0, retries: 0 }
    engine.startupPhases = phases
    let step: StartupStep = "handshake"
    let mark = this.now()
    const enter = (next: StartupStep): void => {
      // 把当前段的耗时落账再切段；ready 段不计时（绑定已结算），重复进入不覆盖
      const ms = this.now() - mark
      if (step === "handshake") phases.handshakeMs = ms
      else if (step === "protocol") phases.protocolMs = ms
      else if (step === "session_bind") phases.bindMs = ms
      step = next
      mark = this.now()
    }
    try {
      const client = this.clientFactory(this.buildSpawnOptions(engine))
      engine.client = client
      engine.unsubEvent?.()
      engine.unsubEvent = client.onEvent((event) => this.trackWireEvent(engine, event))
      // spawn + launcher 握手约 2-5s（verification/01）
      await client.start()
      enter("protocol")
      engine.pid = extractPid(client)
      // P1a：exit 事件先于轮询拿到死因（轮询保留为句柄缺失时的兜底）；
      // lastExit 随换代清零，防陈旧死因携带到下个周期
      engine.lastExit = null
      engine.unsubExit?.()
      engine.unsubExit = this.attachExitWatcher(engine, client)
      // 注册表 projectPath 校验（docs08-2026-10-23-24-batch 任务 6）：10-24 事发现场
      // 曾出现 "/" 项目（slug 形态 ----）污染注册表——文件系统根目录不是合法项目，
      // 拒绝登记（清扫仅按登记表判定，脏行只会误导 orphan-reaper）。引擎本身照常运行。
      if (engine.pid !== undefined) {
        if (!isRegistrableProjectPath(engine.projectPath)) {
          console.warn(
            `[process-manager] 拒绝登记非法项目路径（文件系统根/空）：${JSON.stringify(engine.projectPath)}`,
          )
        } else {
          this.registry.upsert({
            pid: engine.pid,
            projectPath: engine.projectPath,
            sessionPath: engine.sessionPath,
            startedAt: this.now(),
          })
        }
      }
      const ready = await this.waitUntilReady(engine, client)
      if (!ready) {
        throw new Error(
          `健康检查失败：get_protocol_info 轮询 ${this.opts.readyProbeMaxAttempts} 次未就绪${engine.pid ? `，stderr: ${client.getStderr().slice(-200)}` : ""}`,
        )
      }
      // 会话绑定 open（multi-session-parallel T1）兼就绪试写门禁（docs08-2026-10-23-24-batch
      // 任务 7）：健康检查过后立即 open 本引擎键定的会话——每引擎只驾驶自己会话
      // （D14）；绑定文件是新建的则顺带校验真实落盘（t1 根因：引擎口头认领不写盘）。
      // 2026-11-27 起不再另开一次性探针会话（冷启动每次少一个 open，省约 9s）。失败抛错
      // 走下方既有 catch（退避→连续失败达上限 unavailable），引擎换代重拉时随 doStart
      // 重新 open；「引擎未应答」超时按进展判断是否同进程原地重发。
      enter("session_bind")
      let bindError: unknown
      const bind = await this.withStartupPatience(engine, "session_bind", async (attempt) => {
        try {
          await this.openBoundSession(engine, client, attempt > 1)
          return "ok" as const
        } catch (err) {
          bindError = err
          return isEngineReplyTimeout(err) ? ("reply_timeout" as const) : isOpenStillInProgress(err) ? ("still_opening" as const) : ("failed" as const)
        }
      })
      phases.retries += bind.retries
      // 卡死两种形态：应答窗内 CPU 时间不涨（withStartupPatience 判定）；或超时后重发被宿主拒
      // session_path_in_use / retirement_store_unavailable（宿主迟到的 open 处理 + 工作线程无进展隔离）——
      // 后者进程其实很忙，CPU 判不出来，按重发后仍失败识别，同样计入连续卡死
      const bindMsg = bindError instanceof Error ? bindError.message : ""
      const held = bindMsg.startsWith("[session_held]")
      const refusedAfterTimeout = bindMsg.includes("session_path_in_use") || bindMsg.includes("retirement_store_unavailable")
      const doomed = bind.stalled || held || (bind.retries > 0 && refusedAfterTimeout)
      // 2026-12-11：只有启动真失败的卡死形态才累计。重试后最终成功的启动（超时后被拒
      // session_path_in_use、随后自己上次的打开完成）不是卡死——原先照计且成功不清零，
      // 大会话每次启动都要重试几次，计数只增不减，之后任何一次崩溃（含健康守卫误杀）
      // 都直接转 unavailable（UA3 01a212ac 实录）。
      engine.stalledStarts = !bind.ok && doomed ? engine.stalledStarts + 1 : 0
      if (!bind.ok) {
        if (bindError instanceof Error && bindError.message.startsWith("[probe_gate_failed]")) {
          this.emit({
            type: "process_crashed",
            projectPath: engine.projectPath,
            sessionPath: engine.sessionPath,
            pid: engine.pid,
            consecutiveRestarts: engine.consecutiveRestarts + 1,
          })
        }
        if (bind.stalled) {
          throw new Error(
            `[startup_stalled] 引擎启动卡死：会话绑定 open 未应答，且引擎进程在一个应答窗内无进展（CPU 时间未增长）。上次错误：${
              bindMsg || String(bindError)
            }`,
          )
        }
        if (held) {
          // 会话被别的进程占着是确定的事实：原因文案已带占用者，原样抛出；按卡死计，两次转不可用
          throw bindError as Error;
        }
        if (doomed) {
          // 2026-11-28：这种形态线上也出现在“会话正被命令行开着”时（打开请求等满 30s 才被拒），
          // 不一定是卡死，原因文案要把两种可能都说清
          throw new Error(
            `[session_in_use] 会话绑定失败：打开请求超时后，重发一直被引擎拒绝（session_path_in_use 或 retirement_store_unavailable），等满上限仍无进展。这个会话可能正被另一个引擎打开着（命令行或另一个网页版实例开着同一会话），如果是请先在那边退出再重发；也可能是宿主把这次打开卡住了。上次错误：${
              bindMsg || String(bindError)
            }`,
          )
        }
        throw bindError instanceof Error
          ? bindError
          : new Error(`[session_bind_failed] 会话绑定 open 失败（${engine.sessionPath}）`)
      }
      enter("ready")
      engine.startedAt = this.now()
      engine.lastActivityAt = this.now()
      engine.consecutiveRestarts = 0
      engine.lastError = undefined
      // 启动耗时落账（任务 1 指标面）：starting→ready 差值在标 ready 前现算
      if (engine.startingAt !== undefined) {
        engine.lastStartupMs = Math.max(this.now() - engine.startingAt, 0)
      }
      this.transition(engine, "ready")
      // 就绪摘要（2026-11-26 排查增强）：总耗时 + 四段分段 + 重发次数 + 常驻内存
      log.info("engine", "ready", {
        proj: engine.projectPath,
        sess: engine.sessionPath,
        pid: engine.pid,
        startupMs: engine.lastStartupMs,
        ...phases,
        rssMB: this.rssMbOf(engine),
      })
      this.startSupervisor(engine)
      this.fireWarmup(engine)
      this.rescheduleIdleCheck(engine)
    } catch (err) {
      engine.lastError = err instanceof Error ? err.message : String(err)
      // 失败摘要要在进程丢弃前记：阶段、各段耗时（含失败所在段的已耗时）、当时的常驻内存；
      // 引擎结构化拒绝时另落引擎侧错误码与 errorData（message 有 300 字截断）
      enter(step)
      const refusal = refusalOf(err)
      log.warn("engine", "start_failed", {
        proj: engine.projectPath,
        sess: engine.sessionPath,
        pid: engine.pid,
        step,
        startupMs: engine.startingAt === undefined ? undefined : Math.max(this.now() - engine.startingAt, 0),
        ...phases,
        rssMB: this.rssMbOf(engine),
        err: engine.lastError.slice(0, 300),
        ...(refusal ? { engineCode: refusal.code, engineData: refusal.data === undefined ? undefined : JSON.stringify(refusal.data).slice(0, 300) } : {}),
      })
      await this.discardClient(engine)
      this.scheduleRestart(engine)
    }
  }

  /** 会话绑定 open（multi-session-parallel T1）：open 本引擎键定的会话文件。
   * 不携带 provider/model——与 adapter switchTo 的 open 形态一致，会话沿用自身存档
   * 驾驶参数（createSession 的显式参数经 adapter 二次同路径 open 覆盖，F5）。
   * 响应校验：success 帧且引擎认领的 sessionFile 就是绑定路径，认领其它路径视为
   * 失败（防误导性成功）。有界等待只兜客户端 30s 应答超时失效的悬挂，不按剩余预算
   * 截短（预算由 withStartupPatience 在重发之间把关）。失败抛错 → 调用方先判是否
   * 「引擎未应答」超时（看进展决定原地重发），否则 → doStart 既有 catch → 退避 →
   * 连续失败达上限 unavailable。
   *
   * 兼就绪试写门禁（任务 7；2026-11-27 起并入，不再另开一次性探针会话）：绑定文件在
   * open 前不存在（新会话，由引擎在 open 时创建）才有验写条件——open 成功后有界等待
   * 它落盘，磁盘为准不以口头认领为准（t1 根因）；不落盘抛 probe_gate_failed（与 t6
   * session_not_persisted 同族的机器可读码）。已存在的会话文件无从在启动期验写，由
   * 发消息后的 session_not_persisted 校验兜底。开关 probeGate 关闭即跳过。 */
  private async openBoundSession(engine: ProjectEngine, client: EngineClientLike, afterReplyTimeout: boolean): Promise<void> {
    const send = (client as unknown as { send?: (m: unknown) => Promise<unknown> }).send
    if (typeof send !== "function") {
      throw new Error(`[session_bind_failed] 引擎 client 无 send 面，无法绑定会话：${engine.sessionPath}`)
    }
    const mustPersist = this.probeGateEnabled && !existsSync(engine.sessionPath)
    let res: { success?: unknown; data?: { state?: { sessionId?: unknown; sessionFile?: unknown } | null } | null } | null | undefined
    try {
      res = (await this.bounded(send.call(client, { type: "open_session", sessionPath: engine.sessionPath }))) as typeof res
    } catch (err) {
      // RPC 级失败（引擎拒绝/超时悬挂有界化）同归结构化码族，与 probe_gate_failed 同约定
      const detail = err instanceof Error ? err.message : String(err)
      throw new Error(`[session_bind_failed] 会话绑定 open 调用失败（${engine.sessionPath}）：${detail.slice(0, 200)}`)
    }
    const state = res?.success === true && typeof res.data === "object" && res.data !== null ? res.data.state : undefined
    // 引擎结构化拒绝：error + errorData；抛出的 Error 随身带上（start_failed 日志按字段落）
    const refused = res?.success === false ? (res as { error?: unknown; errorData?: unknown }) : undefined
    // 会话正被另一个引擎进程占住（2026-11-28 隔离实例实测：宿主立刻拒，错误码 session_held，
    // errorData.holders 带占用进程 pid 与目录）——说清楚是谁占着，不让它走 5 次重拉
    if (refused?.error === "session_held") {
      const holders = ((refused.errorData as { holders?: unknown } | undefined)?.holders ?? []) as Array<{ pid?: unknown; cwd?: unknown }>;
      const who =
        holders
          .map((h) => `pid ${String(h.pid)}${typeof h.cwd === "string" ? `，目录 ${h.cwd}` : ""}`)
          .join("；") || "未知进程";
      throw withRefusal(
        new Error(`[session_held] 会话正被另一个引擎进程占用（${who}）：请先在那边关闭这个会话再重发（${engine.sessionPath}）`),
        "session_held",
        refused.errorData,
      );
    }
    // 重发的 open 被拒 session_path_in_use：紧跟在本进程的一次「未应答」超时之后，就是自己上一次打开
    // 还没处理完（2026-11-30 隔离实例实证：客户端到期丢弃回执后，第一次打开在同一进程里 3–29s 后完成，
    // 完成前同路径 open 一律被拒，完成后重发即成功；list_sessions 行 status 由 opening 变 open）→
    // 不算失败，交给启动耐心同进程继续等。没有先行超时却收到它，才是别处在打开或宿主卡住
    if (refused?.error === "session_path_in_use") {
      if (afterReplyTimeout) {
        throw withRefusal(
          new Error(`[session_opening] 上次打开请求超时后仍在处理中，重发被拒（session_path_in_use）：${engine.sessionPath}`),
          "session_path_in_use",
          refused.errorData,
        )
      }
      throw withRefusal(
        new Error(
          `[session_bind_failed] 会话绑定 open 被拒（session_path_in_use）：会话正被另一个引擎打开着（命令行或另一个网页版实例开着同一会话），或宿主在应答期限之后才处理上一次 open（${engine.sessionPath}）`,
        ),
        "session_path_in_use",
        refused.errorData,
      )
    }
    // 重发的 open 被拒 retirement_store_unavailable：senpi 2026.12.3 起 open 前先取会话退休锁
    // （<agentDir>/retired-sessions/<id>.json.lock），锁持有到打开完成才放；自己上一次打开还在处理时
    // 重发撞锁，proper-lockfile 退避约 1.6s 后 ELOCKED，被 lockRetirement 的 catch-all 包成这个码，
    // 根本到不了 session_path_in_use（2026-12-05 UA3 148MB 老会话 9 次失败全是此形态：startup_wait
    // 整 30s 后 2.6s 失败）→ 同样是「自己上一次打开还没处理完」，交给启动耐心同进程继续等。
    // 只认 check_retirement_store_and_retry（取锁路径）；repair_retirement_store 是存储本身坏了（权限/
    // 磁盘），等不出来。没有先行超时却收到它，首发就撞锁，也不是等能解决的，按失败处理并带出 errorData。
    if (refused?.error === "retirement_store_unavailable") {
      const action = String((refused.errorData as { action?: unknown } | undefined)?.action ?? "")
      if (afterReplyTimeout && action === "check_retirement_store_and_retry") {
        throw withRefusal(
          new Error(`[session_opening] 上次打开请求超时后仍在处理中，重发撞上会话退休锁（retirement_store_unavailable）：${engine.sessionPath}`),
          "retirement_store_unavailable",
          refused.errorData,
        )
      }
      throw withRefusal(
        new Error(
          `[session_bind_failed] 会话绑定 open 被拒（retirement_store_unavailable${action ? `，${action}` : ""}）：引擎的会话退休存储 <agentDir>/retired-sessions 不可用，或首发即被别的打开占着锁，请检查后重发（${engine.sessionPath}）`,
        ),
        "retirement_store_unavailable",
        refused.errorData,
      )
    }
    const claimedPath = typeof state?.sessionFile === "string" ? state.sessionFile : undefined
    const claimedId = typeof state?.sessionId === "string" ? state.sessionId : undefined
    if (res?.success !== true || !claimedPath || !claimedId || resolve(claimedPath) !== resolve(engine.sessionPath)) {
      const err = new Error(
        `[session_bind_failed] 会话绑定 open 未认领绑定路径（${engine.sessionPath}）：${JSON.stringify(res)?.slice(0, 300)}`,
      )
      throw refused ? withRefusal(err, String(refused.error), refused.errorData) : err
    }
    if (!mustPersist) return
    // 有界等待绑定文件落盘（时钟可注入 now，等待步进走 probe.sleep 可注入；真实时钟
    // 同步兜底，防注入时钟不走时死循环）
    const deadline = this.now() + this.opts.bindPersistWaitMs
    const realDeadline = Date.now() + this.opts.bindPersistWaitMs
    while (!existsSync(engine.sessionPath) && this.now() < deadline && Date.now() < realDeadline) {
      await this.probe.sleep(25)
    }
    if (!existsSync(engine.sessionPath)) {
      log.warn("engine", "probe_gate", {
        proj: engine.projectPath,
        sess: engine.sessionPath,
        step: "绑定会话文件未落盘",
        waitedMs: this.opts.bindPersistWaitMs,
      })
      throw new Error(`[probe_gate_failed] 就绪门禁：会话绑定已认领但未落盘（${engine.sessionPath}）`)
    }
  }

  /** 有界等待一个 promise：超时臂走 probe.sleep（测试可注入），超时 reject。 */
  private bounded<T>(p: Promise<T>, ms: number = this.opts.probeWriteTimeoutMs): Promise<T> {
    return new Promise<T>((resolveP, rejectP) => {
      let settled = false
      const settle = (fn: () => void) => {
        if (settled) return
        settled = true
        fn()
      }
      void this.probe.sleep(ms).then(() =>
        settle(() => rejectP(new Error(`probe 超时（${ms}ms）`))),
      )
      void p.then(
        (v: T) => settle(() => resolveP(v)),
        (e: unknown) => settle(() => rejectP(e instanceof Error ? e : new Error(String(e)))),
      )
    })
  }

  /** 启动期 open 的原地等待（2026-11-26；2026-11-27 改为看进展）：run 返回 "reply_timeout"
   *  （引擎 RPC 客户端等宿主应答超时，硬编码 30s）时不杀进程，在同一进程上重发。
   *  慢不算失败——这一窗内引擎进程 CPU 时间在涨（STARTUP_STALL_TICKS）就是还在初始化，
   *  立即重发等到成功；不涨即卡死（典型：宿主在等一个没人应答的确认），立即判失败
   *  交还崩溃重拉语义，不再干等。run 返回 "still_opening"（超时后的重发被拒 session_path_in_use，
   *  即自己上一次打开还在同一进程里处理，2026-11-30 实证）同样同进程每秒重发等它完成，
   *  每 inUseProgressWindowMs 结算一次 CPU 进展窗：窗口无进展立即判卡死；窗口有进展则
   *  不再受固定上限 inUseOpenWaitMs 约束，只受总耐心约束（2026-12-17：39MB 会话打开要 65 秒，
   *  被 60 秒上限在离成功几秒时杀掉重拉，3 分钟才起来；大会话打开耗时随文件大小涨）；
   *  读不到 CPU 时间或尚未结算过进展窗时维持固定上限。兜底：从进入 starting
   *  起超过 startupPatienceMs 仍未成功也判失败；读不到 CPU 时间（无 /proc 的平台）时无从
   *  看进展，退回固定预算 STARTUP_PATIENCE_UNMEASURED_MS（显式配置的预算更短则取配置值）。
   *  等待臂走 probe.sleep（测试可注入）；进程已退出则无从等待。 */
  private async withStartupPatience(
    engine: ProjectEngine,
    step: "session_bind",
    run: (attempt: number) => Promise<"ok" | "reply_timeout" | "still_opening" | "failed">,
  ): Promise<{ ok: boolean; retries: number; stalled: boolean }> {
    const startedAt = engine.startingAt ?? this.now()
    // 首个「引擎未应答」超时的时刻：同进程等自己上次打开完成的上限从这里起算
    let replyTimeoutAt: number | undefined
    // in_use 等待期的进展窗：窗口起点与该点的 CPU 滴答（重发间隔 1s，单次间隔的 CPU 太小，按窗判）
    let inUseWindowAt = 0
    let inUseWindowTicks: number | undefined
    // 已结算过的进展窗里有进展（无进展的窗口会立即判卡死返回，所以只会由 false 变 true）：
    // 置位后不再受 inUseOpenWaitMs 固定上限约束，交给总耐心
    let inUseProgressing = false
    let inUseExtendingLogged = false
    for (let attempt = 1; ; attempt++) {
      // retries = 已原地重发的次数（attempt 从 1 起）
      const done = (ok: boolean, stalled = false): { ok: boolean; retries: number; stalled: boolean } => ({
        ok,
        retries: attempt - 1,
        stalled,
      })
      if (engine.pid !== undefined && !this.probe.alive(engine.pid)) return done(false)
      const cpuStart = this.cpuTicksOf(engine)
      const patienceMs =
        cpuStart === undefined ? Math.min(STARTUP_PATIENCE_UNMEASURED_MS, this.opts.startupPatienceMs) : this.opts.startupPatienceMs
      const remainMs = startedAt + patienceMs - this.now()
      if (attempt > 1 && remainMs <= 0) {
        log.warn("engine", "startup_exhausted", {
          proj: engine.projectPath,
          sess: engine.sessionPath,
          step,
          attempts: attempt - 1,
          patienceMs,
          measured: cpuStart !== undefined,
        })
        return done(false)
      }
      const outcome = await run(attempt)
      if (outcome === "still_opening") {
        // 重发撞上自己上次打开（session_path_in_use）：同进程每秒重发等它完成，不杀进程重来
        const now = this.now()
        const since = now - (replyTimeoutAt ?? now)
        const ticks = this.cpuTicksOf(engine)
        if (inUseWindowAt === 0) {
          inUseWindowAt = now
          inUseWindowTicks = ticks
          log.warn("engine", "startup_wait", {
            proj: engine.projectPath,
            sess: engine.sessionPath,
            step,
            attempt,
            reason: "in_use",
            remainMs,
          })
        } else if (now - inUseWindowAt >= this.opts.inUseProgressWindowMs) {
          const windowTicks = ticks === undefined || inUseWindowTicks === undefined ? undefined : ticks - inUseWindowTicks
          if (windowTicks !== undefined && windowTicks < STARTUP_STALL_TICKS) {
            log.warn("engine", "startup_stalled", {
              proj: engine.projectPath,
              sess: engine.sessionPath,
              step,
              attempt,
              reason: "in_use",
              cpuMs: windowTicks * 10,
              windowMs: now - inUseWindowAt,
            })
            return done(false, true)
          }
          if (windowTicks !== undefined) inUseProgressing = true
          log.warn("engine", "startup_wait", {
            proj: engine.projectPath,
            sess: engine.sessionPath,
            step,
            attempt,
            reason: "in_use",
            cpuMs: windowTicks === undefined ? undefined : windowTicks * 10,
            remainMs,
          })
          inUseWindowAt = now
          inUseWindowTicks = ticks
        }
        // 固定上限只兜「读不到 CPU 时间 / 还没结算过进展窗」；有进展的窗口结算后继续等到总耐心
        //（2026-12-17）：大会话打开 65 秒被 60 秒上限杀掉重拉、3 分钟才起来的事故
        if (since > this.opts.inUseOpenWaitMs) {
          if (!inUseProgressing) {
            log.warn("engine", "startup_in_use_exhausted", {
              proj: engine.projectPath,
              sess: engine.sessionPath,
              step,
              attempts: attempt - 1,
              waitedMs: since,
            })
            return done(false)
          }
          if (!inUseExtendingLogged) {
            inUseExtendingLogged = true
            log.warn("engine", "startup_in_use_extending", {
              proj: engine.projectPath,
              sess: engine.sessionPath,
              step,
              attempts: attempt - 1,
              waitedMs: since,
              remainMs,
            })
          }
        }
        await this.probe.sleep(Math.min(this.opts.backoffBaseMs, STARTUP_RETRY_MS))
        continue
      }
      if (outcome !== "reply_timeout") return done(outcome === "ok")
      replyTimeoutAt ??= this.now()
      const cpuEnd = this.cpuTicksOf(engine)
      const cpuTicks = cpuStart !== undefined && cpuEnd !== undefined ? cpuEnd - cpuStart : undefined
      // 读不到 CPU 时间 = 无法证伪「在进展」，按有进展处理（兜底预算会把关）
      const progressing = cpuTicks === undefined || cpuTicks >= STARTUP_STALL_TICKS
      log.warn("engine", "startup_wait", {
        proj: engine.projectPath,
        sess: engine.sessionPath,
        step,
        attempt,
        cpuMs: cpuTicks === undefined ? undefined : cpuTicks * 10,
        progressing,
        remainMs,
      })
      if (!progressing) {
        log.warn("engine", "startup_stalled", {
          proj: engine.projectPath,
          sess: engine.sessionPath,
          step,
          attempt,
          cpuMs: (cpuTicks ?? 0) * 10,
          stallMs: STARTUP_STALL_TICKS * 10,
        })
        return done(false, true)
      }
      await this.probe.sleep(Math.min(this.opts.backoffBaseMs, STARTUP_RETRY_MS))
    }
  }

  /** 引擎进程累计 CPU 时间（时钟滴答）；pid 缺失、进程已退出或探针不支持返回 undefined。 */
  private cpuTicksOf(engine: ProjectEngine): number | undefined {
    if (engine.pid === undefined || !this.probe.cpuTicks) return undefined
    return this.probe.cpuTicks(engine.pid)
  }
  /** 采样引擎宿主常驻内存（/proc/<pid>/status VmRSS，kB）：进程在则刷新缓存，读不到
   * （已退出/探针不支持）保留监督轮询的最近一次。 */
  private sampleRss(engine: ProjectEngine): number | undefined {
    if (engine.pid !== undefined && this.probe.rssKb) {
      const kb = this.probe.rssKb(engine.pid)
      if (kb !== undefined) engine.lastRssKb = kb
    }
    return engine.lastRssKb
  }

  /** 日志用的常驻内存（MB）；没有采样值为 "-"。engine 缺省（键已注销）同为 "-"。 */
  private rssMbOf(engine: ProjectEngine | undefined): number | "-" {
    const kb = engine ? this.sampleRss(engine) : undefined
    return kb === undefined ? "-" : Math.round(kb / 1024)
  }

  /** 有界健康 ping：协议层复用 protocolPing（get_protocol_info），超时臂走
   * probe.sleep（测试可注入确定时钟）；任一臂先落定即定音，失败/超时一律 ok=false。
   *  answered 供迟到应答复查：应答臂事后落定且为真才返回 true。 */
  private async pingBounded(engine: ProjectEngine): Promise<{ ok: boolean; answered: () => boolean }> {
    const client = engine.client
    if (!client || (engine.pid !== undefined && !this.probe.alive(engine.pid))) {
      return { ok: false, answered: () => false }
    }
    return new Promise((resolve) => {
      let settled = false
      let lateOk = false
      const done = (ok: boolean) => {
        if (!settled) {
          settled = true
          resolve({ ok, answered: () => lateOk })
        }
      }
      void this.probe.sleep(this.opts.healthPingTimeoutMs).then(() => done(false))
      void protocolPing(client).then(
        (ok) => {
          lateOk = ok
          done(ok)
        },
        () => done(false),
      )
    })
  }

  /** 迟到应答复查（2026-12-11）：ping「超时」只说明超时定时器先落定——网页版主线程被卡住时，
   *  引擎的应答早已到达，只是读它的输入回调排在定时器之后。让出一次事件循环（setImmediate
   *  在轮询阶段之后执行，已到达的输入先被处理），应答这时落定且为真即引擎健康。 */
  private async latePongHealthy(ping: { answered: () => boolean }): Promise<boolean> {
    await new Promise<void>((resolve) => setImmediate(resolve))
    return ping.answered()
  }

  private get clientFactory(): EngineClientFactory {
    return this.opts.clientFactory ?? DEFAULT_FACTORY
  }

  private get agentDir(): string {
    return this.opts.agentDir ?? join(homedir(), ".pi", "agent")
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now()
  }

  private async waitUntilReady(engine: ProjectEngine, client: EngineClientLike): Promise<boolean> {
    for (let attempt = 1; attempt <= this.opts.readyProbeMaxAttempts; attempt++) {
      // starting 阶段崩溃快速失败：进程已死就不用等轮询超限（onDisconnect 在
      // starting 状态不直接调度重启，由本函数的错误路径统一走退避，避免双调度）
      if (engine.pid !== undefined && !this.probe.alive(engine.pid)) return false
      if (await protocolPing(client)) return true
      await this.probe.sleep(this.opts.readyProbeIntervalMs)
    }
    return false
  }

  /** 丢弃（启动失败的）client：尽力关停防泄漏，清登记与跟踪状态。 */
  private async discardClient(engine: ProjectEngine): Promise<void> {
    const client = engine.client
    const pid = engine.pid
    engine.client = null
    engine.pid = undefined
    engine.runningSessions.clear()
    engine.agentRunning.clear()
    engine.pendingPermissions.clear()
    engine.unsubEvent?.()
    engine.unsubEvent = null
    engine.unsubExit?.()
    engine.unsubExit = null
    if (pid !== undefined) this.registry.remove(pid)
    if (!client) return
    try {
      await withTimeout(client.stop(), this.opts.stopGraceMs, "client.stop")
    } catch {
      // 超时/失败走兜底强杀
    }
    if (pid !== undefined && this.probe.alive(pid)) {
      try {
        this.probe.signal(pid, "SIGKILL")
      } catch {
        // 已退出
      }
    }
  }

  private handleDisconnect(engine: ProjectEngine, error: unknown): void {
    // 实测（senpi 2026.10.10 rpc-client.js）：stdio 进程路径崩溃只设 exitError，
    // 不回调 onDisconnect（socket 路径才回调）。此回调当前到不了；保留作为官方
    // 未来实现进程路径回调时的兼容挂点。进程退出主检测是 attachExitWatcher 的
    // exit 事件（P1a，带死因），存活轮询兜底（句柄缺失时）。
    if (engine.state !== "ready") return
    engine.lastError = error instanceof Error ? error.message : String(error)
    void this.handleCrash(engine)
  }

  /**
   * P1a（2026-11-05）：子进程 exit 事件挂点——比存活轮询早拿到死因（code/signal）。
   * RpcClient 未公开进程句柄；内部 this.process 与 extractPid 同源（字段升级需复核，
   * 同一告诫）。句柄无 on（mock/旧版客户端）时返回 null，轮询路径照旧。
   */
  private attachExitWatcher(engine: ProjectEngine, client: EngineClientLike): (() => void) | null {
    const proc = (client as { process?: { on?: unknown; removeListener?: unknown } }).process
    if (typeof proc?.on !== "function") return null
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      // stopping/unavailable 下的退出是预期内路径（回收/手动停/关服），不计崩溃
      if (engine.state !== "ready") return
      const startedAt = engine.startedAt
      engine.lastExit = {
        code,
        signal,
        uptimeMs: startedAt !== undefined ? this.now() - startedAt : 0,
      }
      engine.lastError = `引擎子进程退出（pid=${engine.pid ?? "?"} code=${code ?? "null"} signal=${signal ?? "null"}，exit 事件检测）`
      void this.handleCrash(engine)
    }
    ;(
      proc as {
        on: (ev: "exit", cb: (code: number | null, signal: NodeJS.Signals | null) => void) => unknown
      }
    ).on("exit", onExit)
    return () => {
      const rm = (proc as { removeListener?: (ev: "exit", cb: unknown) => unknown }).removeListener
      if (typeof rm === "function") rm.call(proc, "exit", onExit)
    }
  }

  /** 崩溃监督：ready 状态下按 pid 存活轮询（crashPollMs），进程消失即走重启流程。 */
  private startSupervisor(engine: ProjectEngine): void {
    this.stopSupervisor(engine)
    engine.supervisorTimer = setInterval(() => {
      if (engine.state !== "ready" || engine.pid === undefined) return
      this.sampleRss(engine) // 崩溃/回收日志的内存取值来源（进程在时每轮刷新）
      if (!this.probe.alive(engine.pid)) {
        engine.lastError = `引擎子进程消失（pid=${engine.pid}，监督轮询检测）`
        void this.handleCrash(engine)
      }
    }, this.opts.crashPollMs)
    engine.supervisorTimer.unref?.()
  }

  private stopSupervisor(engine: ProjectEngine): void {
    if (engine.supervisorTimer) {
      clearInterval(engine.supervisorTimer)
      engine.supervisorTimer = null
    }
  }

  private async handleCrash(engine: ProjectEngine): Promise<void> {
    if (engine.state !== "ready") return
    const pid = engine.pid
    if (pid !== undefined) this.registry.remove(pid)
    this.clearTimers(engine)
    const exit = engine.lastExit
    engine.client = null
    engine.pid = undefined
    engine.runningSessions.clear()
    engine.agentRunning.clear()
    engine.pendingPermissions.clear()
    engine.unsubEvent?.()
    engine.unsubEvent = null
    engine.unsubExit?.()
    engine.unsubExit = null
    this.emit({
      type: "process_crashed",
      projectPath: engine.projectPath,
      sessionPath: engine.sessionPath,
      pid,
      consecutiveRestarts: engine.consecutiveRestarts + 1,
      ...(exit ? { exit } : {}),
    })
    this.scheduleRestart(engine)
  }

  /** 指数退避调度重启：1s/2s/4s...上限 60s；连续失败达上限标记 unavailable（不死循环）。 */
  private scheduleRestart(engine: ProjectEngine): void {
    if (engine.state === "backoff" || engine.state === "unavailable") return
    engine.consecutiveRestarts += 1
    // 换件累计（任务 1 指标面）：实际进入换件调度即计（含达上限 unavailable），
    // 与连续失败计数同点位、不同生命周期（永不清零）
    engine.restartCount += 1
    // 连续卡死单独设上限（默认 2）：卡死的启动一次要耗一个应答窗，按 5 次连败要等 4 分多钟
    const stalled = engine.stalledStarts >= this.opts.maxStalledStarts
    if (stalled || engine.consecutiveRestarts >= this.opts.maxConsecutiveFailures) {
      this.transition(engine, "unavailable")
      this.emit({
        type: "engine_unavailable",
        projectPath: engine.projectPath,
        sessionPath: engine.sessionPath,
        reason: engine.lastError ?? (stalled ? `连续 ${engine.stalledStarts} 次启动卡死` : `连续失败 ${engine.consecutiveRestarts} 次`),
        ...(stalled ? { stalled: true } : {}),
      })
      return
    }
    const delay = Math.min(
      this.opts.backoffBaseMs * 2 ** (engine.consecutiveRestarts - 1),
      this.opts.backoffMaxMs,
    )
    this.transition(engine, "backoff")
    engine.backoffTimer = setTimeout(() => {
      engine.backoffTimer = null
      // 失败已被 doStart 记录并继续调度退避；这里只兜住未预期的同步异常
      void this.ensureRunning(engine.sessionPath, engine.projectPath).catch(() => {})
    }, delay)
  }

  /** 优雅关停：优先进程内 client.stop()（内建 SIGTERM→1s→SIGKILL，verification/04），
   * 兜底按 PID SIGTERM→超时→SIGKILL。 */
  async stop(sessionPath: string): Promise<void> {
    const engine = this.engines.get(sessionPath)
    if (!engine) return
    if (engine.state === "stopped") return
    if (engine.state === "starting" && engine.startPromise) {
      // 等启动流程落定（成功或失败）再关，避免与 doStart 竞争
      await engine.startPromise.catch(() => {})
    }
    this.clearTimers(engine)
    if (engine.state === "backoff" || engine.state === "unavailable") {
      // 无进程可关（退避期/不可用态没有活进程）
      this.transition(engine, "stopped")
      return
    }
    this.transition(engine, "stopping")
    await this.shutdownProcess(engine)
    this.transition(engine, "stopped")
  }

  async stopAll(): Promise<void> {
    const paths = [...this.engines.keys()]
    await Promise.all(paths.map((p) => this.stop(p)))
  }

  /** 项目级停：停该项目全部会话引擎（供 restartProject 与进程管理项目级 stop；
   * 管理行已会话化，行内定向单停走 stop(sessionPath)——multi-session-parallel T5/T6 定态）。 */
  async stopProject(projectPath: string): Promise<void> {
    const keys = [...this.engines.values()]
      .filter((e) => e.projectPath === projectPath)
      .map((e) => e.sessionPath)
    await Promise.all(keys.map((k) => this.stop(k)))
  }

  private async shutdownProcess(engine: ProjectEngine): Promise<void> {
    const client = engine.client
    const pid = engine.pid
    engine.client = null
    engine.pid = undefined
    engine.runningSessions.clear()
    engine.agentRunning.clear()
    engine.pendingPermissions.clear()
    engine.unsubEvent?.()
    engine.unsubEvent = null
    engine.unsubExit?.()
    engine.unsubExit = null
    if (pid !== undefined) this.registry.remove(pid)
    if (!client) return
    try {
      await withTimeout(client.stop(), this.opts.stopGraceMs, "client.stop")
    } catch {
      // 超时走下方兜底
    }
    // verification/04：stop() 立即 resolve，需自行轮询 /proc 复核
    if (pid !== undefined && this.probe.alive(pid)) {
      if (!(await this.waitForExit(pid, this.opts.stopGraceMs))) {
        try {
          this.probe.signal(pid, "SIGTERM")
        } catch {
          // 已退出
        }
        if (!(await this.waitForExit(pid, 1000))) {
          try {
            this.probe.signal(pid, "SIGKILL")
          } catch {
            // 已退出
          }
          await this.waitForExit(pid, this.opts.stopGraceMs)
        }
      }
    }
  }

  private async waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = this.now() + timeoutMs
    while (this.now() < deadline) {
      if (!this.probe.alive(pid)) return true
      await this.probe.sleep(50)
    }
    return !this.probe.alive(pid)
  }

  // ---- 空闲回收 ----

  /** 空闲 = 无运行中会话 且 无挂起未应答权限请求（P0-2 实证约束）
   * 且 非后台运行中（multi-session-parallel T2 第三判据，防 3h53m 误杀回归）
   * 且 非排队中（任务 7 第四判据，排队工作永不因空闲被杀）。
   * 前两判据任一非空即忙短路（现状保持）；后台/排队探测仅在前两者空时才查
   * ——后台探测有 mtime/size 指纹缓存摊销，常态零额外磁盘读。 */
  private isIdle(engine: ProjectEngine): boolean {
    if (engine.runningSessions.size > 0 || engine.pendingPermissions.size > 0) return false
    if (this.queuedWork(engine)) return false
    return !this.backgroundRunning(engine)
  }

  /** 探活窗档忙判定（任务 7 双门的第二门）：点亮（reportSessionActive 的 open
   *  收录）不构成忙——t6 扇出后纯看引擎恒有点亮项，点亮计忙会让探活窗永不触发
   *  （GAP-5 病灶本体）；真实回合（agent_start 派生 agentRunning）/待答权限/
   *  后台/排队四判据仍全防误杀。真实回合另有 wire 流式帧刷新活动钟双保险
   *  （静默门先挡，本门复验）。 */
  private isIdleForActivityWindow(engine: ProjectEngine): boolean {
    if (engine.agentRunning.size > 0 || engine.pendingPermissions.size > 0) return false
    if (this.queuedWork(engine)) return false
    return !this.backgroundRunning(engine)
  }

  /** 排队豁免注入的有界调用（同 backgroundRunning 约定）：回调异常按 false（无
   *  排队）降级，不让注入方 bug 炸进状态机共用调用链。 */
  private queuedWork(engine: ProjectEngine): boolean {
    try {
      return this.opts.sessionQueuedWork?.(engine.sessionPath) ?? false
    } catch {
      return false
    }
  }

  /** 本引擎当前回收档（任务 7 双档）：探活窗档（未发过消息且窗开）或正常档
   *  （idleTimeoutMs 梯子，现状行为）。返回该档窗口、engine_reclaimed reason
   *  与忙判定。markUserActivity 翻档后必经 rescheduleIdleCheck 重排，不会出现
   *  档位与挂起定时器错位。 */
  private reclaimTier(engine: ProjectEngine): {
    windowMs: number
    reason: "activity_window" | "idle_timeout"
    idle: boolean
  } {
    if (this.opts.activityWindowMs > 0 && !engine.userPrompted) {
      return {
        windowMs: this.opts.activityWindowMs,
        reason: "activity_window",
        idle: this.isIdleForActivityWindow(engine),
      }
    }
    return { windowMs: this.opts.idleTimeoutMs, reason: "idle_timeout", idle: this.isIdle(engine) }
  }

  /** 注入探针的有界调用：回调异常按 false（无后台任务）降级——等价 T1 现行为，
   * 不让注入方 bug 炸进状态机共用调用链（trackWireEvent/reportX 均经 isIdle）。
   * 宁可漏判忙（探针坏了退回旧行为）也不崩管理器。 */
  private backgroundRunning(engine: ProjectEngine): boolean {
    try {
      return this.opts.sessionBackgroundRunning?.(engine.sessionPath) ?? false
    } catch {
      return false
    }
  }

  private rescheduleIdleCheck(engine: ProjectEngine): void {
    if (engine.idleTimer) {
      clearTimeout(engine.idleTimer)
      engine.idleTimer = null
    }
    if (engine.state !== "ready") return
    if (this.opts.idleTimeoutMs <= 0) return // "never" 总逃生口：两档全部停摆（含探活窗）
    const tier = this.reclaimTier(engine)
    if (!tier.idle) return
    if (tier.windowMs <= 0) return
    const elapsed = this.now() - engine.lastActivityAt
    const remaining = Math.max(tier.windowMs - elapsed, 0)
    engine.idleTimer = setTimeout(() => {
      engine.idleTimer = null
      if (engine.state !== "ready") return
      // 到点复评：档位与忙判定以触发时刻为准（后台/排队翻忙无 wire 事件可依，靠
      // 这里复验拦下）；复评非忙但时钟未到阈值则重排不丢弃，见 task-2b 竞态实证
      const nowTier = this.reclaimTier(engine)
      if (!nowTier.idle) return
      if (this.now() - engine.lastActivityAt < nowTier.windowMs) {
        this.rescheduleIdleCheck(engine)
        return
      }
      this.emit({ type: "engine_reclaimed", projectPath: engine.projectPath, sessionPath: engine.sessionPath, reason: nowTier.reason })
      void this.stop(engine.sessionPath).catch(() => {})
    }, remaining)
  }

  // ---- 活动上报（adapter 集成面；事件流跟踪为兜底，以下 API 为显式修正口）----

  /** adapter open 会话后上报（显式口径优先于事件流推断）。按引擎键（sessionPath）。 */
  reportSessionActive(sessionPath: string, sessionId: string): void {
    const engine = this.engines.get(sessionPath)
    if (!engine) return
    engine.runningSessions.add(sessionId)
    engine.lastActivityAt = this.now()
    this.rescheduleIdleCheck(engine)
  }

  /** adapter close 会话后上报。 */
  reportSessionClosed(sessionPath: string, sessionId: string): void {
    const engine = this.engines.get(sessionPath)
    if (!engine) return
    engine.runningSessions.delete(sessionId)
    engine.agentRunning.delete(sessionId) // 会话已关：该会话不可能仍有运行回合，防点亮/回合标记残留卡忙
    engine.lastActivityAt = this.now()
    this.rescheduleIdleCheck(engine)
  }

  /** 用户消息回执成功上报（任务 7，ProjectRuntime.prompt 成功点钩子）：引擎转
   *  正常档（idleTimeoutMs 梯子，不再受探活窗约束）并刷新活动时钟。本进程生命
   *  周期内单向不回退；换代重拉自然归零回探活窗档。 */
  markUserActivity(sessionPath: string): void {
    const engine = this.engines.get(sessionPath)
    if (!engine) return
    engine.userPrompted = true
    engine.lastActivityAt = this.now()
    this.rescheduleIdleCheck(engine)
  }

  /** adapter 应答权限请求后上报（应答 wire 上无事件回声，必须显式上报解除忙）。 */
  reportPermissionAnswered(sessionPath: string, uiRequestId: string): void {
    const engine = this.engines.get(sessionPath)
    if (!engine) return
    engine.pendingPermissions.delete(uiRequestId)
    engine.lastActivityAt = this.now()
    this.rescheduleIdleCheck(engine)
  }

  // ---- wire 事件跟踪（事件流兜底口径）----

  private trackWireEvent(engine: ProjectEngine, event: RpcClientEvent): void {
    engine.lastActivityAt = this.now()
    const anyE = event as { type?: string; sessionId?: string; method?: string; id?: string }
    switch (anyE.type) {
      case "agent_start":
        if (anyE.sessionId) {
          engine.runningSessions.add(anyE.sessionId)
          engine.agentRunning.add(anyE.sessionId)
        }
        break
      case "agent_end":
      case "agent_settled":
      case "session_closed":
        if (anyE.sessionId) {
          engine.runningSessions.delete(anyE.sessionId)
          engine.agentRunning.delete(anyE.sessionId)
        }
        break
      case "extension_ui_request":
        if (anyE.method && DIALOG_UI_METHODS.has(anyE.method) && typeof anyE.id === "string") {
          engine.pendingPermissions.add(anyE.id)
        }
        break
      case "question_resolved":
        // 引擎侧落定（超时/取消/异端应答）：清忙记账，防止挂死空闲回收判定
        if (typeof anyE.id === "string") engine.pendingPermissions.delete(anyE.id)
        break
    }
    this.emit({ type: "engine_event", projectPath: engine.projectPath, sessionPath: engine.sessionPath, event })
    this.rescheduleIdleCheck(engine)
  }

  // ---- 孤儿清扫 ----

  /** server 启动时调用：清上次遗留的引擎子进程。projectPaths 缺省时只清登记表记录。 */
  async reapOrphans(projectPaths?: string[]): Promise<OrphanReapResult> {
    let engineCliPath: string | undefined
    try {
      engineCliPath = resolveEnginePaths().cliPath
    } catch {
      // 依赖未安装等场景：判定 1 降级为 PID+cwd 双因子，判定 2 跳过
    }
    const currentPids = [...this.engines.values()]
      .map((e) => e.pid)
      .filter((p): p is number => p !== undefined)
    return reapOrphanEngines({
      probe: this.probe,
      registry: this.registry,
      managedProjectPaths: projectPaths,
      engineCliPath,
      currentPids,
      graceMs: this.opts.stopGraceMs,
    })
  }

  // ---- 内部工具 ----

  private clearTimers(engine: ProjectEngine): void {
    if (engine.idleTimer) {
      clearTimeout(engine.idleTimer)
      engine.idleTimer = null
    }
    if (engine.backoffTimer) {
      clearTimeout(engine.backoffTimer)
      engine.backoffTimer = null
    }
    this.stopSupervisor(engine)
  }

  private transition(engine: ProjectEngine, to: EngineState): void {
    if (engine.state === to) return
    const from = engine.state
    engine.state = to
    // 启动计时锚点（任务 1 指标面）：每次进入 starting 刷新（换代重拉同锚重计）
    if (to === "starting") engine.startingAt = this.now()
    this.emit({ type: "state_changed", projectPath: engine.projectPath, sessionPath: engine.sessionPath, from, to })
  }

  private snapshot(engine: ProjectEngine): EngineStatusSnapshot {
    return {
      projectPath: engine.projectPath,
      sessionPath: engine.sessionPath,
      state: engine.state,
      pid: engine.pid,
      consecutiveRestarts: engine.consecutiveRestarts,
      restartCount: engine.restartCount,
      lastError: engine.lastError,
      startedAt: engine.startedAt,
      lastStartupMs: engine.lastStartupMs,
      startingAt: engine.startingAt,
      lastActivityAt: engine.lastActivityAt,
      runningSessions: [...engine.runningSessions],
      pendingPermissions: [...engine.pendingPermissions],
    }
  }
}
