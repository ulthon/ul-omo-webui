/**
 * 单测共享 mock：FakeRpcClient（mock 子进程事件面）与 MemProbe（内存 /proc 替身）。
 * 本文件不被 bun test 当测试执行（无 *.test. 命名）。
 */

import { type RpcClientEvent, type RpcClientOptions, type EngineClientLike } from "../src/engine/process-manager"
import type { ProcProbe } from "../src/engine/orphan-reaper"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

export type WireEvent = RpcClientEvent | (Record<string, unknown> & { type: string })

/** mock 子进程：可手动 emit wire 事件、crash() 模拟 transport 断开、控制健康检查与 stop 行为。
 * 会话绑定 open（2026-11-27 起就绪试写门禁并入绑定 open，不再另开探针会话）：默认以
 * 「健康引擎」姿态处理——绑定文件不存在则真实写盘（引擎在 open 时创建会话文件）+ 规范
 * 响应；可编程切换认领不落盘/垃圾响应/挂死/认领其它路径四种病态，以及「引擎未应答」
 * 超时（启动看进展回归，前 N 次抛应答超时）。 */
export class FakeRpcClient implements EngineClientLike {
  static nextPid = 5000

  readonly spawnOpts: RpcClientOptions
  process: { pid: number }
  started = false
  stopCount = 0
  /** stop() 挂死不返回（测优雅关停兜底强杀路径）。 */
  stopHang = false
  /** 健康检查前 N 次 ping 抛超时（默认 0）。 */
  probeFailures = 0
  /** 健康检查永久失败（测轮询超限）。 */
  probeAlwaysFail = false
  /** send 永不落定（测健康守卫 ping 超时臂）。 */
  probeHang = false
  probeAttempts = 0
  /** 会话绑定 open：认领成功但不写盘（omo-ai 5.1.158 起引擎懒落盘：新会话首条消息前文件不存在）。 */
  bindClaimOnly = false
  /** 会话绑定 open：回垃圾响应（非规范结构）。 */
  bindOpenGarbage = false
  /** 会话绑定 open：挂死不落定。 */
  bindOpenHang = false
  /** 会话绑定 open：认领到其它路径（误导性成功）。 */
  bindClaimOtherPath = false
  /** 会话绑定 open：前 N 次抛「引擎未应答」超时（senpi rpc 客户端 30s 应答上限的线上形态）。 */
  boundOpenReplyTimeouts = 0
  /** 会话绑定 open：超时之后的 open 被宿主拒 session_path_in_use（自己上一次打开还在处理中，
   *  2026-11-30 隔离实例实测形态）。true = 一直拒；数字 = 拒这么多次后放行（迟到打开完成）。 */
  bindInUseAfterTimeout: boolean | number = false
  /** 会话绑定 open：超时之后的 open 被宿主拒 retirement_store_unavailable（senpi 2026.12.3 起 open 前先取
   *  会话退休锁且持有到打开完成，自己上一次打开还在处理时重发撞锁的形态，2026-12-05 UA3 实录）。
   *  true = 一直拒；数字 = 拒这么多次后放行（迟到打开完成）。action 由 bindRetirementAction 定。 */
  bindRetirementLockAfterTimeout: boolean | number = false
  /** 会话绑定 open：不管有没有先行超时，每次 open 都拒 retirement_store_unavailable（首发即撞锁 / 存储坏了）。 */
  bindRetirementRefuse = false
  /** retirement_store_unavailable 拒绝里带的 errorData.action（缺省取锁路径的 check_retirement_store_and_retry）。 */
  bindRetirementAction = "check_retirement_store_and_retry"
  /** 会话绑定 open：宿主立刻拒 session_held（会话正被另一个引擎进程占住，带占用者 pid 与目录）。 */
  bindHeld = false
  private timedOut = false
  /** 会话绑定 open 收到的 sessionPath（重发计数）。 */
  readonly boundOpened: string[] = []

  private listeners: Array<(e: RpcClientEvent) => void> = []
  private disconnectCb: ((error: unknown) => void) | undefined

  constructor(opts: RpcClientOptions) {
    this.spawnOpts = opts
    this.process = { pid: ++FakeRpcClient.nextPid }
    this.disconnectCb = opts.onDisconnect as ((error: unknown) => void) | undefined
  }

  get pid(): number {
    return this.process.pid
  }

  async start(): Promise<void> {
    this.started = true
  }

  async stop(): Promise<void> {
    this.stopCount++
    if (this.stopHang) return new Promise<void>(() => {})
    this.started = false
  }

  onEvent(listener: (e: RpcClientEvent) => void): () => void {
    this.listeners.push(listener)
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener)
    }
  }

  emit(event: WireEvent): void {
    for (const l of [...this.listeners]) l(event as RpcClientEvent)
  }

  /** 模拟引擎子进程被杀（transport 断开）。 */
  crash(reason = "Agent process exited (code=null signal=SIGKILL)"): void {
    this.started = false
    this.disconnectCb?.(new Error(reason))
  }

  async send(message: unknown): Promise<{ success: boolean; data: unknown }> {
    const msg = message as { type?: string; sessionPath?: string }
    // 会话绑定 open 面：独立于健康检查计数（probeAttempts 语义保持不变）
    if (msg?.type === "open_session") {
      const sessionPath = String(msg.sessionPath ?? "")
      this.boundOpened.push(sessionPath)
      if (this.boundOpenReplyTimeouts > 0) {
        this.boundOpenReplyTimeouts -= 1
        this.timedOut = true
        throw engineReplyTimeoutError("open_session")
      }
      if (this.bindInUseAfterTimeout && this.timedOut) {
        // 数字 = 拒这么多次后放行（迟到的打开已完成）；true = 一直拒
        const remaining = typeof this.bindInUseAfterTimeout === "number" ? this.bindInUseAfterTimeout : Infinity
        if (remaining > 0) {
          if (remaining !== Infinity) this.bindInUseAfterTimeout = remaining - 1
          return { success: false, data: {}, error: "session_path_in_use" } as unknown as { success: boolean; data: unknown }
        }
      }
      const retirementRefusal = () =>
        ({
          success: false,
          data: {},
          error: "retirement_store_unavailable",
          errorData: { store: "retired-sessions", action: this.bindRetirementAction },
        }) as unknown as { success: boolean; data: unknown }
      if (this.bindRetirementRefuse) return retirementRefusal()
      if (this.bindRetirementLockAfterTimeout && this.timedOut) {
        const remaining = typeof this.bindRetirementLockAfterTimeout === "number" ? this.bindRetirementLockAfterTimeout : Infinity
        if (remaining > 0) {
          if (remaining !== Infinity) this.bindRetirementLockAfterTimeout = remaining - 1
          return retirementRefusal()
        }
      }
      if (this.bindHeld) {
        return {
          success: false,
          data: {},
          error: "session_held",
          errorData: { holders: [{ pid: 4242, cwd: "/x/proj", host_instance: "h1" }] },
        } as unknown as { success: boolean; data: unknown }
      }
      if (this.bindOpenHang) return new Promise(() => {})
      if (this.bindOpenGarbage) {
        return { success: true, data: { html: "<html>garbage</html>" } }
      }
      const claimed = this.bindClaimOtherPath ? sessionPath.replace(/\.jsonl$/, "-other.jsonl") : sessionPath
      if (!this.bindClaimOnly && !existsSync(claimed)) {
        mkdirSync(dirname(claimed), { recursive: true })
        writeFileSync(claimed, `${JSON.stringify({ type: "session", version: 3, id: "s-x", cwd: this.spawnOpts.cwd })}\n`)
      }
      return { success: true, data: { sessionId: "rpc-x", state: { sessionId: "d-x", sessionFile: claimed } } }
    }
    this.probeAttempts++
    if (this.probeHang) return new Promise(() => {})
    if (this.probeAlwaysFail || this.probeAttempts <= this.probeFailures) {
      throw new Error(`request deadline exceeded (${JSON.stringify(message)})`)
    }
    return { success: true, data: { engineVersion: "test" } }
  }

  getStderr(): string {
    return ""
  }
}

/** senpi rpc 客户端等宿主应答超时的错误形态（RpcRequestTimeoutError：code 与报文双特征）。 */
export function engineReplyTimeoutError(command: string): Error {
  const err = new Error(`Timeout waiting for response to ${command}. Stderr: OmO Native: model profile 'daily-normal' (Daily · Normal) has no available model`)
  err.name = "RpcRequestTimeoutError"
  return Object.assign(err, { code: "rpc_request_timeout" })
}

/** 内存进程表：map 里存在即存活，signal 后移除。 */
export class MemProbe implements ProcProbe {
  readonly procs = new Map<number, { cwd?: string; argv?: string[]; zombie?: boolean }>()
  readonly signals: Array<{ pid: number; sig: NodeJS.Signals }> = []
  /** 可配置的进程常驻内存（kB），rssKb 的取值来源（启动日志回归）。 */
  readonly rssKbByPid = new Map<number, number>()
  /** 可配置的进程累计 CPU 时间（时钟滴答），cpuTicks 的取值来源（启动看进展回归）；
   *  缺席 = 读不到（模拟无 /proc 平台），由用例按需递增模拟“在干活”。 */
  readonly cpuTicksByPid = new Map<number, number>()

  add(pid: number, info: { cwd?: string; argv?: string[]; zombie?: boolean } = {}): void {
    this.procs.set(pid, info)
  }

  alive(pid: number): boolean {
    const p = this.procs.get(pid)
    return !!p && !p.zombie
  }

  cwd(pid: number): string | undefined {
    return this.procs.get(pid)?.cwd
  }

  argv(pid: number): string[] | undefined {
    return this.procs.get(pid)?.argv
  }

  listPids(): number[] {
    return [...this.procs.keys()]
  }

  signal(pid: number, sig: NodeJS.Signals): void {
    this.signals.push({ pid, sig })
    this.procs.delete(pid)
  }

  rssKb(pid: number): number | undefined {
    return this.rssKbByPid.get(pid)
  }

  cpuTicks(pid: number): number | undefined {
    return this.cpuTicksByPid.get(pid)
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}
