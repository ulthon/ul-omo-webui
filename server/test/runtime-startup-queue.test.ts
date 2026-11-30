/**
 * 启动期 prompt 自动补投（engine-ux-visibility 任务 5，2026-11-06 97 秒冷启事故回归）：
 * 1. starting 期 prompt → 200 排队语义（disposition="queued"+queued=true），引擎 RPC 零调用；
 *    ready 事件 → 原样投递恰好一次（会话文件单副本 + text 字节一致双断言）。
 * 2. 有界等待超时（QUEUED_STARTUP_PROMPT_TIMEOUT_MS=启动兜底上限 10 分钟 + 车道等就绪 15s）→
 *    合成 queued_prompt_timeout 事件（code=queued_timeout，带原文与原因），消息绝不投递；
 *    迟到的 ready 事件命中空表同样零投递。正常慢启动不会走到这里：真卡死由管理器按无进展
 *    判失败、连续两次转不可用，引擎转不可用/停止（无车道在途）时排队消息立即合成
 *    queued_prompt_failed（2026-11-27），不等超时。
 * 3. 等待期 abort → 撤回（不走 ensure 链不拉引擎），此后 ready 零投递。
 * 4. 排队中第二个 prompt → 409 already_processing（不排两个）。
 * 5. backoff 期 prompt → 同样排队。
 * 6. stopped + 开门车道在途（stopped-with-open-in-progress）→ 排队。
 * 7. 冷态 prompt（FIXUP：97s 事故真实入口——引擎 stopped 无车道无回合，prompt
 *    自身 ensure 拉起）→ 同样接住排队并 kick open 恰一次（复用 openLane/
 *    ensureRunning 链）；冷态同步 503 对可 open 的良构 prompt 不可达；冷态不可
 *    open（unavailable 形态 ensureRunning 抛错）→ queued 后立即合成
 *    queued_prompt_failed，零投递不挂满 120s。
 * 8. 回合进行中 prompt → 现有 409 already_processing 语义不变（ready 直投与 starting
 *    排队门两路都先撞回合占用）。
 * 9. ready 后投递失败（open_failed）→ 不重试，合成 queued_prompt_failed 事件可观测。
 */
import { describe, expect, test, vi } from "vitest"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { EngineProcessManager, EngineState } from "../src/engine/process-manager"
import { EngineRuntimeRegistry, QUEUED_STARTUP_PROMPT_TIMEOUT_MS } from "../src/api/engine-runtime"
import { encodeCwdToSessionDirName } from "../src/adapter/senpi-adapter"
import { ApiError } from "../src/api/http"

const PROJECT = "/tmp/opencode/rt-queue-proj"
const DURABLE_ID = "01d555555-0000-7000-8000-000000000005"
/** store 行可解析的合法会话文件体（header.timestamp + 一条带时间戳条目，缺一则
 *  SessionManager 行 created/modified 为 Invalid Date → sessionsList 映射抛
 *  Invalid time value，resolveSession 三级查找全灭——探针实证） */
const SESSION_FILE_BODY =
  JSON.stringify({ type: "session", version: 3, id: DURABLE_ID, timestamp: "2026-01-01T00:00:00.000Z", cwd: PROJECT }) +
  "\n" +
  JSON.stringify({ type: "message", id: "e1", timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "hi" } }) +
  "\n"

/** fake 引擎 RPC：prompt 记录调用并模拟真实引擎把 user 条目落盘（会话文件单副本
 *  断言源）；openShouldFail 注入 open 必败形态（投递失败合成事件场景用）。 */
class FakeQueueRpc {
  promptCalls = 0
  prompts: string[] = []
  openCalls = 0
  abortCalls = 0
  openShouldFail = false
  private routing = 1
  private lastOpenPath = ""
  private sessionPathForWrites = ""

  /** 投递写盘目标（setup 后注入；写盘模拟真实引擎 user 条目落盘） */
  bindSessionFile(path: string): void {
    this.sessionPathForWrites = path
  }

  /** 引擎队列两查询（投递后适配器已登记，queueList 走真 RPC 路径） */
  getSteeringMessages(): string[] {
    return []
  }
  getFollowUpMessages(): string[] {
    return []
  }

  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async setClientInfo(): Promise<void> {}
  async send(): Promise<{ success: boolean }> {
    return { success: true }
  }
  async setModel(provider: string, modelId: string): Promise<{ provider: string; id: string }> {
    return { provider, id: modelId }
  }
  async openSession(options: { sessionPath?: string }): Promise<{
    sessionId: string
    state: { sessionId: string; sessionFile?: string }
  }> {
    this.openCalls += 1
    if (this.openShouldFail) {
      return { sessionId: "", state: { sessionId: "", sessionFile: undefined } }
    }
    const path = options.sessionPath ?? ""
    this.lastOpenPath = path
    return { sessionId: `rpc-${this.routing++}`, state: { sessionId: DURABLE_ID, sessionFile: path } }
  }
  async closeSession(): Promise<void> {}
  async listSessions(): Promise<Array<Record<string, unknown>>> {
    return [
      {
        sessionId: "rpc-1",
        sessionPath: this.lastOpenPath,
        cwd: PROJECT,
        status: "open",
        durableSessionId: DURABLE_ID,
      },
    ]
  }
  async prompt(text: string): Promise<string> {
    this.promptCalls += 1
    this.prompts.push(text)
    // 模拟真实引擎：user 条目落盘（单副本断言按此文件数出现次数）
    if (this.sessionPathForWrites) {
      appendFileSync(
        this.sessionPathForWrites,
        JSON.stringify({
          type: "message",
          id: `m${this.promptCalls}`,
          timestamp: new Date().toISOString(),
          message: { role: "user", content: text },
        }) + "\n",
      )
    }
    return "started"
  }
  async abort(): Promise<void> {
    this.abortCalls += 1
  }
  onEvent(): () => void {
    return () => {}
  }
  async sendExtensionUIResponse(): Promise<void> {}
  async getAvailableModels(): Promise<unknown[]> {
    return []
  }
  async getAvailableThinkingLevels(): Promise<string[]> {
    return ["low", "high", "max"]
  }
  async getSessionStats(): Promise<Record<string, unknown>> {
    return {}
  }
  async getMedia(): Promise<unknown> {
    return { type: "image", data: "", mimeType: "image/png" }
  }
  async getEntries(): Promise<{ entries: unknown[]; leafId: string | null }> {
    return { entries: [], leafId: null }
  }
  async getState(): Promise<Record<string, unknown>> {
    return {}
  }
}

/** fake 管理器：状态可切换 + state_changed 事件可手动发射（确定性 ready 触发）；
 *  ensureRunning 计数供「撤回不拉引擎」断言；stateOverrides 依次弹出供竞态场景
 *（排队判定与登记复查两次 getStatus 返回不同值的确定性注入）。 */
class FakeManager {
  state: EngineState = "starting"
  stateOverrides: EngineState[] = []
  ensureRunningCalls = 0
  /** 冷态不可 open 形态（真实 unavailable：连续失败达上限需 recover，ensureRunning 抛错） */
  ensureRunningWillFail = false
  /** 快照携带的最近一次失败原因（真实管理器 lastError；转不可用时的失败通知取值） */
  lastError: string | undefined
  /** 显式恢复调用计数（真实管理器 recover：清零连败计数并立即重试启动） */
  recoverCalls = 0
  /** 显式恢复：按真实管理器的次序先 unavailable→stopped 再 starting（后者随后等 ready 事件）；
   *  stopped 那一瞬不是终态（2026-11-28 线上实录：重发 3ms 后被误判“引擎已被停止”） */
  recover = async (sessionPath: string): Promise<void> => {
    this.recoverCalls += 1
    this.ensureRunningWillFail = false
    this.emitState(sessionPath, "unavailable", "stopped")
    this.emitState(sessionPath, "stopped", "starting")
  }
  private readonly listeners = new Set<(e: unknown) => void>()
  constructor(private readonly rpc: FakeQueueRpc) {}
  ensureRunning = async (): Promise<void> => {
    this.ensureRunningCalls += 1
    if (this.ensureRunningWillFail) {
      throw new Error("项目引擎不可用（连续失败 5 次达上限）：需 recover() 显式重试")
    }
  }
  getClient = (): unknown => this.rpc
  getStatus = (): { state: EngineState; lastError?: string } => ({
    state: this.stateOverrides.length > 0 ? this.stateOverrides.shift()! : this.state,
    lastError: this.lastError,
  })
  reportSessionActive = (_sessionPath: string, _sessionId: string): void => {}
  markUserActivity = (_sessionPath: string): void => {}
  onEvent = (listener: (e: unknown) => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  get listenerCount(): number {
    return this.listeners.size
  }
  /** 状态迁移 + state_changed 扇出（真实管理器 transition 同步扇出语义） */
  setState(to: EngineState, from: EngineState = this.state): void {
    this.state = to
    for (const listener of [...this.listeners]) {
      listener({ type: "state_changed", projectPath: PROJECT, sessionPath: "", from, to })
    }
  }
  /** 定向发射（真实事件携 sessionPath；按登记键路由） */
  emitReady(sessionPath: string): void {
    this.emitState(sessionPath, "starting", "ready")
  }
  /** 定向状态迁移发射（stopping→stopped、starting→unavailable 等终态场景） */
  emitState(sessionPath: string, from: EngineState, to: EngineState): void {
    this.state = to
    for (const listener of [...this.listeners]) {
      listener({ type: "state_changed", projectPath: PROJECT, sessionPath, from, to })
    }
  }
}

interface Harness {
  root: string
  agentDir: string
  sessionPath: string
  rpc: FakeQueueRpc
  manager: FakeManager
  registry: EngineRuntimeRegistry
  syntheticEvents: Array<Record<string, unknown>>
}

function setup(state: EngineState = "starting", opts: { laneReadyWaitMs?: number } = {}): Harness {
  const root = mkdtempSync(join(tmpdir(), "rt-startup-queue-test-"))
  const agentDir = join(root, "agent")
  const sessionPath = join(agentDir, "sessions", encodeCwdToSessionDirName(PROJECT), `${DURABLE_ID}.jsonl`)
  mkdirSync(dirname(sessionPath), { recursive: true })
  writeFileSync(sessionPath, SESSION_FILE_BODY)
  const rpc = new FakeQueueRpc()
  rpc.bindSessionFile(sessionPath)
  const manager = new FakeManager(rpc)
  manager.state = state
  const syntheticEvents: Array<Record<string, unknown>> = []
  const registry = new EngineRuntimeRegistry(manager as unknown as EngineProcessManager, {
    listProjects: () => [PROJECT],
    agentDir,
    publishSyntheticEvent: (_projectPath: string, event: Record<string, unknown>) => {
      syntheticEvents.push(event)
    },
    laneReadyWaitMs: opts.laneReadyWaitMs,
  })
  return { root, agentDir, sessionPath, rpc, manager, registry, syntheticEvents }
}

/** 会话文件中 text 出现次数（单副本断言） */
function occurrencesInSessionFile(sessionPath: string, text: string): number {
  return readFileSync(sessionPath, "utf8").split(text).length - 1
}

/** 排队监听器挂/退断言面：registry 构造另挂 crash 路由常驻订阅（engine-runtime
 *  2139 行），FakeManager.listenerCount 数不到排队监听；直读运行时内部 offManagerEvent
 *  槽（null = 已退订，仅排队存在期间非空）。 */
function queuedListenerActive(registry: EngineRuntimeRegistry): boolean {
  const rt = (registry as unknown as {
    runtimes: Map<string, { offManagerEvent: (() => void) | null }>
  }).runtimes.get(PROJECT)
  return rt?.offManagerEvent != null
}

describe("启动期 prompt 排队与就绪自动补投（engine-ux-visibility 任务 5）", () => {
  test("starting → 排队接住（200 queued 语义、零引擎调用）→ ready → 原样投递恰好一次（会话文件单副本 + 字节一致）", async () => {
    const h = setup("starting")
    try {
      const TEXT = "97s 事故回归：启动期消息应原样补投，字节不可变"
      const receipt = await h.registry.prompt(DURABLE_ID, { text: TEXT })
      // 200 排队语义：立即接住，未碰引擎 RPC（97s 事故形态：此前在 ensure 链等 84s）
      expect(receipt.disposition).toBe("queued")
      expect(receipt.queued).toBe(true)
      expect(h.rpc.promptCalls).toBe(0)
      // 按需挂监听：排队存在期间排队监听器在挂（registry 自有 crash 常驻订阅不计）
      expect(queuedListenerActive(h.registry)).toBe(true)

      // ready 事件（引擎冷启完成）→ 自动补投恰好一次
      h.manager.state = "ready"
      h.manager.emitReady(h.sessionPath)
      await vi.waitFor(() => expect(h.rpc.promptCalls).toBe(1), { timeout: 5000 })
      // 有界静置复查（misleading_success 对抗：确无第二次投递）
      await new Promise((r) => setTimeout(r, 150))
      expect(h.rpc.promptCalls).toBe(1)
      // 字节级原样（byte-once 双断言：RPC 收到的文本 + 会话文件落盘单副本）
      expect(h.rpc.prompts[0]).toBe(TEXT)
      expect(occurrencesInSessionFile(h.sessionPath, TEXT)).toBe(1)
      // 投递完成即退订：零常驻排队监听
      expect(queuedListenerActive(h.registry)).toBe(false)
      // 超时定时器已随取走清掉：静置后无 timeout 误报；但补投成功会合成一帧
      // queue_update（#22：ordered:[] 清前端乐观占位）——恰一帧且形状正确
      await vi.waitFor(() => expect(h.syntheticEvents.length).toBe(1), { timeout: 5000 });
      expect(h.syntheticEvents[0]).toMatchObject({
        type: "queue_update",
        sessionId: DURABLE_ID,
        ordered: [],
      });
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("排队登记瞬间引擎恰已 ready（state_changed 错过竞态）→ 竞态复查立即补投不挂等", async () => {
    const h = setup("ready")
    try {
      // 竞态注入：排队门判定时 starting，挂监听后复查时已 ready（真实形态：
      // 挂监听前一瞬引擎迁移完成，state_changed 已发过收不到）
      h.manager.stateOverrides = ["starting", "ready"]
      const receipt = await h.registry.prompt(DURABLE_ID, { text: "race-ready" })
      // HTTP 已回排队语义（消息已接受），投递由竞态复查立即异步补发
      expect(receipt.disposition).toBe("queued")
      expect(receipt.queued).toBe(true)
      await vi.waitFor(() => expect(h.rpc.promptCalls).toBe(1), { timeout: 5000 })
      expect(h.rpc.prompts[0]).toBe("race-ready")
      expect(occurrencesInSessionFile(h.sessionPath, "race-ready")).toBe(1)
      // 立即投递后无残留订阅与超时误报；补投成功恰一帧 queue_update 清占位（#22）
      expect(queuedListenerActive(h.registry)).toBe(false)
      await vi.waitFor(() => expect(h.syntheticEvents.length).toBe(1), { timeout: 5000 });
      expect(h.syntheticEvents[0]).toMatchObject({
        type: "queue_update",
        sessionId: DURABLE_ID,
        ordered: [],
      });
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("引擎永久失败（stale 形态）→ 等满 120s 超时：合成 queued_prompt_timeout、消息绝不投递；迟到的 ready 零投递", async () => {
    const h = setup("backoff")
    try {
      vi.useFakeTimers()
      try {
        const receipt = await h.registry.prompt(DURABLE_ID, { text: "timeout-msg" })
        expect(receipt.queued).toBe(true)
        // 引擎全程未 ready（backoff 循环 / worker 换件失败），假时钟推进到等待上限
        await vi.advanceTimersByTimeAsync(QUEUED_STARTUP_PROMPT_TIMEOUT_MS)
        expect(h.rpc.promptCalls).toBe(0)
        const timeoutEvent = h.syntheticEvents.find((e) => e.type === "queued_prompt_timeout")
        expect(timeoutEvent).toBeDefined()
        expect(timeoutEvent?.code).toBe("queued_timeout")
        expect(timeoutEvent?.sessionId).toBe(DURABLE_ID)
        // 带原文与原因：前端据此撤占位、原文退回输入框并提示
        expect(timeoutEvent?.text).toBe("timeout-msg")
        expect(String(timeoutEvent?.reason)).toContain("超时")
        // 超时即退订（零常驻排队监听）
        expect(queuedListenerActive(h.registry)).toBe(false)
        // stale 防护：超时后引擎才起来（迟到 ready 事件）→ 消息已失效，零投递
        h.manager.state = "ready"
        h.manager.emitReady(h.sessionPath)
        await vi.advanceTimersByTimeAsync(5_000)
        expect(h.rpc.promptCalls).toBe(0)
        // 会话文件从无此消息
        expect(occurrencesInSessionFile(h.sessionPath, "timeout-msg")).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("启动旅程转不可用（2026-11-27）→ 排队消息立即合成 queued_prompt_failed（带原文与原因），不等超时、零投递；迟到的 ready 零投递", async () => {
    const h = setup("starting")
    try {
      h.manager.lastError = "[startup_stalled] 引擎启动卡死：会话绑定 open 未应答"
      const receipt = await h.registry.prompt(DURABLE_ID, { text: "stalled-msg" })
      expect(receipt.queued).toBe(true)
      expect(queuedListenerActive(h.registry)).toBe(true)
      h.manager.emitState(h.sessionPath, "backoff", "unavailable")
      const failEvent = h.syntheticEvents.find((e) => e.type === "queued_prompt_failed")
      expect(failEvent).toMatchObject({ code: "engine_unavailable", sessionId: DURABLE_ID, text: "stalled-msg" })
      expect(String(failEvent?.reason)).toContain("startup_stalled")
      expect(h.rpc.promptCalls).toBe(0)
      // 已转失败即退订，不再等超时；此后引擎即便就绪也零投递
      expect(queuedListenerActive(h.registry)).toBe(false)
      h.manager.emitReady(h.sessionPath)
      await new Promise((r) => setTimeout(r, 20))
      expect(h.rpc.promptCalls).toBe(0)
      expect(occurrencesInSessionFile(h.sessionPath, "stalled-msg")).toBe(0)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("启动旅程转停止（无开门车道在途）→ 排队消息立即合成 queued_prompt_failed（code=engine_stopped）；stopping 非终态不触发", async () => {
    const h = setup("starting")
    try {
      await h.registry.prompt(DURABLE_ID, { text: "stop-me" })
      h.manager.emitState(h.sessionPath, "starting", "stopping")
      expect(h.syntheticEvents.some((e) => e.type === "queued_prompt_failed")).toBe(false)
      h.manager.emitState(h.sessionPath, "stopping", "stopped")
      expect(h.syntheticEvents.find((e) => e.type === "queued_prompt_failed")).toMatchObject({
        code: "engine_stopped",
        sessionId: DURABLE_ID,
        text: "stop-me",
      })
      expect(h.rpc.promptCalls).toBe(0)
      expect(queuedListenerActive(h.registry)).toBe(false)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("等待期 abort → 撤回（不拉引擎不走 ensure 链）；此后 ready 零投递", async () => {
    const h = setup("starting")
    try {
      const receipt = await h.registry.prompt(DURABLE_ID, { text: "cancel-me" })
      expect(receipt.queued).toBe(true)
      await h.registry.abort(DURABLE_ID)
      // 撤回不碰引擎：ensure 零调用（不走 ensureForSession）、引擎 abort 零调用
      expect(h.manager.ensureRunningCalls).toBe(0)
      expect(h.rpc.abortCalls).toBe(0)
      expect(queuedListenerActive(h.registry)).toBe(false)
      // 撤回后引擎就绪也不投递
      h.manager.state = "ready"
      h.manager.emitReady(h.sessionPath)
      await new Promise((r) => setTimeout(r, 150))
      expect(h.rpc.promptCalls).toBe(0)
      expect(occurrencesInSessionFile(h.sessionPath, "cancel-me")).toBe(0)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("排队中第二个 prompt → 409 already_processing（不排两个）", async () => {
    const h = setup("starting")
    try {
      const first = await h.registry.prompt(DURABLE_ID, { text: "first" })
      expect(first.queued).toBe(true)
      const err = await h.registry.prompt(DURABLE_ID, { text: "second" }).then(
        () => {
          throw new Error("应当 409 拒绝，不应排队两条")
        },
        (e: unknown) => e as ApiError,
      )
      expect(err).toBeInstanceOf(ApiError)
      expect(err.status).toBe(409)
      expect(err.code).toBe("already_processing")
      expect(err.message).toContain("启动期排队")
      // 队列仍只有第一条：ready 后投递的是 first，恰一次
      h.manager.state = "ready"
      h.manager.emitReady(h.sessionPath)
      await vi.waitFor(() => expect(h.rpc.promptCalls).toBe(1), { timeout: 5000 })
      expect(h.rpc.prompts[0]).toBe("first")
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("backoff 期 prompt → 同样排队（crash 重启窗口）", async () => {
    const h = setup("backoff")
    try {
      const receipt = await h.registry.prompt(DURABLE_ID, { text: "backoff-msg" })
      expect(receipt.disposition).toBe("queued")
      expect(receipt.queued).toBe(true)
      expect(h.rpc.promptCalls).toBe(0)
      h.manager.state = "ready"
      h.manager.emitReady(h.sessionPath)
      await vi.waitFor(() => expect(h.rpc.promptCalls).toBe(1), { timeout: 5000 })
      expect(h.rpc.prompts[0]).toBe("backoff-msg")
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("stopped + 开门车道在途（stopped-with-open-in-progress）→ 排队并在 ready 后补投", async () => {
    const h = setup("stopped")
    try {
      // 制造在途车道：messages 触发 openLane（引擎未 ready → 车道轮询挂起）；
      // ensureRunning 调用是车道已登记的确定性信号（替代时钟静置，负载下不敏感）
      const msgsPromise = h.registry.messages(DURABLE_ID)
      await vi.waitFor(() => expect(h.manager.ensureRunningCalls).toBeGreaterThanOrEqual(1), { timeout: 5000 })
      // stopped 且车道在途 → 排队（启动旅程分支，不 kick 二次 open）
      const receipt = await h.registry.prompt(DURABLE_ID, { text: "lane-in-flight" })
      expect(receipt.queued).toBe(true)
      // 引擎就绪（车道轮询放行 + state_changed 事件）
      h.manager.state = "ready"
      h.manager.emitReady(h.sessionPath)
      await msgsPromise
      await vi.waitFor(() => expect(h.rpc.promptCalls).toBe(1), { timeout: 5000 })
      expect(h.rpc.prompts[0]).toBe("lane-in-flight")
      expect(occurrencesInSessionFile(h.sessionPath, "lane-in-flight")).toBe(1)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("冷态 prompt（FIXUP：97s 事故真实入口，引擎 stopped 无车道无回合）→ kick open 恰一次 + 200 queued；ready → 单次字节一致投递", async () => {
    const h = setup("stopped")
    try {
      const TEXT = "cold-entry-97s"
      // 事故形态（journal 实证 23:31:18.551 prompt 到达，75ms 后引擎才 stopped→starting
      // ——prompt 自身 ensure 拉起）：冷态不再同步等 spawn+probe+bind-open，立即接住
      const receipt = await h.registry.prompt(DURABLE_ID, { text: TEXT })
      expect(receipt.disposition).toBe("queued")
      expect(receipt.queued).toBe(true)
      expect(h.rpc.promptCalls).toBe(0)
      // open 恰触发一次（kick 车道；排队不直投）——冷态同步 503 路径不可达
      expect(h.manager.ensureRunningCalls).toBe(1)
      // 引擎就绪（kick 的 ensure 链完成，state_changed 事件）→ 自动补投恰一次
      //（flush 共享 kick 在途车道，不二次 ensure）
      h.manager.state = "ready"
      h.manager.emitReady(h.sessionPath)
      await vi.waitFor(() => expect(h.rpc.promptCalls).toBe(1), { timeout: 5000 })
      // 有界静置复查：无第二次投递、全程仅 kick 一次 open
      await new Promise((r) => setTimeout(r, 150))
      expect(h.rpc.promptCalls).toBe(1)
      expect(h.manager.ensureRunningCalls).toBe(1)
      expect(h.rpc.prompts[0]).toBe(TEXT)
      expect(occurrencesInSessionFile(h.sessionPath, TEXT)).toBe(1)
      expect(queuedListenerActive(h.registry)).toBe(false)
      // 冷态补投成功同样合成 queue_update 清占位（#22）
      await vi.waitFor(() => expect(h.syntheticEvents.length).toBe(1), { timeout: 5000 });
      expect(h.syntheticEvents[0]).toMatchObject({
        type: "queue_update",
        sessionId: DURABLE_ID,
        ordered: [],
      });
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("冷态 open 不可能（ensureRunning 抛错，真实 unavailable 形态）→ 不同步 503：queued 后立即合成 queued_prompt_failed，零投递", async () => {
    const h = setup("stopped")
    try {
      h.manager.ensureRunningWillFail = true
      h.manager.lastError = "[startup_stalled] 引擎启动卡死：会话绑定 open 超时后重发被宿主拒绝"
      const receipt = await h.registry.prompt(DURABLE_ID, { text: "cold-unopenable" })
      // 接住排队而非同步 503（HTTP 已 200；kick 车道终态失败立即反馈可观测事件）
      expect(receipt.queued).toBe(true)
      await vi.waitFor(() => {
        expect(h.syntheticEvents.some((e) => e.type === "queued_prompt_failed")).toBe(true)
      }, { timeout: 5000 })
      // 零投递、条目已清（不挂满 120s）
      expect(h.rpc.promptCalls).toBe(0)
      const failEvent = h.syntheticEvents.find((e) => e.type === "queued_prompt_failed")
      expect(failEvent?.code).toBe("internal")
      expect(failEvent?.sessionId).toBe(DURABLE_ID)
      // 给用户看的原因（2026-11-27）：不带面向开发者的 recover() 提示，换成引擎最后一次启动失败原因
      expect(String(failEvent?.reason)).toBe("引擎启动失败，已停止自动重试：[startup_stalled] 引擎启动卡死：会话绑定 open 超时后重发被宿主拒绝")
      expect(String(failEvent?.reason)).not.toContain("recover()")
      expect(failEvent?.text).toBe("cold-unopenable")
      expect(queuedListenerActive(h.registry)).toBe(false)
      expect(occurrencesInSessionFile(h.sessionPath, "cold-unopenable")).toBe(0)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("引擎已不可用时用户再发消息 = 显式重试（2026-11-27）：recover 恰一次，照常排队、ready 后单次投递", async () => {
    const h = setup("unavailable")
    try {
      h.manager.ensureRunningWillFail = true // 不 recover 的话 ensureRunning 会抛（真实 unavailable 形态）
      const receipt = await h.registry.prompt(DURABLE_ID, { text: "retry-after-unavailable" })
      expect(receipt.queued).toBe(true)
      await vi.waitFor(() => expect(h.manager.recoverCalls).toBe(1), { timeout: 5000 })
      expect(h.syntheticEvents.some((e) => e.type === "queued_prompt_failed")).toBe(false)
      h.manager.state = "ready"
      h.manager.emitReady(h.sessionPath)
      await vi.waitFor(() => expect(h.rpc.promptCalls).toBe(1), { timeout: 5000 })
      expect(h.rpc.prompts[0]).toBe("retry-after-unavailable")
      expect(occurrencesInSessionFile(h.sessionPath, "retry-after-unavailable")).toBe(1)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("回合进行中 prompt → 现有 409 already_processing 语义不变（ready 直投路径与 starting 排队门两路都先撞回合占用）", async () => {
    const h = setup("ready")
    try {
      // 正常路径首条 prompt：直投成功 → 回合占用（disposition=started 非 handled）
      const r1 = await h.registry.prompt(DURABLE_ID, { text: "turn-1" })
      expect(r1.disposition).toBe("started")
      expect(r1.queued).toBeUndefined()
      expect(h.rpc.promptCalls).toBe(1)

      // 引擎 ready：原 409（runTraced body 内回合表判定）保持
      const err1 = await h.registry.prompt(DURABLE_ID, { text: "turn-2" }).then(
        () => {
          throw new Error("应当 409")
        },
        (e: unknown) => e as ApiError,
      )
      expect(err1.status).toBe(409)
      expect(err1.code).toBe("already_processing")
      expect(err1.message).toContain("进行中的回合")

      // 引擎转 starting（crash 重启窗口）：排队门内回合占用仍优先于排队
      h.manager.state = "starting"
      const err2 = await h.registry.prompt(DURABLE_ID, { text: "turn-3" }).then(
        () => {
          throw new Error("应当 409")
        },
        (e: unknown) => e as ApiError,
      )
      expect(err2.status).toBe(409)
      expect(err2.code).toBe("already_processing")
      // 全程只投递过一次
      expect(h.rpc.promptCalls).toBe(1)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("ready 后投递失败（open_failed）→ 不重试不双重投递，合成 queued_prompt_failed 可观测", async () => {
    const h = setup("starting")
    try {
      const receipt = await h.registry.prompt(DURABLE_ID, { text: "flush-fail" })
      expect(receipt.queued).toBe(true)
      // ready 瞬间注入 open 必败形态（绑定建立即失败）
      h.rpc.openShouldFail = true
      h.manager.state = "ready"
      h.manager.emitReady(h.sessionPath)
      await vi.waitFor(() => {
        expect(h.syntheticEvents.some((e) => e.type === "queued_prompt_failed")).toBe(true)
      }, { timeout: 5000 })
      // 有界静置复查：不重试（byte-once 铁律：不确定是否送达即不再送）
      await new Promise((r) => setTimeout(r, 150))
      expect(h.rpc.promptCalls).toBe(0)
      expect(h.rpc.openCalls).toBe(1)
      const failEvent = h.syntheticEvents.find((e) => e.type === "queued_prompt_failed")
      expect(failEvent?.code).toBe("open_failed")
      expect(failEvent?.sessionId).toBe(DURABLE_ID)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("车道等就绪到期（engine_not_ready）时引擎仍在启动/重试 → 不判失败：消息继续排着，二次就绪后单次投递（2026-11-30 线上两次事故）", async () => {
    const h = setup("stopped", { laneReadyWaitMs: 40 })
    try {
      vi.useFakeTimers()
      try {
        const receipt = await h.registry.prompt(DURABLE_ID, { text: "slow-second-start" })
        expect(receipt.queued).toBe(true)
        // 冷态 kick 已拉起一次 open；第一次启动失败、自动重试中（车道 15s 到期的真实形态）
        expect(h.manager.ensureRunningCalls).toBe(1)
        h.manager.state = "backoff"
        // 假时钟推过车道上限（含 250ms 轮询粒度）：此前这里会把消息判失败
        await vi.advanceTimersByTimeAsync(20_000)
        expect(h.rpc.promptCalls).toBe(0)
        expect(h.syntheticEvents.some((e) => e.type === "queued_prompt_failed" || e.type === "queued_prompt_timeout")).toBe(false)
        expect(queuedListenerActive(h.registry)).toBe(true)
      } finally {
        vi.useRealTimers()
      }
      // 二次启动就绪 → 照常补投恰一次
      h.manager.state = "ready"
      h.manager.emitReady(h.sessionPath)
      await vi.waitFor(() => expect(h.rpc.promptCalls).toBe(1), { timeout: 5000 })
      expect(h.rpc.prompts[0]).toBe("slow-second-start")
      expect(occurrencesInSessionFile(h.sessionPath, "slow-second-start")).toBe(1)
      expect(queuedListenerActive(h.registry)).toBe(false)
      // 到期的车道已散：就绪后补投另起一条车道（ensureRunning 对已启动的引擎是空操作，不重拉）
      expect(h.manager.ensureRunningCalls).toBe(2)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("排队期间队列快照带出启动期消息（刷新/重连对账能看到待发卡）；投递后不再带", async () => {
    const h = setup("starting")
    try {
      await h.registry.prompt(DURABLE_ID, { text: "snapshot-visible" })
      expect(await h.registry.queueList(DURABLE_ID)).toEqual({ steering: [], followUp: ["snapshot-visible"], ordered: [] })
      h.manager.state = "ready"
      h.manager.emitReady(h.sessionPath)
      await vi.waitFor(() => expect(h.rpc.promptCalls).toBe(1), { timeout: 5000 })
      expect(await h.registry.queueList(DURABLE_ID)).toEqual({ steering: [], followUp: [], ordered: [] })
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("排队期间快照按发送方式分列：steer 的启动期消息进 steering", async () => {
    const h = setup("starting")
    try {
      await h.registry.prompt(DURABLE_ID, { text: "steer-while-starting", streamingBehavior: "steer" })
      expect(await h.registry.queueList(DURABLE_ID)).toEqual({ steering: ["steer-while-starting"], followUp: [], ordered: [] })
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("排队期间清空队列 → 撤掉启动期消息（不走 ensure 链、不拉引擎），就绪后零投递", async () => {
    const h = setup("starting")
    try {
      await h.registry.prompt(DURABLE_ID, { text: "clear-me" })
      expect(await h.registry.queueClear(DURABLE_ID)).toEqual({ steering: [], followUp: [], ordered: [] })
      expect(h.manager.ensureRunningCalls).toBe(0)
      expect(queuedListenerActive(h.registry)).toBe(false)
      expect(await h.registry.queueList(DURABLE_ID)).toEqual({ steering: [], followUp: [], ordered: [] })
      h.manager.state = "ready"
      h.manager.emitReady(h.sessionPath)
      await new Promise((r) => setTimeout(r, 150))
      expect(h.rpc.promptCalls).toBe(0)
      expect(occurrencesInSessionFile(h.sessionPath, "clear-me")).toBe(0)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })
})
