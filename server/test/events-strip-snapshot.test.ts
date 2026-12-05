// message_update 整份快照剥离（2026-12-05）：EventBus.publish 进桥前剥掉
// assistantMessageEvent.partial 与顶层 message，只留增量；其余帧与字段原样。
// 只断言结构化字段与引用身份（原对象不被改写、非 message_update 帧返回同一引用）。
import { describe, expect, test } from "vitest"
import { EventBus, stripMessageUpdateSnapshot } from "../src/engine/events"

function updateFixture() {
  return {
    type: "message_update",
    sessionId: "rpc-1",
    assistantMessageEvent: {
      type: "thinking_delta",
      contentIndex: 0,
      delta: "好",
      partial: { role: "assistant", content: [{ type: "thinking", thinking: "x".repeat(10_000) }] },
    },
    message: { role: "assistant", content: [{ type: "thinking", thinking: "x".repeat(10_000) }] },
  }
}

describe("stripMessageUpdateSnapshot", () => {
  test("剥掉 partial 与 message，保留 type/contentIndex/delta 与其余字段；原对象不被改写", () => {
    const original = updateFixture()
    const out = stripMessageUpdateSnapshot(original)
    expect(out).not.toBe(original)
    expect("message" in out).toBe(false)
    expect("partial" in (out as { assistantMessageEvent: object }).assistantMessageEvent).toBe(false)
    expect(out).toMatchObject({
      type: "message_update",
      sessionId: "rpc-1",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "好" },
    })
    // 原对象原样：引擎侧对象不被就地改写
    expect(original.message).toBeDefined()
    expect(original.assistantMessageEvent.partial).toBeDefined()
  })

  test("只带其中一个快照字段的帧同样处理；两个都没有则返回同一引用", () => {
    const onlyMessage = { type: "message_update", sessionId: "rpc-1", assistantMessageEvent: { delta: "a" }, message: { role: "assistant" } }
    const out1 = stripMessageUpdateSnapshot(onlyMessage)
    expect("message" in out1).toBe(false)
    expect(out1.assistantMessageEvent).toEqual({ delta: "a" })

    const lean = { type: "message_update", sessionId: "rpc-1", assistantMessageEvent: { delta: "a" } }
    expect(stripMessageUpdateSnapshot(lean)).toBe(lean)
  })

  test("非 message_update 帧（如 message_end 带 message 快照）原样返回同一引用", () => {
    const end = { type: "message_end", sessionId: "rpc-1", message: { role: "assistant", content: [] } }
    expect(stripMessageUpdateSnapshot(end)).toBe(end)
  })
})

describe("EventBus.publish 对 message_update 的剥离", () => {
  test("订阅者与重放缓冲拿到的都是剥后帧，游标与顺序不变", () => {
    const bus = new EventBus({ capacity: 8 })
    const seen: unknown[] = []
    bus.subscribe((e) => seen.push(e.event))
    const original = updateFixture()
    bus.publish("/proj", original as never, "/proj/s1.jsonl")
    bus.publish("/proj", { type: "message_end", sessionId: "rpc-1", message: { role: "assistant" } } as never, "/proj/s1.jsonl")

    const replayed = bus.replay(0)
    expect(replayed.gap).toBe(false)
    expect(replayed.events.map((e) => e.id)).toEqual([1, 2])
    const stripped = replayed.events[0].event as Record<string, unknown>
    expect("message" in stripped).toBe(false)
    expect("partial" in (stripped.assistantMessageEvent as object)).toBe(false)
    expect(stripped.assistantMessageEvent).toMatchObject({ delta: "好", contentIndex: 0 })
    // 扇出与缓冲是同一对象（按引用存），不是两份拷贝
    expect(seen[0]).toBe(stripped)
    // message_end 帧原样
    expect((replayed.events[1].event as { message?: unknown }).message).toBeDefined()
    // 引擎原对象未被改写
    expect(original.message).toBeDefined()
    expect(original.assistantMessageEvent.partial).toBeDefined()
  })
})
