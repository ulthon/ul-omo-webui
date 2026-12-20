/**
 * SenpiAdapter —— EngineAdapter 的官方 RpcClient 实现（首选引擎）。
 *
 * spawn 规范（实证，逐条遵守；docs/verification/01/03/04）：
 * - cliPath 用引擎 cli 本体：realpath(<repo>/node_modules/.bun/omo-ai@5.1.0/node_modules/
 *   @code-yeongyu/senpi/dist/bundle/cli.js)。禁止 omo.js 包装器（re-exec 换 PID）；
 *   禁止直解析根级 2026.10.10（bun isolated 布局下官配对在 .bun 旁路目录）。
 * - 参数：--extension <repo>/server/node_modules/omo-ai/plugin --mode rpc --multi-session
 *   （--mode rpc 由 RpcClient 自附；classic 模式 open_session 报 multi_session_disabled）。
 * - env：OMO_CODING_AGENT_DIR 与 SENPI_CODING_AGENT_DIR 同值、OMO_NATIVE=1；HOME 继承宿主
 *   （RpcClient 以 {...process.env, ...env} 合并，不传 HOME 即继承）。
 * - cwd=项目目录（决定会话库落点：<agentDir>/sessions/<cwd 编码>/）。
 * - 就绪时序：冷启动可超单请求 30s deadline——先轮询 get_protocol_info 成功再 open_session
 *   （docs/verification/03 坑 1；超时只 reject pending，进程仍可用）。
 *
 * 会话模型（docs/verification/01 结论 4 / 05 P2-11）：单连接同一时刻驾驶一个活跃会话。
 * 引擎侧排他语义（senpi 2026.11.6-2 起）：同一会话被另一活进程打开时引擎拒绝第二写者
 * （CLI 无终端形态 exit 76），且 stop 后引擎 park 保留会话（不即时关闭）——残留进程
 * 重开冲突由上层 isSessionReopenableError 归类处理。
 */
import { spawnSync } from "node:child_process"
import { existsSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { isCompiledBinary, releaseRoot } from "../runtime-paths"
import { resolveEnginePaths } from "../engine/process-manager"
import { RPC_CLIENT_CAPABILITIES_ENV, RPC_CLIENT_CAPABILITY_LIST } from "../engine/rpc-capabilities"
import { ApiError } from "../api/http"
import { RpcClient } from "@code-yeongyu/senpi"
import {
  EngineAdapterError,
  type EngineAdapter,
  type EngineActiveSession,
  type EngineAssistantEditInput,
  type EngineAssistantEditResult,
  type EngineCapabilities,
  type EngineCommandInfo,
  type EngineCompactResult,
  type EngineEntry,
  type EngineEvent,
  type EngineEventSubscription,
  type EngineMessagesPage,
  type EngineModelInfo,
  type EngineNavigateTreeInput,
  type EngineNavigateTreeResult,
  type EngineOpenSessionOptions,
  type EngineOpenSessionResult,
  type EnginePermissionReply,
  type EnginePromptInput,
  type EngineQueueSnapshot,
  type EngineQuestionFrame,
  type EngineSessionSummary,
  type EngineThinkingLevel,
  type EngineTodoState,
  type EngineTreeNode,
  type EngineUsageStats,
} from "./engine-adapter"
import { log } from "../obs/logger"
import { listSessionSummaries, type SessionSummaryRow } from "./session-summary"
import { readEntriesBefore, readTailEntries } from "./session-file"

/** 宿主仓库根（源码形态 server/src/adapter -> 上三级，realpath 解析符号链接）；
 * 编译形态 = 可执行文件所在目录（发行包根）。 */
const REPO_ROOT = releaseRoot()

export interface SenpiAdapterOptions {
  /** 引擎服务的项目目录（spawn cwd） */
  projectDir: string
  /** OMO_CODING_AGENT_DIR / SENPI_CODING_AGENT_DIR（实证规范：两 env 同值） */
  agentDir: string
  provider?: string
  modelId?: string
  /** 引擎 cli 本体路径覆盖；默认按 .bun 旁路布局解析官配对 */
  engineCliPath?: string
  /** omo 扩展插件目录覆盖 */
  pluginDir?: string
  /** omo-ai 精确版本（.bun 目录名用），默认 5.1.0（package.json 锁定版） */
  omoAiVersion?: string
  /** 就绪探测参数覆盖（单测用；默认 15 次 x 2s，实证冷启动可超 30s） */
  readyProbeMax?: number
  readyProbeIntervalMs?: number
  /** 测试缝隙：替换 RpcClient 构造（单测用 fixture mock，零 token） */
  clientFactory?: (options: RpcClientOptions) => SenpiRpcClient
}

/** RpcClientOptions 的结构子集（避免测试环境拉完整类型） */
export interface RpcClientOptions {
  cliPath?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  provider?: string
  model?: string
}

/**
 * 适配器用到的 RpcClient 方法面（结构类型：官方 RpcClient 天然满足）。
 * 单 RpcClient 同一时刻只驾驶一个活跃会话——这是引擎协议约束（verification/01 结论 4），
 * SenpiAdapter 的活跃会话语义（openSession 切换、其余方法作用于当前活跃）由此而来。
 */
export interface SenpiRpcClient {
  start(): Promise<void>
  stop(): Promise<void>
  setClientInfo(width: number, capabilities?: string[]): Promise<void>
  openSession(options: {
    sessionPath?: string
    provider?: string
    modelId?: string
    thinkingLevel?: string
    permissionPreset?: string
  }): Promise<{ sessionId: string; state: { sessionId?: string; sessionFile?: string; [k: string]: unknown }; attached?: boolean }>
  closeSession(sessionId?: string): Promise<void>
  listSessions(): Promise<Array<Record<string, unknown>>>
  /** 分页读取（引擎原生页读，官方 rpc-client.d.ts:521-534 同签名）：page 传 maxBytes/limit
   *  时引擎按页返回，hasMore/nextSince 供续页；不传 page 为旧整读语义（历史过大报
   *  response_too_large）。无页参数调用方行为不变。 */
  getEntries(
    since?: string,
    page?: { limit?: number; maxBytes?: number },
  ): Promise<{ entries: EngineEntry[]; leafId: string | null; hasMore?: boolean; nextSince?: string }>
  /** 从指定条目 fork 新会话（verification/05 P1-1 实证可用；"before" 仅接受 user 消息条目） */
  fork(entryId: string, options?: { position?: "before" | "at" }): Promise<{ text: string; cancelled: boolean }>
  prompt(
    message: string,
    options?: {
      thinkingLevel?: string
      images?: EnginePromptInput["images"]
      /** 回合中排队语义（docs08-r4 任务 11）：steer/followUp，引擎回合中接受并回 "queued" */
      streamingBehavior?: "steer" | "followUp"
    },
  ): Promise<unknown>
  abort(): Promise<void>
  /** 队列协议面（spike 实证生产运行时全 75 方法含此三项；无单条撤单，clearQueue 整队清空并返回被撤项） */
  clearQueue(options?: { abortWillFollow?: boolean }): Promise<unknown>
  getSteeringMessages(): Promise<string[]>
  getFollowUpMessages(): Promise<string[]>
  onEvent(listener: (event: EngineEvent) => void): () => void
  sendExtensionUIResponse(response: Record<string, unknown>): Promise<void>
  /** 会话状态快照（get_state；pendingQuestions 为未决提问数组，q1 提问卡片对账源） */
  getState(): Promise<Record<string, unknown>>
  /** 手动压缩会话上下文（协议面 compact；官方 RpcClient.compact 类型化方法，
   *  docs08-r5 任务 8 spike 实证） */
  compact(): Promise<unknown>
  getAvailableModels(): Promise<Array<Record<string, unknown>>>
  getAvailableThinkingLevels(): Promise<string[]>
  /** 斜杠命令面（get_commands，宿主 RpcClient 已解包 data.commands；需活跃会话） */
  getCommands(): Promise<Array<Record<string, unknown>>>
  getSessionStats(): Promise<Record<string, unknown>>
  getMedia(toolCallId: string, contentIndex: number): Promise<{ type: "image"; data: string; mimeType: string }>
  /** 树导航（navigate_tree）：entryId/targetId 寻址引擎核心等价（connection-handler
   *  折叠为同一目标 id），宿主统一以 targetId 形态发帧；回包为原始结果形态
   *  （cancelled/editorText/aborted/summaryEntry + handler 补充的 leafId） */
  navigateTree(targetId: string, options?: {
    intent?: "select" | "resume"
    expectedLeafId?: string
  }): Promise<{
    cancelled: boolean
    leafId: string | null
    editorText?: string
    aborted?: boolean
    summaryEntry?: { id?: unknown; [k: string]: unknown } | null
  }>
  /** 会话树全量读取（get_tree）：节点为 SessionTreeNode 递归结构原样 */
  getTree(): Promise<{ tree: EngineTreeNode[]; leafId: string | null }>
  /** 编辑 assistant 回复（edit_assistant_message）：改写副本成新叶，不自动续跑 */
  editAssistantMessage(entryId: string, text: string, options?: {
    expectedLeafId?: string
  }): Promise<{
    outcome: "edited" | "unchanged" | "cancelled"
    entry?: unknown
    leafId: string | null
    aborted?: boolean
    summaryEntryId?: string
  }>
  /** 从当前叶无新 prompt 续跑（continue_from_leaf；引擎帧尚无 expectedLeafId 字段，
   *  参数透传至客户端面，引擎支持后零改动启用） */
  continueFromLeaf(options?: { expectedLeafId?: string }): Promise<void>
}

/** 官配引擎 cli 解析：统一委托 process-manager 的三形态解析
 * （npm 安装 require.resolve 首选 / .bun 旁路 / 嵌套布局候选，详见其注释）。
 * 参数保留仅为兼容旧签名，实际忽略——官配对由解析顺序保证。 */
export function resolveEngineCliPath(_omoAiVersion = "5.1.0"): string {
  return resolveEnginePaths().cliPath
}

/** omo 扩展插件目录：同 resolveEngineCliPath，随引擎路径一并解析 */
export function resolvePluginDir(): string {
  return resolveEnginePaths().pluginDir
}

/** cwd -> 会话库目录编码（verification/04 实测：去前导 /，/ 换 -，包 --...--） */
export function encodeCwdToSessionDirName(cwd: string): string {
  return `--${cwd.replace(/^\//, "").replaceAll("/", "-")}--`
}

/** 会话行 -> 会话摘要（字段如实映射；parentSessionPath 仅 fork 场景有值） */
export function mapSessionSummary(row: SessionSummaryRow): EngineSessionSummary {
  const s: EngineSessionSummary = {
    path: row.path,
    id: row.id,
    cwd: row.cwd,
    created: row.created instanceof Date ? row.created.toISOString() : String(row.created),
    modified: row.modified instanceof Date ? row.modified.toISOString() : String(row.modified),
    messageCount: row.messageCount,
    firstMessage: row.firstMessage,
  }
  if (row.name !== undefined) s.name = row.name
  // 文件头原样透传（SDK 类型标 string；非字符串的畸形文件头此前也是这样流到调用方）
  if (row.parentSessionPath !== undefined) s.parentSessionPath = row.parentSessionPath as string
  return s
}

/** senpi.todo-state custom entry -> todo 状态（verification/05 P1-2；schema v2 phases/tasks） */
export function parseTodoState(entry: EngineEntry | undefined): EngineTodoState | null {
  if (!entry) return null
  const data = entry.data as { phases?: unknown } | undefined
  const phases = data?.phases
  if (!Array.isArray(phases)) return null
  return {
    phases: phases.map((p) => {
      const phase = p as { name?: unknown; tasks?: unknown }
      return {
        name: String(phase.name ?? ""),
        tasks: Array.isArray(phase.tasks)
          ? phase.tasks.map((t) => {
              const task = t as { content?: unknown; status?: unknown }
              return { content: String(task.content ?? ""), status: task.status as EngineTodoState["phases"][number]["tasks"][number]["status"] }
            })
          : [],
      }
    }),
  }
}

/** getSessionStats -> usage 统计（verification/05 P1-4：状态条数据源） */
export function mapUsageStats(raw: Record<string, unknown>): EngineUsageStats {
  const tokens = (raw.tokens ?? {}) as Record<string, number>
  const contextUsage = raw.contextUsage as { tokens?: number; contextWindow?: number; percent?: number } | undefined
  const stats: EngineUsageStats = {
    sessionId: String(raw.sessionId ?? ""),
    sessionFile: typeof raw.sessionFile === "string" ? raw.sessionFile : undefined,
    userMessages: Number(raw.userMessages ?? 0),
    assistantMessages: Number(raw.assistantMessages ?? 0),
    toolCalls: Number(raw.toolCalls ?? 0),
    toolResults: Number(raw.toolResults ?? 0),
    totalMessages: Number(raw.totalMessages ?? 0),
    tokens: {
      input: Number(tokens.input ?? 0),
      output: Number(tokens.output ?? 0),
      cacheRead: Number(tokens.cacheRead ?? 0),
      cacheWrite: Number(tokens.cacheWrite ?? 0),
      total: Number(tokens.total ?? 0),
    },
    cost: Number(raw.cost ?? 0),
  }
  if (contextUsage && typeof contextUsage.tokens === "number") {
    stats.contextUsage = {
      tokens: contextUsage.tokens,
      contextWindow: Number(contextUsage.contextWindow ?? 0),
      percent: Number(contextUsage.percent ?? 0),
    }
  }
  return stats
}

/** 模型行 -> 模型信息（get_available_models；额外字段不透传，形态见 verification/05 P1-5） */
export function mapModelInfo(raw: Record<string, unknown>): EngineModelInfo {
  const info: EngineModelInfo = { provider: String(raw.provider ?? ""), id: String(raw.id ?? "") }
  if (typeof raw.contextWindow === "number") info.contextWindow = raw.contextWindow
  if (typeof raw.reasoning === "boolean") info.reasoning = raw.reasoning
  if (Array.isArray(raw.supportedThinkingLevels)) info.supportedThinkingLevels = raw.supportedThinkingLevels.map(String)
  return info
}

/** get_commands 行 -> 斜杠命令行（docs/verification/06 实测字段面：name/description/
 * source/syntax/sourceInfo；下拉只需要 name/description/source 三元组，其余不透传） */
export function mapCommandInfo(raw: Record<string, unknown>): EngineCommandInfo | null {
  const name = String(raw.name ?? "")
  if (!name) return null
  const info: EngineCommandInfo = { name, source: String(raw.source ?? "") }
  if (typeof raw.description === "string" && raw.description) info.description = raw.description
  return info
}

/** 引擎 CompactionResult -> 压缩结果（字段面 spike 实证：summary/firstKeptEntryId/
 *  tokensBefore/estimatedTokensAfter?/usage?/details?；后两者宿主不透传） */
export function mapCompactResult(raw: unknown): EngineCompactResult {
  const r = (raw ?? {}) as Record<string, unknown>
  const result: EngineCompactResult = {
    summary: String(r.summary ?? ""),
    firstKeptEntryId: String(r.firstKeptEntryId ?? ""),
    tokensBefore: Number(r.tokensBefore ?? 0),
  }
  if (typeof r.estimatedTokensAfter === "number") result.estimatedTokensAfter = r.estimatedTokensAfter
  return result
}

/** 权限应答帧（verification/02：{type:"extension_ui_response", id, value|confirmed}，取消 {cancelled:true}） */
export function buildPermissionResponse(requestId: string, reply: EnginePermissionReply): Record<string, unknown> {
  return { type: "extension_ui_response", id: requestId, ...reply }
}

/** 队列快照归一：引擎回执字段从宽甄别（string[] 与 ordered 项三字段），异常形态容错为空 */
export function normalizeQueueSnapshot(raw: unknown): EngineQueueSnapshot {
  const r = (raw ?? {}) as Record<string, unknown>
  const stringArray = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [])
  const ordered = Array.isArray(r.ordered)
    ? r.ordered
        .map((item) => item as Record<string, unknown>)
        .filter(
          (item): item is { text: string; mode: string; enqueueOrder: number } =>
            typeof item.text === "string" && typeof item.mode === "string" && typeof item.enqueueOrder === "number",
        )
        .map((item) => ({ text: item.text, mode: item.mode, enqueueOrder: item.enqueueOrder }))
    : []
  return { steering: stringArray(r.steering), followUp: stringArray(r.followUp), ordered }
}

/** 就绪轮询与握手参数 */
const READY_PROBE_INTERVAL_MS = 2000
const READY_PROBE_MAX = 15
const START_TIMEOUT_MS = 60000
const OPEN_TIMEOUT_MS = 60000
/** messages() 引擎原生分页单页字节上限：对齐引擎默认页 8MiB（get-entries-page.js DEFAULT_ENTRY_PAGE_BYTES） */
const MESSAGE_PAGE_MAX_BYTES = 8 * 1024 * 1024
/** 轻量取叶（leafSince）的单页上限：只要 leafId，1 条也用不了这么多 */
const LEAF_PROBE_MAX_BYTES = 64 * 1024
/** messages() 分页循环总预算 24MB（=3 页封顶）：引擎 nextSince 异常（无限续页）时按已收字节截停，防死循环 */
const MESSAGE_PAGE_WALK_BUDGET_BYTES = 24 * 1024 * 1024
/** 重开撞 session_path_in_use 的有界退避档位（任务 10，t9 诊断）：引擎 registry 的
 *  closing 条目对同路径 attach 即拒（无等待语义；t9 实录 7-20ms 快拒，2026-11-06
 *  全天 44 次重开撞路落裸 500）——退避吸收的是这个宿主内快排空窗：首撞后
 *  250ms→500ms→1s 三档重试（至多 4 次 open，覆盖 ~1.75s）。t9 诊断的最坏 ~100s
 *  close-grace 窗（SENPI_RPC_CLOSE_GRACE_MS 语义）不是退避要吸收的：长尾持久占位
 *  在退避耗尽后映射 503 session_reopen_failed，客户端显净错，下一次用户动作净重试。 */
const REOPEN_BACKOFF_DELAYS_MS = [250, 500, 1000]

/** 引擎拒答（响应超限）判据：RpcCommandError.errorCode 精确等值（鸭子形态兼容网关普通对象），不做子串宽匹配 */
function isResponseTooLargeError(err: unknown): boolean {
  const e = err as { message?: unknown; errorCode?: unknown; code?: unknown } | null | undefined
  const hit = (v: unknown): boolean => typeof v === "string" && v === "response_too_large"
  if (!e || typeof e !== "object") return typeof err === "string" ? hit(err) : false
  return [e.message, e.errorCode, e.code].some(hit)
}

/** 精确匹配引擎 session_path_in_use（RpcSessionRegistryError("session_path_in_use")
 *  经 stdio 反序列化 message 同名；session-worker-credit 亦抛同名 Error）：三字段
 *  精确等值鸭子判定（与 isSessionReopenableError 同款纪律，禁 includes 子串宽匹配）。
 *  仅作重开路径有界退避的触发判据，不进三码可重开集（盲重试 op 会活锁，t9 裁定排除）。 */
function isSessionPathInUseError(err: unknown): boolean {
  const e = err as { message?: unknown; errorCode?: unknown; code?: unknown } | null | undefined
  const hit = (v: unknown): boolean => typeof v === "string" && v === "session_path_in_use"
  if (!e || typeof e !== "object") return typeof err === "string" ? hit(err) : false
  return [e.message, e.errorCode, e.code].some(hit)
}

/** 可重开兜底判据（2026-11-06 扩）：unknown_session（引擎重启后残留旧绑定）
 *  或 session_closing（引擎侧 session worker 单条输出超 16MB 硬限被隔离，
 *  深查 st_01a1ae48 实证 session_worker_output_limit——隔离后该会话非白名单
 *  命令全部报 session_closing；重开 = 换新 worker 恢复会话，落盘 jsonl 不受损）；
 *  no_active_session（绑定丢失，prompt 撞 requireActive）。鸭子判定：网关/线程层
 *  可能抛非 Error 实例的普通对象（01:13:04 实录 15ms 直 5xx），instanceof 门会静默
 *  绕过兕底——只看 message/errorCode/code 三字段内容，三码集全等精确匹配
 *  （禁 includes 子串宽匹配）。导出供 engine-runtime runTraced/switchModel 同口径复用。 */
export function isSessionReopenableError(err: unknown): boolean {
  const e = err as { message?: unknown; errorCode?: unknown; code?: unknown } | null | undefined
  const reopenable = new Set(["unknown_session", "session_closing", "no_active_session"])
  const hit = (v: unknown): boolean => typeof v === "string" && reopenable.has(v)
  if (!e || typeof e !== "object") return typeof err === "string" ? hit(err) : false
  return [e.message, e.errorCode, e.code].some(hit)
}

/** prompt 等待超时族判定（session-polish 任务 1，2026-11-07 01:27 事故）：SDK
 *  RpcClient 请求期限（REQUEST_DEADLINE_MS 30s）到期抛 RpcRequestTimeoutError
 *  （message=\"Timeout waiting for response to prompt. Stderr: …\"）；排队 prompt
 *  停滞变体（promptStalledMessage：\"prompt was received by the host but not
 *  accepted within 5 minutes\"）同族。引擎随后可能迟到补跑——据此在 engine-runtime
 *  映射独立 ApiError 码 prompt_timeout（前端出「勿立即重发」文案）。
 *  鸭子判定（与 isSessionReopenableError 同款纪律，不 import SDK 内部类）：code/name
 *  二选一锚定 RpcRequestTimeoutError 身份，消息按前缀锚定 prompt 命令——期限消息
 *  携可变 Stderr 后缀无法全等；前缀锚定防 list_sessions 等兄弟命令超时误入 prompt 族。 */
export function isPromptWaitTimeoutError(err: unknown): boolean {
  const e = err as { name?: unknown; code?: unknown; message?: unknown } | null | undefined
  if (!e || typeof e !== "object") return false
  if (e.code !== "rpc_request_timeout" && e.name !== "RpcRequestTimeoutError") return false
  const m = typeof e.message === "string" ? e.message : ""
  return (
    m.startsWith("Timeout waiting for response to prompt") ||
    m.startsWith("prompt was received by the host but not accepted")
  )
}

/** 树变更类 RPC（navigate_tree/edit_assistant_message/continue_from_leaf）忙碌态归一：
 *  引擎对回合进行中的一切树变更抛 SessionStreamingError / ContinueFromLeafError
 *  （code="streaming"），RPC 面经 RpcCommandError.errorCode 到达；压缩/导航互斥
 *  （isCompacting）为无 errorCode 的普通 Error（message 锚定引擎原文前缀）。两者
 *  映射 ApiError(409, "already_processing")（与 fork/compact 路由层同款语义）；其余
 *  错误（stale_leaf/leaf_not_assistant 等业务码）原样上抛由上层映射。返回待抛出
 *  的错误对象（非忙碌态时原样返回 err）。errorCode/code 精确全等锚定（与
 *  isSessionReopenableError 同款纪律，禁子串宽匹配）。 */
function mapTreeBusyError(err: unknown): unknown {
  const e = err as { message?: unknown; errorCode?: unknown; code?: unknown } | null | undefined
  if (e && typeof e === "object") {
    if ([e.errorCode, e.code].some((v) => typeof v === "string" && v === "streaming")) {
      return new ApiError(409, "already_processing", "该会话回合进行中，树导航/编辑前请等待回合结束或中断")
    }
    if (typeof e.message === "string" && e.message.startsWith("Wait for the current compaction")) {
      return new ApiError(409, "already_processing", "该会话正在压缩或树导航中，请稍后再试")
    }
  }
  return err
}

export class SenpiAdapter implements EngineAdapter {
  readonly capabilities: EngineCapabilities = {
    // 实证：agent 枚举无协议面（docs/verification/05 P1-5）；UI 按 docs/01 预案降级
    agentsList: false,
    modelsList: true,
    todoState: true,
    usageStats: true,
    // get_media 协议面在（实例样本缺，失败按占位降级）
    imagePartRead: true,
    // 消息编辑（分支改写）支持；"编辑后重发"（edit+continue 两段链）已随实调结论翻转见 editResend
    messageEdit: true,
    // 会话树导航/树读取（navigate_tree/get_tree）：todo-1 实调结论前默认 true，FAIL 再翻转
    treeNavigation: true,
    // "编辑后重发"（edit_assistant_message + continue_from_leaf 两段链，F22/D12）——
    // todo-1 实调结论（.omo/evidence/ulw/session-branching/task-1-session-branching.md §5）
    // 已成立：edit 副本成新叶 + continue 从 assistant 叶真实 LLM 回合续跑成功（同会话同序
    // F12 CLI 官配组合流），旧注释依据（"continue_from_leaf 官配不支持 05 P1-6"）被推翻，翻转为 true
    editResend: true,
    // omo CLI --export 实证可用（05 P1-7）
    exportHtml: true,
  }

  private readonly options: SenpiAdapterOptions
  private client: SenpiRpcClient | null = null
  private active: EngineOpenSessionResult | null = null
  /** 最近一次成功 open 的 sessionPath（2026-11-06：no_active_session 兕底重开用，绑定丢失后仍可恢复） */
  private lastSessionPath: string | undefined = undefined
  private starting: Promise<void> | null = null
  /** 在途 open_session 合并（2026-11-06：并发开门竞态修复）：同 sessionPath 的并发
   *  调用共享同一次打开，等待结果而非被引擎 in-flight 保护拒绝成 500。 */
  private opening: { sessionPath: string | undefined; promise: Promise<EngineOpenSessionResult> } | null = null
  /** unknown_session 兜底的 in-flight 重开去重：并发失败共享同一次 open_session（防重开风暴） */
  private reopening: Promise<EngineOpenSessionResult> | null = null

  constructor(options: SenpiAdapterOptions) {
    if (!options.projectDir) throw new EngineAdapterError("bad_options", "projectDir 必填")
    if (!options.agentDir) throw new EngineAdapterError("bad_options", "agentDir 必填")
    this.options = options
  }

  private createClient(): SenpiRpcClient {
    const factory = this.options.clientFactory ?? ((o: RpcClientOptions) => new RpcClient(o) as unknown as SenpiRpcClient)
    const cliPath = this.options.engineCliPath ?? resolveEngineCliPath(this.options.omoAiVersion)
    const pluginDir = this.options.pluginDir ?? resolvePluginDir()
    return factory({
      cliPath,
      // --mode rpc 由 RpcClient 自附；多会话必须显式（classic 拒绝 open_session）
      args: ["--extension", pluginDir, "--multi-session"],
      cwd: this.options.projectDir,
      env: {
        OMO_CODING_AGENT_DIR: this.options.agentDir,
        SENPI_CODING_AGENT_DIR: this.options.agentDir,
        OMO_NATIVE: "1",
        // stdio 宿主的客户端能力通道：引擎 rpc-mode 启动读一次 env（逗号分隔），
        // set_client_info 对 stdio 连接是静默空操作，能力必须经 env 下发——
        // 常量单一来源 engine/rpc-capabilities.ts（与 process-manager 生产
        // spawn 路径共用，勿两处硬编码）。
        ...RPC_CLIENT_CAPABILITIES_ENV,
      },
      provider: this.options.provider,
      model: this.options.modelId,
    })
  }

  private rpc(): SenpiRpcClient {
    if (!this.client) throw new EngineAdapterError("not_started", "adapter 未 start()，引擎子进程不存在")
    return this.client
  }

  private requireActive(): EngineOpenSessionResult {
    if (!this.active) throw new EngineAdapterError("no_active_session", "无活跃会话：先 openSession()")
    return this.active
  }

  /** 采集增强批：引擎 RPC 观测（成功 debug / 失败 warn 带错误原文；级别走统一日志门控）。
 *  只包关键驾驶面（open_session/prompt/get_entries/abort），读面不包防噪声 */
  private async tracedRpc<T>(method: string, fn: () => Promise<T>): Promise<T> {
    const t0 = performance.now()
    try {
      const r = await fn()
      if (log.isDebugEnabled()) log.debug("rpc", "call", { method, ms: Math.round(performance.now() - t0) })
      return r
    } catch (err) {
      log.warn("rpc", "fail", {
        method,
        ms: Math.round(performance.now() - t0),
        msg: (err instanceof Error ? err.message : String(err)).slice(0, 200),
      })
      throw err
    }
  }

  /** 按当前活跃绑定的 sessionPath 重新 open_session 重建引擎侧绑定（路由 handle 会更新）。
   *  in-flight 去重：同 adapter 并发失败共享同一次重开，重开完成或失败后清槽。 */
  private reopenActiveSession(): Promise<EngineOpenSessionResult> {
    const sessionPath = this.active?.sessionPath ?? this.lastSessionPath
    if (!sessionPath) return Promise.reject(new EngineAdapterError("no_active_session", "无活跃会话且无历史路径可重开"))
    this.reopening ??= this.openSession({ sessionPath, permissionPreset: this.lastPermissionPreset }).finally(() => {
      this.reopening = null
    })
    return this.reopening
  }

  /** 引擎重启（watchdog 自退出后网关重拉）后 adapter 残留旧会话绑定，op 裸透
   *  unknown_session。兜底：捕获该错误 → 自动重开 → 原 op 恰好重试一次；重试仍失败或
   *  重开失败才按原行为抛出。只兜 unknown_session 与 session_closing（worker 隔离），不吞其它错误；重试不改变请求语义。
   *  全部会话 op 统一走此包装（不只 prompt）。 */
  private async rpcOp<T>(op: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } catch (err) {
      if (!isSessionReopenableError(err)) throw err
      const reason = err instanceof Error ? err.message : "unknown_session"
      log.warn("adapter", "会话可重开错误，自动重开并重试一次", { op, reason, sessionId: this.active?.sessionId ?? "" })
      try {
        await this.reopenActiveSession()
      } catch (reopenErr) {
        // 重开失败（如 session_path_in_use / open_failed）必落 warn 可观测，再原样上抛
        log.warn("adapter", "自动重开失败，按原错误路径上抛", {
          op,
          reason: reopenErr instanceof Error ? reopenErr.message : String(reopenErr),
          sessionId: this.active?.sessionId ?? "",
        })
        throw reopenErr
      }
      try {
        return await fn()
      } catch (retryErr) {
        // 重试再败必落 warn 可观测（重开未救回的形态），再原样上抛
        log.warn("adapter", "重开重试仍失败，按原错误路径上抛", {
          op,
          reason: retryErr instanceof Error ? retryErr.message : String(retryErr),
          sessionId: this.active?.sessionId ?? "",
        })
        throw retryErr
      }
    }
  }

  async start(): Promise<void> {
    if (this.client) return
    if (this.starting) return this.starting
    this.starting = (async () => {
      const client = this.createClient()
      await withTimeout(client.start(), START_TIMEOUT_MS, "引擎启动")
      // stdio 下不设置能力，仅宽度信令：set_client_info 的能力声明对 stdio 连接是
      // 静默空操作（connection-handler 按 currentConnection 路由，stdio 启动无连接
      // 句柄），能力实际经 spawn env SENPI_RPC_CLIENT_CAPABILITIES 下发（单一来源
      // engine/rpc-capabilities.ts）。宽度 80 对齐 CLI 终端列宽，供引擎渲染回退。
      await withTimeout(client.setClientInfo(80, [...RPC_CLIENT_CAPABILITY_LIST]), 20000, "set_client_info")
      // 冷启动就绪轮询（docs/verification/03 坑 1）：get_protocol_info 成功才算就绪
      // send 是 RpcClient 内部方法，spike 已实证此用法（verification/03）。
      const send = (client as unknown as { send: (m: unknown) => Promise<{ success: boolean }> }).send.bind(client)
      const maxProbes = this.options.readyProbeMax ?? READY_PROBE_MAX
      const interval = this.options.readyProbeIntervalMs ?? READY_PROBE_INTERVAL_MS
      for (let i = 1; i <= maxProbes; i++) {
        try {
          if ((await send({ type: "get_protocol_info" })).success) {
            this.client = client
            return
          }
        } catch {
          // 就绪探测超时只 reject 该次 pending，进程仍可用，继续轮询
        }
        await new Promise((r) => setTimeout(r, interval))
      }
      await client.stop().catch(() => undefined)
      throw new EngineAdapterError("engine_not_ready", `引擎就绪探测失败（${maxProbes} 次）`)
    })().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  async stop(): Promise<void> {
    const client = this.client
    this.client = null
    this.active = null
    if (client) await client.stop()
  }

  async sessionsList(projectDir: string): Promise<EngineSessionSummary[]> {
    // 必须显式传 sessionDir：不传按裸包默认 agentDir 解析，读不到 omo 品牌目录（05 P1-1）。
    // 2026-12-11 起不再调 SDK SessionManager.list：它只在大小与修改时间都没变时复用摘要，
    // 一变就整读整个会话文件（计划 webui-session-list-summary）；改用按字节增量的自有摘要。
    const sessionsDir = join(this.options.agentDir, "sessions", encodeCwdToSessionDirName(projectDir))
    const rows = await listSessionSummaries(projectDir, sessionsDir)
    return rows.map(mapSessionSummary)
  }

  async activeSessions(): Promise<EngineActiveSession[]> {
    const rows = await this.rpc().listSessions()
    return rows.map((r) => {
      const status = String(r.status ?? "closed") as EngineActiveSession["status"]
      const row: EngineActiveSession = {
        sessionId: String(r.sessionId ?? ""),
        cwd: String(r.cwd ?? ""),
        status,
      }
      if (typeof r.durableSessionId === "string") row.durableSessionId = r.durableSessionId
      if (typeof r.sessionPath === "string") row.sessionPath = r.sessionPath
      if (typeof r.name === "string") row.name = r.name
      if (typeof r.kind === "string") row.kind = r.kind
      if (typeof r.attachments === "number") row.attachments = r.attachments
      return row
    })
  }

  async openSession(options: EngineOpenSessionOptions): Promise<EngineOpenSessionResult> {
    // 同会话并发开门：共享在途 promise（02:37:28 实录：会话页四路拉取并发 open_session，
    // 后到者被引擎「already in flight」拒成 500）；不同会话则排队等当前完成后另开。
    if (this.opening && this.opening.sessionPath === options.sessionPath) {
      return this.opening.promise
    }
    if (this.opening) {
      await this.opening.promise.catch(() => undefined)
    }
    const promise = this.doOpenSession(options)
    this.opening = { sessionPath: options.sessionPath, promise }
    try {
      return await promise
    } finally {
      if (this.opening?.promise === promise) this.opening = null
    }
  }

  /** 首次显式 open_session 携带的权限预设（client 来源命名模式）：adapter 内部兑底重开时
   *  原样重发，保证重开后的会话仍带命名模式（子代继承链不断）。 */
  private lastPermissionPreset: string | undefined

  private async doOpenSession(options: EngineOpenSessionOptions): Promise<EngineOpenSessionResult> {
    const client = this.rpc()
    this.lastPermissionPreset = options.permissionPreset
    // session_path_in_use 有界退避（任务 10）：仅「本 adapter 曾绑定过同一路径」的重开
    // 面生效（rpcOp 兜底重开与 runTraced forceOpen 重开都汇到此处）；首开（新路径/
    // 新 adapter）不退避行为不变——不碰上层 openLane 单车道（t6 范围）
    const isReopen =
      options.sessionPath !== undefined &&
      (this.active?.sessionPath === options.sessionPath || this.lastSessionPath === options.sessionPath)
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.tracedRpc("open_session", () =>
          withTimeout(
            client.openSession({
              sessionPath: options.sessionPath,
              provider: options.provider ?? this.options.provider,
              modelId: options.modelId ?? this.options.modelId,
              thinkingLevel: options.thinkingLevel,
              permissionPreset: options.permissionPreset,
            }),
            OPEN_TIMEOUT_MS,
            "open_session",
          ),
        )
        // open_session 返回的 sessionId 是 routing handle；durable id 在 state.sessionId（verification/01 结论 2）
        const sessionId = String(res.state?.sessionId ?? "")
        const sessionPath = String(res.state?.sessionFile ?? "")
        if (!sessionId || !sessionPath) {
          throw new EngineAdapterError("open_failed", `open_session 响应缺 state.sessionId/sessionFile: ${JSON.stringify(res).slice(0, 200)}`)
        }
        this.active = { sessionId, sessionPath, routingId: res.sessionId }
        this.lastSessionPath = sessionPath
        return this.active
      } catch (err) {
        if (!isReopen || !isSessionPathInUseError(err)) throw err
        if (attempt >= REOPEN_BACKOFF_DELAYS_MS.length) {
          // 退避耗尽 = 持久占位（引擎 close-grace 长尾/跨代清理）：映射结构化 503
          // （对齐 t1 switchModel 路径的 session_reopen_failed 映射语义），不再放大成裸 500
          log.warn("adapter", "重开退避耗尽仍撞 session_path_in_use，映射 503 session_reopen_failed", {
            sessionPath: options.sessionPath ?? "",
            opens: attempt + 1,
            sessionId: this.active?.sessionId ?? "",
          })
          throw new ApiError(
            503,
            "session_reopen_failed",
            `会话重开失败（session_path_in_use 已退避 ${REOPEN_BACKOFF_DELAYS_MS.length} 次仍被占用），请稍后重试或重启引擎`,
          )
        }
        const delayMs = REOPEN_BACKOFF_DELAYS_MS[attempt]!
        log.warn("adapter", "重开撞 session_path_in_use，有界退避后重试", {
          sessionPath: options.sessionPath ?? "",
          retry: attempt + 1,
          delayMs,
          sessionId: this.active?.sessionId ?? "",
        })
        await new Promise((r) => setTimeout(r, delayMs))
      }
    }
  }

  getActiveSession(): EngineOpenSessionResult | null {
    return this.active
  }

  async closeSession(): Promise<void> {
    this.requireActive()
    // 2026-11-06 排查插针：会话中断归因（UI 侧 vs 引擎侧）——每次引擎侧会话关闭必须在 journal 可见
    log.info("adapter", "close_session", { sessionId: this.active?.sessionId ?? "" })
    await this.rpc().closeSession()
    this.active = null
  }

  async messages(cursor?: string): Promise<EngineMessagesPage> {
    this.requireActive()
    try {
      return await this.readEntriesPaged(cursor, "get_entries")
    } catch (err) {
      // 引擎对未知 since 报 "Entry not found: <id>"——游标失效（如引擎重启后会话态
      // 重建/compaction）不再静默降级全量（降级路径正是历史上 16MB 隔离的真凶入口，
      // 任务 5 起删除）：上抛 cursor_invalid 由 REST 层映射 409，客户端按既有分层升级
      // full=1（web/src/lib/event-dispatch.ts refetchSession），全量校准由磁盘主读路径承担
      if (err instanceof Error && err.message.includes("Entry not found")) {
        throw new EngineAdapterError("cursor_invalid", "增量游标已失效（引擎不再认识该 since），请以 full=1 全量重取")
      }
      throw err
    }
  }

  /** 分页循环拼接（plan A-1）：每页 maxBytes 8MiB（引擎原生分页），hasMore=true 时以
   *  nextSince 续页直至读尽；总预算 24MB 与无进展双守卫防引擎异常（nextSince 原地踏步/
   *  空页续问）导致的死循环。预算/无进展截停时 cursor 回退为最后交付条目 id——leafId
   *  在截停语义下会跳过未交付区间，续读会丢数据；正常读尽保持 cursor=leafId 原语义。
   *  response_too_large（引擎拒答）转结构化 EngineAdapterError，REST 层不再落裸 internal 500。 */
  private async readEntriesPaged(startSince: string | undefined, op: string): Promise<EngineMessagesPage> {
    const entries: EngineEntry[] = []
    let since = startSince
    let leafId: string | null = null
    let hasMore = false
    let totalBytes = 0
    try {
      do {
        const page = await this.rpcOp(op, () => this.rpc().getEntries(since, { maxBytes: MESSAGE_PAGE_MAX_BYTES }))
        leafId = page.leafId
        hasMore = page.hasMore === true
        const next = page.nextSince
        if (hasMore && (next === undefined || next === since || page.entries.length === 0)) {
          // 无进展截停：原地踏步页与此前轮同查询同答，再拼接只会重复
          log.warn("adapter", "引擎分页无进展，按守卫截停", { op, since: since ?? "", nextSince: next ?? "", entries: page.entries.length })
          break
        }
        entries.push(...page.entries)
        totalBytes += Buffer.byteLength(JSON.stringify(page.entries))
        since = next
      } while (hasMore && totalBytes < MESSAGE_PAGE_WALK_BUDGET_BYTES)
    } catch (err) {
      if (isResponseTooLargeError(err)) {
        const detail = err instanceof Error ? err.message : String(err)
        throw new EngineAdapterError("response_too_large", `引擎拒答会话读取（响应超限）: ${detail.slice(0, 200)}`)
      }
      throw err
    }
    if (hasMore) {
      log.warn("adapter", "引擎分页达总预算截停", { op, since: startSince ?? "", entries: entries.length, totalBytes })
      return { entries, leafId, cursor: entries[entries.length - 1]?.id ?? leafId, hasMore: true, nextSince: since }
    }
    // getEntries(since) 游标语义（verification/01：since=leafId 时增量为 0 条）
    return { entries, leafId, cursor: leafId }
  }

  async prompt(input: EnginePromptInput): Promise<{ disposition: string }> {
    this.requireActive()
    // spike 铁律（task-2-spike (b)-8 实测）：排队 prompt 不得携带 thinkingLevel，
    // 引擎直接拒绝（"Cannot set thinkingLevel on a queued prompt…"）——边界处剥除
    const res = await this.rpcOp("prompt", () =>
      this.rpc().prompt(input.text, {
        thinkingLevel: input.streamingBehavior ? undefined : input.thinkingLevel,
        images: input.images,
        streamingBehavior: input.streamingBehavior,
      }),
    )
    // disposition="handled" 表示无回合（如 /命令），调用方不要等 agent_settled（verification/02 结论 4）；
    // disposition="queued" 表示回合中入队（streamingBehavior 生效），同一 run 尾才 settle
    return { disposition: String(res ?? "") }
  }

  /** 排队对账（spike 指引 2）：两查询只回挂起文本数组（steering/followUp 分列），无 enqueueOrder */
  async queueList(): Promise<EngineQueueSnapshot> {
    this.requireActive()
    const snapshot = await this.rpcOp("queue_get", async () => {
      const [steering, followUp] = await Promise.all([this.rpc().getSteeringMessages(), this.rpc().getFollowUpMessages()])
      return { steering, followUp, ordered: [] }
    })
    return normalizeQueueSnapshot(snapshot)
  }

  /** 整队清空（spike 实测撤单干净：不落盘、不起回合），返回被撤项（ordered 含 enqueueOrder） */
  async queueClear(): Promise<EngineQueueSnapshot> {
    this.requireActive()
    return normalizeQueueSnapshot(await this.rpcOp("queue_clear", () => this.rpc().clearQueue()))
  }

  async abort(): Promise<void> {
    this.requireActive()
    await this.rpcOp("abort", () => this.rpc().abort())
  }

  events(listener: (event: EngineEvent) => void): EngineEventSubscription {
    const off = this.rpc().onEvent(listener)
    return { unsubscribe: off }
  }

  async permissionRespond(requestId: string, reply: EnginePermissionReply): Promise<void> {
    // 请求必须从事件流接收（extension_ui_request）；prompt 响应不是同步点（verification/02）
    await this.rpcOp("extension_ui_response", () => this.rpc().sendExtensionUIResponse(buildPermissionResponse(requestId, reply)))
  }

  /** 未决提问快照（get_state.pendingQuestions，q1 对账：REST 拉取口径同 queue）。
   *  引擎从宽甄别：仅收窄为 question 帧（method=question + string id），异形跳过。 */
  async pendingQuestions(): Promise<EngineQuestionFrame[]> {
    this.requireActive()
    const state = await this.rpcOp("get_state", () => this.rpc().getState())
    const raw = (state as { pendingQuestions?: unknown }).pendingQuestions
    if (!Array.isArray(raw)) return []
    return raw.filter(
      (f): f is EngineQuestionFrame =>
        typeof f === "object" &&
        f !== null &&
        (f as { method?: unknown }).method === "question" &&
        typeof (f as { id?: unknown }).id === "string",
    )
  }

  async agentsList(): Promise<Array<{ name: string; description?: string }>> {
    throw new EngineAdapterError("unsupported", "agent 枚举无协议面（docs/verification/05 P1-5）；UI 按 capabilities.agentsList=false 降级")
  }

  async modelsList(): Promise<EngineModelInfo[]> {
    const rows = await this.rpc().getAvailableModels()
    return rows.map(mapModelInfo)
  }

  async thinkingLevels(): Promise<string[]> {
    return this.rpc().getAvailableThinkingLevels()
  }

  async commands(): Promise<EngineCommandInfo[]> {
    // 活跃会话硬约束：multi-session 下 open_session 前调用被拒 missing_session_id
    // （docs/verification/06 实证），与 usage/todoState 同款 requireActive 前置
    this.requireActive()
    const rows = await this.rpcOp("get_commands", () => this.rpc().getCommands())
    const out: EngineCommandInfo[] = []
    for (const row of rows) {
      const mapped = mapCommandInfo(row)
      if (mapped) out.push(mapped)
    }
    return out
  }

  async todoState(): Promise<EngineTodoState | null> {
    this.requireActive()
    // 任务 5（A-2）磁盘化：todo 面板拉取不再占引擎（纯看不拉引擎/不冷 spawn）。
    // 磁盘按窗反扫（尾窗 → hasMore 时以 oldestId 续窗）命中 senpi.todo-state 即停；
    // 扫尽文件头未命中 → null。会话文件不在（新会话未落盘/别名——条目只在引擎内存）
    // 回退引擎分页读，行为与旧实现等价。
    const sessionPath = this.active?.sessionPath ?? this.lastSessionPath ?? ""
    if (sessionPath && existsSync(sessionPath)) {
      let before: string | undefined
      for (;;) {
        const window = before === undefined
          ? await readTailEntries(sessionPath)
          : await readEntriesBefore(sessionPath, before)
        const hit = [...window.entries].reverse().find((e) => e.customType === "senpi.todo-state")
        if (hit) return parseTodoState(hit)
        // 空窗或扫尽文件头：hasMore=true 必伴 ≥1 条（字节/条数截停都在 push 后判定），
        // oldestId 恒非空，续窗锚安全
        if (!window.hasMore || window.oldestId === null) return null
        before = window.oldestId
      }
    }
    const page = await this.readEntriesPaged(undefined, "get_entries")
    const last = [...page.entries].reverse().find((e) => e.customType === "senpi.todo-state")
    return parseTodoState(last)
  }

  async usage(): Promise<EngineUsageStats> {
    this.requireActive()
    return mapUsageStats(await this.rpcOp("get_session_stats", () => this.rpc().getSessionStats()))
  }

  async compactSession(): Promise<EngineCompactResult> {
    this.requireActive()
    // 协议面 compact（connection-handler case "compact" -> session.compact()）。
    // 引擎侧失败形态（spike 实证）：无更多可压缩内容时 RpcCommandError（"Already
    // compacted" / "Nothing to compact (session too small)"），由运行时层映射业务码。
    return mapCompactResult(await this.rpcOp("compact", () => this.rpc().compact()))
  }

  /** 树变更三件（navigate/edit/continue）统一忙碌态映射外壳：rpcOp 可重开兕底在外，
 *  409 映射在内（可重开码不含 streaming/压缩互斥，两层互不干扰） */
  private async treeOp<T>(op: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await this.rpcOp(op, fn)
    } catch (err) {
      throw mapTreeBusyError(err)
    }
  }

  async navigateTree(input: EngineNavigateTreeInput): Promise<EngineNavigateTreeResult> {
    this.requireActive()
    // 寻址守卫（镜像引擎拒绝语义，前置到宿主边界）：entryId/targetId 恰其一且非空
    const hasEntry = typeof input.entryId === "string" && input.entryId.length > 0
    const hasTarget = typeof input.targetId === "string" && input.targetId.length > 0
    if (hasEntry === hasTarget) {
      throw new EngineAdapterError("bad_options", "navigateTree 需要 entryId 或 targetId 恰好其一（非空）")
    }
    // 引擎核心对两种寻址等价，统一以 targetId 形态发帧；回包就地归一
    // （entryId 形态引擎回 outcome 归一体、targetId 形态回原始体，字段同源）
    const raw = await this.treeOp("navigate_tree", () =>
      this.rpc().navigateTree((input.entryId ?? input.targetId) as string, {
        intent: input.intent,
        expectedLeafId: input.expectedLeafId,
      }),
    )
    const result: EngineNavigateTreeResult = {
      leafId: raw.leafId ?? null,
      cancelled: raw.cancelled === true,
    }
    if (typeof raw.editorText === "string") result.editorText = raw.editorText
    if (raw.aborted === true) result.aborted = true
    const summary = raw.summaryEntry
    if (summary && typeof summary.id === "string") result.summaryEntryId = summary.id
    return result
  }

  async getTree(): Promise<{ tree: EngineTreeNode[]; leafId: string | null }> {
    this.requireActive()
    return this.rpcOp("get_tree", () => this.rpc().getTree())
  }

  /**
   * 引擎当前叶（轻量）：自 since 之后分页读 1 条，只取回包 leafId（读取开始时的引擎叶，无新增
   * 条目时 entries 为空仍回 leafId）。给路由层的叶子对账用——运行中调 get_tree 会把整棵树连
   * 原文拉回，大会话（25MB/39MB 实录）回包超引擎 worker 单帧 16MB 上限直接隔离 worker、拗断
   * 在途回合（2026-12-20 事故），这里只拿叶不拿树。只传 limit，不与 tail 同传（引擎拒同传）。
   * since 为引擎不认识的 id（如压缩重写后）由引擎报错，调用方按文件末条兑底。
   */
  async leafSince(since: string | undefined): Promise<string | null> {
    this.requireActive()
    const page = await this.rpcOp("get_entries", () =>
      this.rpc().getEntries(since, { limit: 1, maxBytes: LEAF_PROBE_MAX_BYTES }),
    )
    return typeof page.leafId === "string" && page.leafId ? page.leafId : null
  }

  async editAssistantMessage(input: EngineAssistantEditInput): Promise<EngineAssistantEditResult> {
    this.requireActive()
    if (typeof input.entryId !== "string" || input.entryId.length === 0 || typeof input.text !== "string") {
      throw new EngineAdapterError("bad_options", "editAssistantMessage 需要 entryId（非空）与 text")
    }
    const raw = await this.treeOp("edit_assistant_message", () =>
      this.rpc().editAssistantMessage(input.entryId, input.text, { expectedLeafId: input.expectedLeafId }),
    )
    const outcome: EngineAssistantEditResult["outcome"] =
      raw.outcome === "unchanged" || raw.outcome === "cancelled" ? raw.outcome : "edited"
    const result: EngineAssistantEditResult = { outcome, leafId: raw.leafId ?? null }
    if (raw.entry !== undefined) result.entry = raw.entry as EngineEntry
    if (raw.aborted === true) result.aborted = true
    if (typeof raw.summaryEntryId === "string") result.summaryEntryId = raw.summaryEntryId
    return result
  }

  async continueFromLeaf(input?: { expectedLeafId?: string }): Promise<void> {
    this.requireActive()
    // 引擎 wire 面（continue_from_leaf 帧）尚无 expectedLeafId 字段：客户端实参当前
    // 不随帧下发（引擎忽略），宿主接口预留统一 CAS 透传通道，引擎支持后零改动启用
    await this.treeOp("continue_from_leaf", () => this.rpc().continueFromLeaf(input))
  }

  async readImagePart(toolCallId: string, contentIndex: number): Promise<{ type: "image"; data: string; mimeType: string }> {
    this.requireActive()
    try {
      return await this.rpcOp("get_media", () => this.rpc().getMedia(toolCallId, contentIndex))
    } catch (e) {
      // media_not_found 等（image_ref 占位缺失）——按占位降级，由上层决定渲染
      const message = e instanceof Error ? e.message : String(e)
      throw new EngineAdapterError("media_not_found", `图片 part 读取失败: ${message}`)
    }
  }

  async exportHtml(sessionPath: string, outPath: string): Promise<number> {
    // 实证命令（docs/verification/05 P1-7）：node omo.js --export <in> <out>，env 必须带品牌目录
    // omo-ai 锚点随引擎解析（pluginDir 的上级即 omo-ai 包根）
    const omoBin = isCompiledBinary()
      ? join(releaseRoot(), "engine", "node_modules", "omo-ai", "bin", "omo.js")
      : join(dirname(resolveEnginePaths().pluginDir), "bin", "omo.js")
    if (!existsSync(omoBin)) throw new EngineAdapterError("export_failed", `omo cli 不存在: ${omoBin}`)
    const r = spawnSync("node", [omoBin, "--export", sessionPath, outPath], {
      encoding: "utf8",
      timeout: 120000,
      cwd: this.options.projectDir,
      env: {
        ...process.env,
        OMO_CODING_AGENT_DIR: this.options.agentDir,
        SENPI_CODING_AGENT_DIR: this.options.agentDir,
      },
    })
    if (!existsSync(outPath)) {
      throw new EngineAdapterError("export_failed", `--export 未产出文件（exit=${r.status}）: ${(r.stderr ?? "").slice(-200)}`)
    }
    return statSync(outPath).size
  }
}

async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new EngineAdapterError("timeout", `${label} 超时 ${ms}ms`)), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
