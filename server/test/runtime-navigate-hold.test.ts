/**
 * 启动期持有 navigate（分支切换第二批 C2，2026-12-17）：
 * 1. starting 期 navigate → 持有（promise 挂起，零引擎 RPC）→ ready → 执行恰好一次，
 *    回执带 heldMs；监听随取走退订。
 * 2. 持有中第二个 navigate → 409 already_processing（不持两个）。
 * 3. prompt 优先：持有中来了 prompt → 导航被丢弃（409 superseded），prompt 照常排队，
 *    ready 后 prompt 投递一次、导航零执行。
 * 4. 已有排队 prompt 时 navigate → 409 already_processing（就绪后 prompt 起回合，导航矛盾）。
 * 5. 持有中转 unavailable → 立即 503 engine_not_ready（不等 120s）。
 * 6. 持有满 HELD_NAVIGATE_TIMEOUT_MS → 503 engine_not_ready（超时）；迟到 ready 零执行。
 * 7. 冷态（stopped 无车道）navigate 不进持有：走 ensureForSession 同步拉起并立即执行，无 heldMs。
 * 8. ready 引擎直驱路径零变化（无 heldMs）。
 * 9. 登记瞬间恰已 ready（竞态）→ 立即执行不挂等。
 * 10. 持有不阻塞同会话其他请求：持有中 messages() 按车道自身就绪上限（laneReadyWaitMs）
 *     到期回 503，而不是被持有槽拖住。
 */
import { describe, expect, test, vi } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { EngineProcessManager, EngineState } from "../src/engine/process-manager"
import { EngineRuntimeRegistry, HELD_NAVIGATE_TIMEOUT_MS } from "../src/api/engine-runtime"
import { encodeCwdToSessionDirName } from "../src/adapter/senpi-adapter"
import { ApiError } from "../src/api/http"

const PROJECT = "/tmp/opencode/rt-nav-hold-proj"
const DURABLE_ID = "01d666666-0000-7000-8000-000000000006"
const SESSION_FILE_BODY =
  JSON.stringify({ type: "session", version: 3, id: DURABLE_ID, timestamp: "2026-01-01T00:00:00.000Z", cwd: PROJECT }) +
  "\n" +
  JSON.stringify({ type: "message", id: "e1", timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "hi" } }) +
  "\n"

class FakeRpc {
  promptCalls = 0
  navigateCalls = 0
  navigateArgs: Array<{ targetId: string; intent?: string; expectedLeafId?: string }> = []
  private routing = 1
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async setClientInfo(): Promise<void> {}
  async send(): Promise<{ success: boolean }> {
    return { success: true }
  }
  async openSession(options: { sessionPath?: string }): Promise<{ sessionId: string; state: { sessionId: string; sessionFile?: string } }> {
    return { sessionId: `rpc-${this.routing++}`, state: { sessionId: DURABLE_ID, sessionFile: options.sessionPath } }
  }
  async closeSession(): Promise<void> {}
  async listSessions(): Promise<Array<Record<string, unknown>>> {
    return []
  }
  async prompt(): Promise<string> {
    this.promptCalls += 1
    return "started"
  }
  async abort(): Promise<void> {}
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
    return { entries: [], leafId: "leaf-a" }
  }
  async getState(): Promise<Record<string, unknown>> {
    return {}
  }
  async navigateTree(
    targetId: string,
    options?: { intent?: "select" | "resume"; expectedLeafId?: string },
  ): Promise<{ cancelled: boolean; leafId: string | null; editorText?: string }> {
    this.navigateCalls += 1
    this.navigateArgs.push({ targetId, ...options })
    return { cancelled: false, leafId: `leaf-of-${targetId}` }
  }
}

class FakeManager {
  state: EngineState
  stateOverrides: EngineState[] = []
  ensureRunningCalls = 0
  private readonly listeners = new Set<(e: unknown) => void>()
  constructor(private readonly rpc: FakeRpc, state: EngineState) {
    this.state = state
  }
  ensureRunning = async (): Promise<void> => {
    this.ensureRunningCalls += 1
  }
  getClient = (): unknown => this.rpc
  getStatus = (): { state: EngineState; lastError?: string } => ({
    state: this.stateOverrides.length > 0 ? this.stateOverrides.shift()! : this.state,
  })
  reportSessionActive = (_sessionPath: string, _sessionId: string): void => {}
  markUserActivity = (_sessionPath: string): void => {}
  onEvent = (listener: (e: unknown) => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  emitState(sessionPath: string, from: EngineState, to: EngineState): void {
    this.state = to
    for (const listener of [...this.listeners]) {
      listener({ type: "state_changed", projectPath: PROJECT, sessionPath, from, to })
    }
  }
  emitReady(sessionPath: string): void {
    this.emitState(sessionPath, "starting", "ready")
  }
}

interface Harness {
  root: string
  sessionPath: string
  rpc: FakeRpc
  manager: FakeManager
  registry: EngineRuntimeRegistry
}

function setup(state: EngineState, opts: { laneReadyWaitMs?: number } = {}): Harness {
  const root = mkdtempSync(join(tmpdir(), "rt-nav-hold-test-"))
  const agentDir = join(root, "agent")
  const sessionPath = join(agentDir, "sessions", encodeCwdToSessionDirName(PROJECT), `${DURABLE_ID}.jsonl`)
  mkdirSync(dirname(sessionPath), { recursive: true })
  writeFileSync(sessionPath, SESSION_FILE_BODY)
  const rpc = new FakeRpc()
  const manager = new FakeManager(rpc, state)
  const registry = new EngineRuntimeRegistry(manager as unknown as EngineProcessManager, {
    listProjects: () => [PROJECT],
    agentDir,
    laneReadyWaitMs: opts.laneReadyWaitMs,
  })
  return { root, sessionPath, rpc, manager, registry }
}

function holdListenerActive(registry: EngineRuntimeRegistry): boolean {
  const rt = (registry as unknown as { runtimes: Map<string, { offManagerEvent: (() => void) | null }> }).runtimes.get(PROJECT)
  return rt?.offManagerEvent != null
}

const INPUT = { entryId: "n0000001", intent: "resume" as const, expectedLeafId: "leaf-a" }

describe("启动期持有 navigate（分支切换第二批 C2）", () => {
  test("1. starting → 持有（零引擎调用、监听在挂）→ ready → 执行恰好一次，回执带 heldMs", async () => {
    const h = setup("starting")
    try {
      let settled = false
      const p = h.registry.treeNavigate(DURABLE_ID, INPUT).then((r) => {
        settled = true
        return r
      })
      await new Promise((r) => setTimeout(r, 50))
      expect(settled).toBe(false)
      expect(h.rpc.navigateCalls).toBe(0)
      expect(holdListenerActive(h.registry)).toBe(true)
      h.manager.state = "ready"
      h.manager.emitReady(h.sessionPath)
      const result = await p
      expect(result.leafId).toBe("leaf-of-n0000001")
      expect(typeof result.heldMs).toBe("number")
      expect(h.rpc.navigateCalls).toBe(1)
      expect(h.rpc.navigateArgs[0]).toEqual({ targetId: "n0000001", intent: "resume", expectedLeafId: "leaf-a" })
      await new Promise((r) => setTimeout(r, 100))
      expect(h.rpc.navigateCalls).toBe(1)
      expect(holdListenerActive(h.registry)).toBe(false)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("2. 持有中第二个 navigate → 409 already_processing（不持两个）", async () => {
    const h = setup("starting")
    try {
      const first = h.registry.treeNavigate(DURABLE_ID, INPUT)
      await new Promise((r) => setTimeout(r, 30))
      await expect(h.registry.treeNavigate(DURABLE_ID, { entryId: "n0000002", intent: "resume" })).rejects.toMatchObject({
        code: "already_processing",
        status: 409,
      })
      h.manager.state = "ready"
      h.manager.emitReady(h.sessionPath)
      await first
      expect(h.rpc.navigateCalls).toBe(1)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("3. prompt 优先：持有中来了 prompt → 导航 409 superseded，prompt 排队并在 ready 后投递一次，导航零执行", async () => {
    const h = setup("starting")
    try {
      const nav = h.registry.treeNavigate(DURABLE_ID, INPUT)
      const navOutcome = nav.then(
        () => "resolved",
        (err: unknown) => err,
      )
      await new Promise((r) => setTimeout(r, 30))
      const receipt = await h.registry.prompt(DURABLE_ID, { text: "新消息" })
      expect(receipt.queued).toBe(true)
      const err = await navOutcome
      expect(err).toBeInstanceOf(ApiError)
      expect((err as ApiError).code).toBe("superseded")
      expect((err as ApiError).status).toBe(409)
      expect(holdListenerActive(h.registry)).toBe(true) // 排队 prompt 仍需监听
      h.manager.state = "ready"
      h.manager.emitReady(h.sessionPath)
      await vi.waitFor(() => expect(h.rpc.promptCalls).toBe(1), { timeout: 5000 })
      expect(h.rpc.navigateCalls).toBe(0)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("4. 已有排队 prompt 时 navigate → 409 already_processing，不持有", async () => {
    const h = setup("starting")
    try {
      const receipt = await h.registry.prompt(DURABLE_ID, { text: "先到" })
      expect(receipt.queued).toBe(true)
      await expect(h.registry.treeNavigate(DURABLE_ID, INPUT)).rejects.toMatchObject({ code: "already_processing" })
      h.manager.state = "ready"
      h.manager.emitReady(h.sessionPath)
      await vi.waitFor(() => expect(h.rpc.promptCalls).toBe(1), { timeout: 5000 })
      expect(h.rpc.navigateCalls).toBe(0)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("5. 持有中引擎转 unavailable → 立即 503 engine_not_ready（不等 120s）", async () => {
    const h = setup("starting")
    try {
      const nav = h.registry.treeNavigate(DURABLE_ID, INPUT)
      const navOutcome = nav.then(
        () => "resolved",
        (err: unknown) => err,
      )
      await new Promise((r) => setTimeout(r, 30))
      h.manager.emitState(h.sessionPath, "starting", "unavailable")
      const err = await navOutcome
      expect(err).toBeInstanceOf(ApiError)
      expect((err as ApiError).code).toBe("engine_not_ready")
      expect((err as ApiError).status).toBe(503)
      expect(String((err as ApiError).message)).toContain("引擎启动失败")
      expect(holdListenerActive(h.registry)).toBe(false)
      // 迟到 ready 零执行
      h.manager.state = "ready"
      h.manager.emitReady(h.sessionPath)
      await new Promise((r) => setTimeout(r, 50))
      expect(h.rpc.navigateCalls).toBe(0)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("6. 持有满 120s → 503 engine_not_ready 超时回执；迟到 ready 零执行", async () => {
    const h = setup("backoff")
    try {
      vi.useFakeTimers()
      try {
        const nav = h.registry.treeNavigate(DURABLE_ID, INPUT)
        const navOutcome = nav.then(
          () => "resolved",
          (err: unknown) => err,
        )
        // 持有登记在 resolveSession（真实文件 I/O）之后才发生：先等登记落地再推假时钟，
        // 否则定时器排到已推进的时刻之后、永远不在推进窗口内触发
        await vi.waitFor(() => expect(holdListenerActive(h.registry)).toBe(true))
        await vi.advanceTimersByTimeAsync(HELD_NAVIGATE_TIMEOUT_MS - 1_000)
        // 未到期：仍挂起
        let done = false
        void navOutcome.then(() => {
          done = true
        })
        await vi.advanceTimersByTimeAsync(0)
        expect(done).toBe(false)
        await vi.advanceTimersByTimeAsync(1_000)
        const err = await navOutcome
        expect(err).toBeInstanceOf(ApiError)
        expect((err as ApiError).code).toBe("engine_not_ready")
        expect(String((err as ApiError).message)).toContain("超时")
        expect(holdListenerActive(h.registry)).toBe(false)
        h.manager.state = "ready"
        h.manager.emitReady(h.sessionPath)
        await vi.advanceTimersByTimeAsync(5_000)
        expect(h.rpc.navigateCalls).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("7. 冷态（stopped 无车道）navigate 不进持有：同步拉起并立即执行，无 heldMs", async () => {
    const h = setup("stopped")
    try {
      // 排队门判定时 stopped（无车道），随后车道等就绪时已 ready（冷态同步拉起的结局）
      h.manager.stateOverrides = ["stopped", "ready"]
      const result = await h.registry.treeNavigate(DURABLE_ID, INPUT)
      expect(h.manager.ensureRunningCalls).toBe(1)
      expect(h.rpc.navigateCalls).toBe(1)
      expect(result.leafId).toBe("leaf-of-n0000001")
      expect(result.heldMs).toBeUndefined()
      expect(holdListenerActive(h.registry)).toBe(false)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("8. ready 引擎直驱路径零变化（无 heldMs、无监听）", async () => {
    const h = setup("ready")
    try {
      const result = await h.registry.treeNavigate(DURABLE_ID, INPUT)
      expect(h.rpc.navigateCalls).toBe(1)
      expect(result.heldMs).toBeUndefined()
      expect(holdListenerActive(h.registry)).toBe(false)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("9. 登记瞬间恰已 ready（竞态）→ 立即执行不挂等", async () => {
    const h = setup("ready")
    try {
      // 排队门判定时 starting，挂监听后复查时已 ready
      h.manager.stateOverrides = ["starting", "ready"]
      const result = await h.registry.treeNavigate(DURABLE_ID, INPUT)
      expect(h.rpc.navigateCalls).toBe(1)
      expect(typeof result.heldMs).toBe("number")
      expect(holdListenerActive(h.registry)).toBe(false)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })

  test("10. 持有不阻塞同会话其他请求：持有中 messages() 按车道就绪上限到期回 503", async () => {
    const h = setup("starting", { laneReadyWaitMs: 40 })
    try {
      const nav = h.registry.treeNavigate(DURABLE_ID, INPUT)
      void nav.catch(() => undefined)
      await new Promise((r) => setTimeout(r, 20))
      const t0 = Date.now()
      await expect(h.registry.messages(DURABLE_ID)).rejects.toMatchObject({ code: "engine_not_ready" })
      expect(Date.now() - t0).toBeLessThan(2_000)
      h.manager.state = "ready"
      h.manager.emitReady(h.sessionPath)
      await nav
      expect(h.rpc.navigateCalls).toBe(1)
    } finally {
      rmSync(h.root, { recursive: true, force: true })
    }
  })
})
