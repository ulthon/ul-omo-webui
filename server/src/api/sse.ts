/**
 * GET /api/events —— 每客户端单条多路复用 SSE 流（计划 todo 10）。
 *
 * 硬约束（docs/02「通信」+ 计划 191 行）：HTTP/1.1 下浏览器对同源 SSE 限 6
 * 连接，**禁止按会话开多条流**——全部项目、全部会话的事件在一条流上多路复用，
 * 客户端用 `?session=<sessionId>` 可只收单个会话（服务端过滤）。
 *
 * SSE 契约（W3 todo 14 前端按此解析）：
 *   - event 行 = 引擎 wire 事件 type（如 message_update / agent_end / gap）；
 *   - data 行 = JSON `{projectPath, sessionPath?, event, durableSessionId?}`，event 为
 *     wire 原样对象（sessionId 是 routing handle，见 engine/events.ts 注释）；
 *     `sessionPath` 为加法字段（A→B 串显修复 2026-11-06）：桥直附的源引擎绑定
 *     （multi-session-parallel T1 引擎键），帧归属以此为准；无绑定归属的桥级帧
 *     （心跳 / 墓碑）缺席；
 *     `durableSessionId` 为可选加法字段：durableLookup 收到 sessionPath 后仅在该
 *     引擎绑定态内解析（双键归属口径，跨引擎查表已退役为兼容/诊断），映射不明时
 *     缺席——前端 messages store 以 durable id 为键，路由流式更新时优先取该字段，
 *     缺席回退 wire sessionId；引擎来源帧的 MISS / MISMATCH 生产常开 info 低频采样
 *     （见 dataPayload）；
 *   - id 行 = 事件桥全局游标（自增，不侵入 wire 事件体）；
 *   - 断点续传：客户端（原生 EventSource）重连自动带 Last-Event-ID 头，服务端
 *     从游标之后续发，不丢不重；
 *   - 重放窗口标记（docs08-r5 任务 5）：重放序列非空时首尾各发一条桥级帧
 *     `replay_begin` / `replay_done`（data 为纯元数据非 {projectPath,event} 信封，
 *     id 取重放帧流水），客户端据其界定"单次恢复窗口"，窗口内抑制已落库段的
 *     无 id message_start 重播重建（配合 entry_appended 真实 id 消费收敛孪生）。
 *     实时扇出路径零改动；旧客户端未注册该事件类型时浏览器不派发、零影响。
 *     2026-12 压缩界面起，replay_begin 的 data 可选携带 `compacting`（建连时刻仍在
 *     压缩的会话名单，见下方「压缩进行中会话登记」）：名单非空时即使回放序列为空
 *     （带游标的续传连接游标已追平）也发包夹标记，id 取当前游标；
 *   - 游标越界（早于服务端环形缓冲起点，或服务端重启后客户端游标超前）：
 *     先发一条 `event: gap`（data `{from, to}`，id = 当前续发基点）再从最旧
 *     可用事件续发——客户端收到 gap 必须对活动会话做全量重取（todo 14）；
 *   - 重放过滤（W1 #4）：断线重连的续发序列里，陈旧的 extension_ui_request
 *     权限请求帧被丢弃（三条件：其后无同会话收尾帧 / 无可杀死本请求的
 *     同项目 engine_permissions_invalidated 墓碑 / 项目引擎进程运行中；会话身份经
 *     durableLookup 归一后比对）——旧进程的挂起请求永不会被应答，重放会让
 *     前端输入区永久锁死。实时扇出路径不受影响。T4（multi-session-parallel）
 *     起墓碑条件会话粒度化（同项目墓碑 × 会话身份可解析性），见
 *     filterStaleUiRequests 注释；
 *   - `?session=` 过滤：wire sessionId（routing handle）或 durableSessionId
 *     任一匹配即放行（durable 匹配是加法兼容：REST 侧只发 durable id）；
 *     心跳 hb 帧无会话身份，无条件放行（被滤掉会让该连接的客户端看门狗失活）；
 *   - 心跳（D18 修复）：每 heartbeatMs（默认 15s，生产装配 8s——Bun 空闲超时实测
 *     ~12s，心跳周期必须小于它）向事件桥发布一条具名 `event: hb` 帧，替代原注释行
 *     `: ping`——EventSource 对注释行不派发事件，客户端停摆看门狗
 *     （web/src/lib/events.ts 滚动续期制）依赖 hb 帧续期。hb 占用 id 流水：与普通
 *     帧同走环形缓冲、重放（透传，重放过滤只针对 extension_ui_request）、
 *     Last-Event-ID 序列与 gap 语义；客户端分发层对无 sessionId 帧游标记账后短路。
 *
 * 挂载与装配（集成收口者参考，本文件不改 index.ts）：
 *
 *   import { sseRoutes, setEventBus } from "./api/sse"
 *   import { EventBus, attachEventBus } from "./engine/events"
 *
 *   const bus = new EventBus({ capacity: 1000 })
 *   attachEventBus(processManager, bus)  // manager 的 engine_event 透传进桥
 *   setEventBus(bus, { heartbeatMs: 15000 })
 *   app.route("/api", sseRoutes)         // 注册路径 /events，完整路径 /api/events
 *
 * 鉴权：index.ts 已有 `app.use("/api/*", auth.middleware)`（todo 12），sseRoutes
 * 挂到 /api 之下即自动处于密码保护内，未授权请求 401，无需本文件处理；
 * 单测/harness 直接对 sseRoutes.request() 打，天然绕过外层中间件。
 *
 * 连接关闭感知：Bun.serve 下客户端断开会 cancel 响应流，后续 writeSSE/write
 * 抛错——flush 与心跳对写失败做 catch 统一清理（退订 + 停心跳）；onAbort 为
 * hono 内部 abort 路径的兼容挂点。断开后最长一个心跳周期内释放资源。
 */

import { Hono } from "hono"
import { streamSSE, type SSEStreamingApi } from "hono/streaming"
import { EventBus, ENGINE_PERMISSIONS_INVALIDATED, type BridgeEvent } from "../engine/events"
import { debugSseOn } from "../conf/diagnostics-flags"
import { log } from "../obs/logger"
import { projHash8 } from "./perf"

/** D18 诊断日志（UL_OMO_WEBUI_DEBUG_SSE 开关，默认关）：连接/帧/durableLookup 观测，
 * 关闭时零输出、生产行为零改动。 */
function dlog(line: string): void {
  if (debugSseOn()) console.log(`[sse-debug] ${line}`)
}

export const sseRoutes = new Hono()

/** 活跃 SSE 连接数（采集增强批：诊断 summary 观测面；streamSSE 生命周期内递增递减） */
let openSseConnections = 0
/** 连接序号（settle 常开日志的 conn 字段）：自增标识区分多路连接，判定"哪条连接没收到"。 */
let connSeq = 0
export function sseConnectionCount(): number {
  return openSseConnections
}

/** 心跳 wire 事件 type（D18 修复）：具名 `event: hb` 帧替代注释行 `: ping`。
 * EventSource 只对客户端监听列表内的类型派发事件，看门狗续期依赖 hb 可派发。 */
export const SSE_HEARTBEAT_TYPE = "hb"

/** 新连接回放尾窗宽度（docs08-2026-10-23/24 批次任务 8）：无 Last-Event-ID 的
 * 新连接不再 replay(0) 全量环形缓冲（容量 1000），只回放最近 N 帧（与 r7
 * TAIL_WINDOW=200 对齐，取值论证见任务 3 设计文档第二节）。只作用于窗口读取，
 * 不动存储容量。 */
export const REPLAY_TAIL_WINDOW = 200

/** 发布一条全局心跳事件：占用 id 流水（重放透传、Last-Event-ID 序列参与、客户端
 * 游标跟随推进——三处语义核对见计划任务 2）。projectPath 空串 = 全局帧，无
 * sessionId，客户端分发层游标记账后短路返回，不进任何 store。 */
function publishHeartbeat(bus: EventBus): BridgeEvent {
  return bus.publish("", { type: SSE_HEARTBEAT_TYPE, t: Date.now() } as never)
}

interface SseOptions {
  /** 心跳间隔毫秒（默认 15s；生产装配 8s，见头注释）。 */
  heartbeatMs?: number
  /** wire sessionId（routing handle）→ durable id 查询（组合根注入 engine-runtime 的映射）。
   * sessionPath = 桥附源引擎绑定（engine_event 帧级携带）：提供时只在该引擎绑定态内
   * 解析（(绑定, handle) 双键归属口径）；缺席走兼容/诊断查表（组合根直发的合成帧
   * sessionId 本身是 durable id，knownDurable 直认无撞值）。返回 undefined 表示映射
   * 不明，data 帧不注入 durableSessionId（如实透传）。 */
  durableLookup?: (projectPath: string, handle: string, sessionPath?: string) => string | undefined
  /** 项目引擎进程是否运行中（组合根注入 process-manager 状态，state === "ready"）。
   * 重放过滤条件 (c) 用：不在运行的引擎的挂起权限请求永无法被应答。
   * 缺省视为恒运行（不过滤，保守不误杀）。 */
  isEngineRunning?: (projectPath: string) => boolean
  /** 桥帧写出观测（组合根注入流量分钟账，2026-12-05 排查面）：每向一个客户端写出
   * 一帧回调一次，bytes 为该帧的 SSE 线上字节数（event/id/data 行与分隔符）。缺省不观测。 */
  onFrame?: (type: string, bytes: number) => void
}

interface SseRuntime {
  bus: EventBus
  heartbeatMs: number
  durableLookup: SseOptions["durableLookup"]
  isEngineRunning: SseOptions["isEngineRunning"]
  onFrame: SseOptions["onFrame"]
}

/** EventBus 装配口：集成收口时在进程启动期调用一次（构造参数注入实例）。
 * 同时启动全局心跳节拍：publish 进桥后经订阅扇出到全部连接（连接级 interval 退役
 * ——扇出即每连接字节流，Bun 空闲保活职责不变）。重复调用先清旧节拍器。 */
export function setEventBus(bus: EventBus, options?: SseOptions): void {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
  // 压缩进行中登记：只对本总线上的帧有意义，换总线先退订旧监听并清空
  if (detachCompactionTrack !== null) {
    detachCompactionTrack()
    detachCompactionTrack = null
  }
  compactingByProject.clear()
  detachCompactionTrack = bus.subscribe(trackCompactionFrame)
  runtime = {
    bus,
    heartbeatMs: options?.heartbeatMs ?? 15000,
    durableLookup: options?.durableLookup,
    isEngineRunning: options?.isEngineRunning,
    onFrame: options?.onFrame,
  }
  heartbeatTimer = setInterval(() => {
    publishHeartbeat(bus)
  }, runtime.heartbeatMs)
  ;(heartbeatTimer as unknown as { unref?: () => void }).unref?.()
}

let runtime: SseRuntime | null = null
let heartbeatTimer: ReturnType<typeof setInterval> | null = null

/** 压缩进行中会话登记（2026-12 压缩界面）：前端的压缩进行态此前只靠回放里的
 *  compaction_start 恢复；刷新是带游标的续传连接（?afterId=），开始帧在游标之前不会
 *  回放，无游标首访又受 REPLAY_TAIL_WINDOW 挤占——进行态在服务端自己记下来，建连时
 *  随 replay_begin 元数据下发（见 /events 处理器）。
 *  - 登记：compaction_start 帧；划掉：compaction_end 帧；组合根在引擎进程死亡/回收/
 *    停止时按会话调 forgetCompacting（每会话一个引擎进程，项目级墓碑会误清兄弟会话）；
 *  - 兜底：登记超过 COMPACTION_TRACK_TTL_MS 的条目读取时丢弃（结束帧丢失且无死亡信号
 *    的表项腐化）；
 *  - 换总线即清空（setEventBus）：登记只对本总线上的帧有意义。 */
interface CompactingEntry {
  /** wire sessionId（routing handle），建连时经 durableLookup 解析成前端会话键 */
  handle: string
  sessionPath: string | undefined
  reason: string
  since: number
}
const compactingByProject = new Map<string, Map<string, CompactingEntry>>()
const COMPACTION_TRACK_TTL_MS = 10 * 60_000
let detachCompactionTrack: (() => void) | null = null

function compactionTrackKey(sessionPath: string | undefined, handle: string | undefined): string {
  return typeof sessionPath === "string" && sessionPath !== "" ? sessionPath : (handle ?? "")
}

/** 观察总线上的压缩起止帧，维护登记表（订阅者异常由总线吞掉，不阻断扇出）。 */
function trackCompactionFrame(e: BridgeEvent): void {
  const wire = e.event as { type?: unknown; reason?: unknown }
  if (wire.type !== "compaction_start" && wire.type !== "compaction_end") return
  const handle = wireSessionId(e)
  const key = compactionTrackKey(e.sessionPath, handle)
  if (key === "") return
  let byKey = compactingByProject.get(e.projectPath)
  if (wire.type === "compaction_end") {
    if (byKey?.delete(key) === true) {
      if (byKey.size === 0) compactingByProject.delete(e.projectPath)
      log.info("compact", "track", { op: "end", proj: e.projectPath, sp: e.sessionPath, wire: handle })
    }
    return
  }
  if (byKey === undefined) {
    byKey = new Map()
    compactingByProject.set(e.projectPath, byKey)
  }
  byKey.set(key, {
    handle: handle ?? "",
    sessionPath: e.sessionPath,
    reason: typeof wire.reason === "string" ? wire.reason : "",
    since: Date.now(),
  })
  log.info("compact", "track", { op: "start", proj: e.projectPath, sp: e.sessionPath, wire: handle })
}

/** 组合根在引擎进程死亡/回收/停止时调用：按会话划掉登记（进程内的压缩态随进程消失）。 */
export function forgetCompacting(projectPath: string, sessionPath: string | undefined): void {
  const key = compactionTrackKey(sessionPath, undefined)
  if (key === "") return
  const byKey = compactingByProject.get(projectPath)
  if (byKey === undefined) return
  if (byKey.delete(key)) {
    if (byKey.size === 0) compactingByProject.delete(projectPath)
    log.info("compact", "track", { op: "forget", proj: projectPath, sp: sessionPath })
  }
}

/** 建连时刻仍在压缩的会话名单：解析成前端会话键（durable id）。过期条目顺手清除；
 *  身份解析不出的条目不下发（前端无从归属）。 */
function compactingSnapshot(durableLookup: SseRuntime["durableLookup"]): Array<{ id: string; reason: string }> {
  if (compactingByProject.size === 0) return []
  const now = Date.now()
  const out: Array<{ id: string; reason: string }> = []
  for (const [projectPath, byKey] of compactingByProject) {
    for (const [key, entry] of byKey) {
      if (now - entry.since > COMPACTION_TRACK_TTL_MS) {
        byKey.delete(key)
        continue
      }
      const id = durableLookup?.(projectPath, entry.handle, entry.sessionPath)
      if (id === undefined) continue
      out.push({ id, reason: entry.reason })
    }
    if (byKey.size === 0) compactingByProject.delete(projectPath)
  }
  return out
}

/** 每个 SSE 连接独立的待发队列与游标位：慢消费者不影响其他连接，
 * 队列内顺序 = 游标顺序（publish 同步扇出入队；初始 gap/replay 帧先入队，
 * 之后实时帧追加，单 flush 循环按序写出，避免 await 期间事件插队乱序）。 */
interface Connection {
  queue: OutboundFrame[]
  lastSentId: number
  flushing: boolean
  closed: boolean
}

type OutboundFrame =
  | { kind: "gap"; from: number; to: number; id: number }
  | { kind: "marker"; marker: "replay_begin" | "replay_done"; id: number; data: string }
  | { kind: "event"; event: BridgeEvent }

/** wire 事件的会话字段（routing handle，见 engine/events.ts 头注释）。 */
function wireSessionId(e: BridgeEvent): string | undefined {
  const sessionId = (e.event as { sessionId?: unknown }).sessionId
  return typeof sessionId === "string" ? sessionId : undefined
}

/** 帧级归属观测采样节流（A→B 串显修复 2026-11-06）：MISS / MISMATCH info 生产常开，
 * 同种 10s 至多一条防刷屏；debug 门控 dlog 仍全量。 */
const ATTRIBUTION_SAMPLE_MS = 10_000
let lastMissSampleAt = 0
let lastMismatchSampleAt = 0

function sampleAttribution(
  kind: "MISS" | "MISMATCH",
  e: BridgeEvent,
  handle: string,
  durable: string | undefined,
  compat: string | undefined,
): void {
  const now = Date.now()
  if (kind === "MISS") {
    if (now - lastMissSampleAt < ATTRIBUTION_SAMPLE_MS) return
    lastMissSampleAt = now
  } else {
    if (now - lastMismatchSampleAt < ATTRIBUTION_SAMPLE_MS) return
    lastMismatchSampleAt = now
  }
  log.info("sse", "attribution", {
    kind,
    id: e.id,
    type: wireType(e),
    wire: handle.slice(0, 16),
    sp: e.sessionPath,
    durable,
    compat,
    proj: projHash8(e.projectPath),
  })
}

/** data 帧载荷：帧归属以源引擎绑定为准——durableLookup 收到桥附 sessionPath 后仅在该
 * 引擎绑定态内解析（双键口径），信封携 sessionPath 原样透传；映射不明时不注入
 * durableSessionId（前端回退 wire sessionId，不猜）。引擎来源帧（带 wire handle 与
 * 桥附绑定，extension_event 除外——其 wire sessionId 是连接 handle 必然 miss）的
 * MISS（绑定解析缺席）与 MISMATCH（兼容查表与绑定解析不一致 = 旧跨引擎 first-hit
 * 串显信号）生产常开 info 低频采样；debug 门控 dlog 照旧全量。 */
function dataPayload(e: BridgeEvent, durableLookup: SseRuntime["durableLookup"]): string {
  const handle = wireSessionId(e)
  const durable = handle !== undefined ? durableLookup?.(e.projectPath, handle, e.sessionPath) : undefined
  if (debugSseOn()) {
    const type = wireType(e)
    if (handle === undefined) {
      dlog(`frame id=${e.id} type=${type} wire=- durable=-`)
    } else if (durable === undefined) {
      dlog(`frame id=${e.id} type=${type} wire=${handle} durable=MISS project=${e.projectPath}`)
    } else {
      dlog(`frame id=${e.id} type=${type} wire=${handle} durable=${durable}`)
    }
  }
  const type = wireType(e)
  if (
    handle !== undefined &&
    e.sessionPath !== undefined &&
    durableLookup !== undefined &&
    type !== "extension_event"
  ) {
    const compat = durableLookup(e.projectPath, handle)
    if (durable === undefined) {
      sampleAttribution("MISS", e, handle, undefined, compat)
    } else if (compat !== undefined && compat !== durable) {
      sampleAttribution("MISMATCH", e, handle, durable, compat)
    }
  }
  const envelope =
    e.sessionPath !== undefined
      ? { projectPath: e.projectPath, sessionPath: e.sessionPath, event: e.event }
      : { projectPath: e.projectPath, event: e.event }
  if (durable === undefined) {
    return JSON.stringify(envelope)
  }
  return JSON.stringify({ ...envelope, durableSessionId: durable })
}

/** wire 事件 type 作为 SSE event 行（客户端按类型路由或收 gap 标记）。 */
function wireType(e: BridgeEvent): string {
  const type = (e.event as { type?: unknown }).type
  return typeof type === "string" && type.length > 0 ? type : "engine_event"
}

// ---- 重放过滤（W1 #4：陈旧权限请求复活导致输入区锁死）----

/** 收尾型 wire 事件：回合/会话结束语义（agent_settled 含 watchdog/crashSettle 合成帧）。 */
function isSettleFrame(e: BridgeEvent): boolean {
  const type = (e.event as { type?: unknown }).type
  return type === "agent_end" || type === "agent_settled" || type === "session_closed"
}

function isUiRequestFrame(e: BridgeEvent): boolean {
  return (e.event as { type?: unknown }).type === "extension_ui_request"
}

/** question 型 UI 请求帧（q1 提问卡片；method 区分于四型对话框）。 */
function isQuestionFrame(e: BridgeEvent): boolean {
  const ev = e.event as { type?: unknown; method?: unknown }
  return ev.type === "extension_ui_request" && ev.method === "question"
}

/** 会话身份归一化键（原样比对回退口径用；\n 不出现在路径与 id 里，作分隔安全）。 */
function rawKey(projectPath: string, sessionId: string): string {
  return `${projectPath}\n${sessionId}`
}

/** 请求帧的会话身份在重放时刻是否可解析（T4 multi-session-parallel 会话粒度）：
 * handle 经 durableLookup 归一命中即「可解析」。handle→durable 映射挂在各会话
 * 引擎绑定态上（engine-runtime SessionEngine.handleToDurable），invalidateEngine
 * 弃置即消失；映射仍在 = 绑定仍活（兄弟会话引擎或懒清窗口）。handle 缺席视为
 * 不可解析（无法证明存活，同项目墓碑照旧可杀，与旧项目粒度口径一致）。 */
function sessionResolvable(
  projectPath: string,
  handle: string | undefined,
  durableLookup: SseRuntime["durableLookup"],
  sessionPath?: string,
): boolean {
  if (handle === undefined) return false
  return durableLookup?.(projectPath, handle, sessionPath) !== undefined
}

/**
 * 重放路径专用过滤：丢弃陈旧的 extension_ui_request 请求帧。请求帧保留当且
 * 仅当以下全过（任一不过即陈旧——旧进程的挂起请求永不会被应答，重放它们会让
 * 前端输入区永久锁死）：
 *   (a) 其后（id 更大）缓冲内没有同项目收尾帧落定其会话（agent_end /
 *       agent_settled 含 synthetic / session_closed）——question 型例外：
 *       waitForAnswer=false 的提问跨回合存活（回合落定后问题仍开着等答案），
 *       settle 不杀它，只有 question_resolved 墓碑才杀；
 *   (b) 其后没有「可杀死本请求」的同项目权限失效墓碑（engine_permissions_invalidated，
 *       崩溃 / 空闲回收 / 显式停止时由组合根发布；引擎重启后提问随之死亡，
 *       ask-user 注册表跨进程不恢复）。T4（multi-session-parallel）会话粒度：
 *       墓碑帧只携 projectPath（生产者链 events.ts/index.ts 不动，帧级
 *       sessionPath 无法与请求帧联接），杀者判据加会话身份可解析性门槛——
 *       请求帧 handle 经 durableLookup 归一命中（映射挂在各会话引擎绑定态上，
 *       invalidateEngine 弃置即消失）则视为兄弟会话绑定仍在，同项目墓碑不杀；
 *       映射消失（绑定弃置）才被同项目墓碑杀。已知窗口：manager.stop / 空闲
 *       回收路径的绑定清理是懒式（下次 ensure 检测 client 更换才弃置），窗口内
 *       lookup 命中仍放行（退回收尾/(c) 运行态判定），窗口下界由 (c) 兜住——
 *       项目内再无 ready 引擎时全部请求帧照旧被杀；
 *   (c) 重放时刻该项目引擎进程在运行（不在运行的引擎应答不了任何请求）；
 *   (d) question 型：其后没有 question_resolved 落定同 id（引擎侧超时/取消/
 *       异端应答的广播帧，id 为全局 uuid 无需会话限定）。
 *
 * 会话身份归一化（Scope 决策 1）：请求帧 sessionId 是 routing handle，合成收尾
 * 帧 sessionId 是 durable id，原样比对在 watchdog 场景永远错配。两侧各自经
 * durableLookup 归一到 durable 空间后比对；任一侧映射不明（lookup 返回
 * undefined）时该对回退原样比对——宁可漏杀（陈旧帧还有 (b)(c) 兜底）不可误杀
 * 在途请求。归一化聚合口径与逐对比对等价：handle === sid 时两侧 lookup 输入
 * 相同、结果必然一致，不会出现「仅原样比对命中而 durable 比对不命中」的帧。
 *
 * 只作用于重放序列（入参 events 升序）：实时扇出路径零改动。断线期间发布的
 * 事件在重连瞬间同样处于缓冲内、经过本过滤；在线客户端的实时帧不存在重放
 * 陈旧帧问题（在线即意味着没断线）。
 */
function filterStaleUiRequests(
  events: BridgeEvent[],
  durableLookup: SseRuntime["durableLookup"],
  engineRunning: (projectPath: string) => boolean,
): BridgeEvent[] {
  // 从尾向前扫：到达请求帧时集合恰为其后缀帧（id 更大）的墓碑项目与收尾会话，
  // 方向性天然成立（收尾/墓碑先于请求 = 已发生的事，不杀请求，见分支 d/e）
  const tombstonedProjects = new Set<string>()
  /** 归一化后的收尾会话 durable id 集合（项目内比对；lookup 命中的帧才入集）。 */
  const settledDurables = new Set<string>()
  /** 原样比对回退口径的收尾会话集合（每帧必入，含 lookup 未命中的）。 */
  const settledRaw = new Set<string>()
  /** question_resolved 落定的请求 id 集合（uuid 全局唯一，无需会话限定）。 */
  const resolvedQuestions = new Set<string>()
  const kept: BridgeEvent[] = []
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    const type = (e.event as { type?: unknown }).type
    if (type === ENGINE_PERMISSIONS_INVALIDATED) {
      tombstonedProjects.add(e.projectPath)
      kept.push(e)
      continue
    }
    if (type === "question_resolved") {
      const qid = (e.event as { id?: unknown }).id
      if (typeof qid === "string") resolvedQuestions.add(qid)
      kept.push(e)
      continue
    }
    if (isSettleFrame(e)) {
      const sid = wireSessionId(e)
      if (sid !== undefined) {
        const durable = durableLookup?.(e.projectPath, sid, e.sessionPath)
        if (durable !== undefined) settledDurables.add(rawKey(e.projectPath, durable))
        settledRaw.add(rawKey(e.projectPath, sid))
      }
      kept.push(e)
      continue
    }
    if (isUiRequestFrame(e)) {
      const handle = wireSessionId(e)
      const reqDurable = handle !== undefined ? durableLookup?.(e.projectPath, handle, e.sessionPath) : undefined
      const settled =
        handle !== undefined &&
        ((reqDurable !== undefined && settledDurables.has(rawKey(e.projectPath, reqDurable))) ||
          settledRaw.has(rawKey(e.projectPath, handle)))
      // T4 会话粒度墓碑杀者范围（multi-session-parallel）：墓碑帧只携 projectPath
      // （生产者链不动，帧级 sessionPath 无法与请求帧联接），杀者判据加「会话身份
      // 可解析性」门槛——绑定弃置的旧 handle 映射已消失（T3 invalidateEngine 自证），
      // 同项目墓碑据此只杀死者的请求帧；兄弟会话绑定仍在（lookup 命中）不被
      // 同项目墓碑误清。已知窗口：manager.stop / 空闲回收路径的绑定清理是懒式，
      // 此窗口内 lookup 命中仍放行（陈旧性退回收尾/(c) 运行态其余条件判定），
      // 窗口下界由 (c) 兜住：项目内再无 ready 引擎时全部请求帧照旧被杀。
      const tombstoned =
        tombstonedProjects.has(e.projectPath) && !sessionResolvable(e.projectPath, handle, durableLookup, e.sessionPath)
      if (isQuestionFrame(e)) {
        // waitForAnswer=false 跨回合存活：settle 不杀；只有墓碑/停机/已落定才陈旧
        const waitForAnswer = (e.event as { waitForAnswer?: unknown }).waitForAnswer
        const qid = (e.event as { id?: unknown }).id
        const resolved = typeof qid === "string" && resolvedQuestions.has(qid)
        const stale =
          !engineRunning(e.projectPath) ||
          tombstoned ||
          resolved ||
          (waitForAnswer !== false && settled)
        if (!stale) kept.push(e)
        continue
      }
      const stale = !engineRunning(e.projectPath) || tombstoned || settled
      if (!stale) kept.push(e)
      continue
    }
    kept.push(e)
  }
  kept.reverse()
  return kept
}

/**
 * 新连接回放尾窗截取（任务 8）：从尾向前扫，保留最近 limit 帧；
 * message_update 流式中间帧只保留每会话最后一条（流式态快照，设计文档
 * 「可跳」类——终态由 entry_appended/message_end 表达，REST 尾窗可恢复已落库段）。
 * 只因窗口上限截断（循环未扫到头部）才报 truncated=true —— 中间帧主动跳过
 * 不算截断，不触发 gap（无恢复需求）。仅作用于无 Last-Event-ID 的新连接。
 * 2026-12 压缩界面：compaction_progress 帧同样跳过（引擎在压缩摘要生成期间流式回传，
 *  扩展压缩每秒约 85 帧、核心压缩收尾阶段也有成批帧，对新连接无意义、只会把别的有用帧
 *  挤出窗口；进行态改由 replay_begin 的 compacting 名单恢复）。
 */
function replayTailWindow(
  events: BridgeEvent[],
  limit: number,
): { events: BridgeEvent[]; truncated: boolean; windowStartId: number | null } {
  const kept: BridgeEvent[] = []
  const streamingSnapshots = new Set<string>()
  let i = events.length - 1
  for (; i >= 0 && kept.length < limit; i--) {
    const e = events[i]
    const type = (e.event as { type?: unknown }).type
    if (type === "compaction_progress") continue
    if (type === "message_update") {
      const key = rawKey(e.projectPath, wireSessionId(e) ?? "")
      if (streamingSnapshots.has(key)) continue
      streamingSnapshots.add(key)
    }
    kept.push(e)
  }
  kept.reverse()
  const truncated = i >= 0
  return {
    events: kept,
    truncated,
    windowStartId: kept.length > 0 ? kept[0].id : null,
  }
}

async function writeBridgeEvent(
  stream: SSEStreamingApi,
  e: BridgeEvent,
  durableLookup: SseRuntime["durableLookup"],
): Promise<void> {
  const event = wireType(e)
  const data = dataPayload(e, durableLookup)
  const id = String(e.id)
  // 线上字节 = `event: ` + 类型 + `\n` + `id: ` + id + `\n` + `data: ` + data + `\n\n`（定长 21）
  runtime?.onFrame?.(event, Buffer.byteLength(data) + Buffer.byteLength(event) + id.length + 21)
  await stream.writeSSE({ event, data, id })
}

sseRoutes.get("/events", (c) => {
  if (!runtime) {
    return c.json({ error: "event bus not configured: call setEventBus() first" }, 500)
  }
  const { bus, heartbeatMs, durableLookup, isEngineRunning } = runtime

  // Last-Event-ID：原生 EventSource 重连自动携带；非法值按 0 处理
  //（0 = 从头/从缓冲最旧开始，越界时自然走 gap 路径）。
  // ?afterId=（webui-refetch-storm 任务 4，GAP-6）：整页重载引导重连的游标查询参数
  // ——EventSource 首连无法携带自定义头，前端把 sessionStorage 持久化的全局事件游标
  // 放进 URL。对 afterId 推导与 header 等价（优先级 header > query；非法值同样按 0
  // 处理），但连接分类上携 query 游标恒为非首连（带游标 = 断点续传，不走新连接
  // 尾窗截断——否则尾窗把带游标重连伪装成首连、长缺被截窗掩盖，重载照样发大缺口
  // 全量对账，游标持久化收益归零）。空 query 值（?afterId=）视为缺席，不影响无游标
  // 首连的原有行为；header 语义完全不变。
  const headerRaw = c.req.header("Last-Event-ID")
  const queryRaw = c.req.query("afterId")
  const raw =
    headerRaw !== undefined
      ? headerRaw
      : queryRaw !== undefined && queryRaw !== ""
        ? queryRaw
        : undefined
  const parsed = raw === undefined ? 0 : Number.parseInt(raw, 10)
  const afterId = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
  const sessionFilter = c.req.query("session")
  const matchesFilter = (e: BridgeEvent): boolean => {
    // 心跳帧无会话身份，无条件放行：被 ?session= 滤掉会让该连接的看门狗失活
    if ((e.event as { type?: unknown }).type === SSE_HEARTBEAT_TYPE) return true
    if (sessionFilter === undefined) return true
    if (wireSessionId(e) === sessionFilter) return true
    // extension_event（r10 todo 11）：wire sessionId 是连接 handle（rpc-N）非会话
    // 身份，durableLookup 对它必然 miss——路由键取 data.parent_session_id（即
    // durable 会话 id，omo.task.updated 全量快照帧的母会话身份）。匹配分支置于
    // durable 回退之前，避免 handle="rpc-1" 走到 lookup 产生无效查询。
    const ev = e.event as { type?: unknown; data?: { parent_session_id?: unknown } }
    if (ev.type === "extension_event") {
      return typeof ev.data?.parent_session_id === "string" && ev.data.parent_session_id === sessionFilter
    }
    // durable id 匹配（加法兼容）：REST 侧只发 durable id，前端用它过滤；
    // 解析按桥附绑定作用域（双键口径，与 dataPayload 同源，见 engine-runtime
    // durableSessionIdFor）——绑定弃置的帧解析缺席即不放行（宁缺毋串）。
    const handle = wireSessionId(e)
    return handle !== undefined && durableLookup?.(e.projectPath, handle, e.sessionPath) === sessionFilter
  }

  return streamSSE(c, async (stream) => {
    const conn: Connection = { queue: [], lastSentId: afterId, flushing: false, closed: false }
    const connId = `c${++connSeq}`
    let cleaned = false
    let unsubscribe: (() => void) | null = null
    // hono streamSSE 语义：cb 返回即关闭响应流。长驻 SSE 必须把 cb 挂在
    // "连接关闭" 的 promise 上，由 cleanup（写失败 / abort）解除挂起。
    let closeResolve: (() => void) | null = null
    dlog(`open afterId=${afterId} filter=${sessionFilter ?? "-"} heartbeatMs=${heartbeatMs}`)
    openSseConnections++
    log.info("sse", "open", { afterId, filter: sessionFilter ?? "-", hb: heartbeatMs })

    const cleanup = (): void => {
      if (cleaned) return
      cleaned = true
      openSseConnections = Math.max(0, openSseConnections - 1)
      log.info("sse", "close", { lastSentId: conn.lastSentId, queue: conn.queue.length })
      conn.closed = true
      unsubscribe?.()
      unsubscribe = null
      closeResolve?.()
      closeResolve = null
    }
    stream.onAbort(() => {
      dlog(`close reason=client-abort lastSentId=${conn.lastSentId} queue=${conn.queue.length}`)
      cleanup()
    })

    const flush = async (): Promise<void> => {
      if (conn.flushing || conn.closed) return
      // 慢消费者观测（嫌疑 a 旁证：队列停摆/积压会让帧滞留服务端，客户端侧表现为不实时）
      if (conn.queue.length > 100) {
        dlog(`backlog queue=${conn.queue.length} lastSentId=${conn.lastSentId}`)
        log.warn("sse", "backlog", { queue: conn.queue.length, lastSentId: conn.lastSentId })
      }
      conn.flushing = true
      try {
        while (conn.queue.length > 0 && !conn.closed) {
          const frame = conn.queue.shift()
          if (!frame) break
          if (frame.kind === "gap") {
            dlog(`gap frame from=${frame.from} to=${frame.to} id=${frame.id}`)
            log.info("sse", "gap", { from: frame.from, to: frame.to, id: frame.id })
            await stream.writeSSE({
              event: "gap",
              data: JSON.stringify({ from: frame.from, to: frame.to }),
              id: String(frame.id),
            })
          } else if (frame.kind === "marker") {
            dlog(`marker ${frame.marker} id=${frame.id} data=${frame.data}`)
            await stream.writeSSE({ event: frame.marker, data: frame.data, id: String(frame.id) })
          } else {
            // 收尾帧常开写出日志（不走诊断开关）：激活点滞留取证链——逐连接记录
            // settle 帧写出（多连接时每连接一行，判定"哪条连接没收到"正是需求）。
            if (isSettleFrame(frame.event)) {
              log.info("sse", "settle", {
                id: frame.event.id,
                type: wireType(frame.event),
                session: wireSessionId(frame.event) ?? "-",
                conn: connId,
              })
            }
            await writeBridgeEvent(stream, frame.event, durableLookup)
          }
          conn.lastSentId = frame.kind === "gap" || frame.kind === "marker" ? frame.id : frame.event.id
        }
      } catch {
        dlog(`close reason=write-error lastSentId=${conn.lastSentId} queue=${conn.queue.length}`)
        cleanup()
      } finally {
        conn.flushing = false
      }
    }

    // 续传基点：replay 快照与 subscribe 必须在同一同步块内完成（无 await），
    // 否则两个动作之间的 publish 会丢或乱序。replay 快照事件与 subscribe 之后
    // 的实时事件 id 空间不重叠（前者 id 更小），合并不重不丢。
    const replay = bus.replay(afterId)
    // 任务 8：无 Last-Event-ID 的新连接（原生 EventSource 首连不带该头）不做
    // 全量 replay(0)，改为尾窗 N 帧收敛：message_update 中间帧跳过（每会话留
    // 末帧快照）、越窗截断发 gap 帧（复用现语义，客户端缺帧走对账补齐而非回放）。
    // 带 Last-Event-ID 的断点续传（含非法值按 0）行为完全不变。
    const isFreshConnect = raw === undefined
    let replaySource = replay.events
    let gapFrom = replay.gap ? replay.gapFrom : 0
    let gapTo = replay.gap ? replay.gapTo : 0
    let hasGap = replay.gap
    if (isFreshConnect) {
      const tail = replayTailWindow(replay.events, REPLAY_TAIL_WINDOW)
      replaySource = tail.events
      if (tail.truncated && tail.windowStartId !== null) {
        // 越窗截断：缺口 = [afterId + 1, windowStart - 1]，与环缓海汰越界同语义
        //（与 replay.gap 同时成立时窗口起点更靠后，区间自然覆盖环缓缺口）
        hasGap = true
        gapFrom = afterId + 1
        gapTo = tail.windowStartId - 1
      }
    }
    unsubscribe = bus.subscribe((e) => {
      if (!matchesFilter(e)) return
      conn.queue.push({ kind: "event", event: e })
      void flush()
    })

    try {
      if (hasGap) {
        // gap 事件的 id 取续发基点：有续发内容时为其最后一条（同步块内
        // subscribe 尚未收到新事件，即缓冲末条）；无续发内容时为当前游标，
        // 客户端收到后以该基点继续增量听流。
        const gapBaseId = replaySource.length > 0 ? replaySource[replaySource.length - 1].id : bus.latestId
        conn.queue.push({ kind: "gap", from: gapFrom, to: gapTo, id: gapBaseId })
      }
      // W1 #4：重放序列先滤掉陈旧权限请求帧（三条件 + 会话身份归一化，
      // 见 filterStaleUiRequests）；实时扇出路径不经过此过滤。
      const replayEvents = filterStaleUiRequests(
        replaySource,
        durableLookup,
        isEngineRunning ?? (() => true),
      )
      dlog(
        `replay after=${afterId} buffered=${replay.events.length} windowed=${replaySource.length} kept=${replayEvents.length} gap=${
          hasGap ? `${gapFrom}->${gapTo}` : "no"
        }`,
      )
      // docs08-r5 任务 5：单次恢复窗口界定标记。重放序列首尾各一条桥级帧，客户端在
      // 窗口内对"已落库段的无 id message_start 重播"抑制流式重建（身份收敛由前端
      // entry_appended 真实 id 消费承担，见 messages store）。订阅后发布的实时帧恒在
      // done 之后（队列尾追加顺序保证），实时扇出路径零改动。marker id 取重放帧流水
      // （首/末条），Last-Event-ID 单调性与 gap 语义不变；无会话身份，不过 matchesFilter
      // （连接级帧，同 gap 口径）。
      // 2026-12 压缩界面：建连时刻仍在压缩的会话名单随 begin 下发（字段仅在非空时携带，
      // 加法兼容）；名单非空时即使重放序列为空（带游标的续传连接游标已追平）也发包夹
      // 标记，id 取当前游标——名单先于回放帧生效，回放里更晚的结束帧会把它正确清掉。
      const compactingNow = compactingSnapshot(durableLookup).filter(
        (c) => sessionFilter === undefined || c.id === sessionFilter,
      )
      const sendMarkers = replayEvents.length > 0 || compactingNow.length > 0
      if (sendMarkers) {
        conn.queue.push({
          kind: "marker",
          marker: "replay_begin",
          id: replayEvents.length > 0 ? replayEvents[0].id : bus.latestId,
          data: JSON.stringify({
            after: afterId,
            buffered: replayEvents.length,
            ...(compactingNow.length > 0 ? { compacting: compactingNow } : {}),
          }),
        })
      }
      for (const e of replayEvents) {
        if (!matchesFilter(e)) continue
        conn.queue.push({ kind: "event", event: e })
      }
      if (sendMarkers) {
        conn.queue.push({
          kind: "marker",
          marker: "replay_done",
          id: replayEvents.length > 0 ? replayEvents[replayEvents.length - 1].id : bus.latestId,
          data: JSON.stringify({ count: replayEvents.length }),
        })
      }
      await flush()

      // 心跳由全局节拍器向事件桥 publish（setEventBus 内），经订阅扇出到本连接：
      // hb 是普通 id 序列帧，写失败同样走 flush 的 catch 统一清理

      // cb 挂起保持长驻流；cleanup（客户端断开写失败 / abort）时解除，
      // cb 返回后 hono run() 的 finally 才 close 响应。
      await new Promise<void>((resolve) => {
        closeResolve = resolve
      })
    } catch {
      cleanup()
    }
  })
})
