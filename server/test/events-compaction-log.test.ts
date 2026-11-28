// 压缩生命周期帧留痕（2026-11-28）：EventBus.publish 对 compaction_start/progress/end
// 记 info 级 [compact] frame（type/reason/status/wire/sp 原样透出），其余帧零输出。
// 手动 /compact（reason=manual）与自动压缩的帧是否到达事件桥、带不带会话身份，据此
// 与前端 fe.run 同型帧对照。只断言 logger 环形缓冲里的结构化字段。
import { describe, expect, test } from "vitest"
import { EventBus } from "../src/engine/events"
import { log } from "../src/obs/logger"

function compactFrames() {
  return log.entries().filter((e) => e.mod === "compact" && e.ev === "frame")
}

describe("EventBus.publish 压缩帧留痕", () => {
  test("compaction_start/end 各记一行 info，字段原样；中间的普通帧不留痕", () => {
    const bus = new EventBus({ capacity: 8 })
    const before = compactFrames().length
    bus.publish("/proj", { type: "compaction_start", reason: "manual", sessionId: "rpc-2" } as never, "/proj/s1.jsonl")
    bus.publish("/proj", { type: "message_update", sessionId: "rpc-2" } as never, "/proj/s1.jsonl")
    bus.publish("/proj", { type: "compaction_end", status: "completed" } as never, "/proj/s1.jsonl")

    const hits = compactFrames().slice(before)
    expect(hits.map((e) => e.f?.type)).toEqual(["compaction_start", "compaction_end"])
    expect(hits.every((e) => e.lvl === "info")).toBe(true)
    expect(hits[0].f).toMatchObject({ reason: "manual", sp: "/proj/s1.jsonl", wire: "rpc-2" })
    expect(hits[0].f?.status).toBeUndefined()
    expect(hits[1].f).toMatchObject({ status: "completed", sp: "/proj/s1.jsonl" })
    expect(hits[1].f?.reason).toBeUndefined()
    expect(hits[1].f?.wire).toBeUndefined()
  })

  test("不带会话身份的压缩帧同样留痕：wire/sp 为空（前端路由门丢帧的服务端侧证据）", () => {
    const bus = new EventBus({ capacity: 8 })
    const before = compactFrames().length
    bus.publish("/proj", { type: "compaction_start", reason: "threshold" } as never)
    const hit = compactFrames().slice(before)
    expect(hit).toHaveLength(1)
    expect(hit[0].f).toMatchObject({ type: "compaction_start", reason: "threshold" })
    expect(hit[0].f?.wire).toBeUndefined()
    expect(hit[0].f?.sp).toBeUndefined()
  })
})
