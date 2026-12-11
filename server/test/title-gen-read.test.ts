/**
 * 标题生成的会话文件读取只读首尾、不整读（2026-12-11 弱网排查后修）：自动路径每个回合落定
 * 都会读一次会话头，此前是整读会话文件。断言两件事：分块首读/尾部直读的结果与整读解析
 * （parseSessionHead / parseSessionTail）逐字段一致；读取字节数有界（用计数过的 readSync）。
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as fs from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SESSION_HEAD_BYTES,
  SESSION_TAIL_CHARS,
  parseSessionHead,
  parseSessionTail,
  readSessionHead,
  readSessionTail,
} from "../src/title-gen";

const state = vi.hoisted(() => ({ readBytes: 0 }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readSync: (...args: unknown[]) => {
      const n = (actual.readSync as (...a: unknown[]) => number)(...args);
      state.readBytes += n;
      return n;
    },
  };
});

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "title-gen-read-"));
  state.readBytes = 0;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

let seq = 0;
const id = () => (seq++).toString(16).padStart(8, "0");
const header = () => ({ type: "session", version: 3, id: "sess-1", timestamp: "2026-12-01T00:00:00.000Z", cwd: "/p" });
const msg = (role: "user" | "assistant", content: unknown) => ({
  type: "message", id: id(), parentId: null, timestamp: "2026-12-01T00:01:00.000Z", message: { role, content },
});
const blob = (bytes: number) => ({ type: "custom", customType: "diag.blob", id: id(), data: { blob: "x".repeat(bytes) } });

function write(name: string, lines: unknown[], trailingNewline = true): string {
  const file = join(dir, name);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + (trailingNewline && lines.length > 0 ? "\n" : ""));
  return file;
}

const whole = (file: string) => fs.readFileSync(file, "utf8");

describe("首部直读", () => {
  test("常规文件：与整读解析逐字段一致（末行有无换行各一）", () => {
    const lines = [header(), { type: "model_change", id: id() }, msg("user", "帮我看一下这个问题"), msg("assistant", [{ type: "toolCall", name: "read" }]), blob(3000), msg("assistant", [{ type: "text", text: "我看到了" }]), msg("user", "继续")];
    for (const trailing of [true, false]) {
      const file = write(trailing ? "a.jsonl" : "b.jsonl", lines, trailing);
      expect(readSessionHead(file)).toEqual(parseSessionHead(whole(file)));
    }
    expect(readSessionHead(join(dir, "a.jsonl"))).toEqual({ durableId: "sess-1", userText: "帮我看一下这个问题", assistantText: "我看到了", hasAssistant: true });
  });

  test("大会话：三样找齐即停，读取量有界", () => {
    const file = write("big.jsonl", [header(), msg("user", "开头的问题"), msg("assistant", "开头的回答"), ...Array.from({ length: 60 }, () => blob(100 * 1024))]);
    expect(fs.statSync(file).size).toBeGreaterThan(5 * 1024 * 1024);
    state.readBytes = 0;
    expect(readSessionHead(file)).toEqual(parseSessionHead(whole(file)));
    expect(state.readBytes).toBeLessThanOrEqual(2 * 64 * 1024);
  });

  test("首条带文本的 assistant 消息在上限之外：按上限截止，不整读", () => {
    // 上限内只有工具调用（无文本）的 assistant 消息，用大块 custom 条目把体积堆过 1MB
    const padding: unknown[] = [];
    for (let i = 0; i < 130; i++) padding.push(msg("assistant", [{ type: "toolCall", name: "read" }]), blob(8 * 1024));
    const file = write("late.jsonl", [header(), msg("user", "问题"), ...padding, msg("assistant", "很晚才出现的回答")]);
    state.readBytes = 0;
    const head = readSessionHead(file);
    expect(state.readBytes).toBeLessThanOrEqual(SESSION_HEAD_BYTES + 64 * 1024);
    expect(state.readBytes).toBeLessThan(fs.statSync(file).size);
    expect(head).toEqual({ durableId: "sess-1", userText: "问题", assistantText: null, hasAssistant: true });
    expect(parseSessionHead(whole(file))?.assistantText).toBe("很晚才出现的回答"); // 整读本来能找到：上限是有意的取舍
  });

  test("空文件、缺失文件返回 null", () => {
    const empty = write("empty.jsonl", []);
    expect(readSessionHead(empty)).toBeNull();
    expect(readSessionHead(join(dir, "missing.jsonl"))).toBeNull();
  });
});

describe("尾部直读", () => {
  test("大会话：末尾素材与整读解析一致，读取量有界", () => {
    const longText = "很长的回答。".repeat(6000); // 约 108KB：末尾 8000 字符整段落在它里面
    const file = write("big.jsonl", [header(), msg("user", "开头的问题"), ...Array.from({ length: 60 }, () => blob(100 * 1024)), msg("user", "最后的问题"), msg("assistant", "最后的短回答"), msg("assistant", [{ type: "text", text: longText }])]);
    state.readBytes = 0;
    // 末尾 8000 字符整段落在长回答那一条里面：尾段里没有一条完整消息，两样都取不到（与整读口径一致）
    const tail = readSessionTail(file);
    expect(tail).toEqual(parseSessionTail(whole(file)));
    expect(tail).toEqual({ durableId: "sess-1", userText: null, assistantText: null });
    expect(state.readBytes).toBeLessThanOrEqual(SESSION_TAIL_CHARS * 4 + 64 * 1024 + 1024);
    expect(state.readBytes).toBeGreaterThan(SESSION_TAIL_CHARS * 4);
  });

  test("末尾素材在末段之内：最后一条 user 与 assistant 文本都取到", () => {
    const file = write("end.jsonl", [header(), msg("user", "开头的问题"), ...Array.from({ length: 60 }, () => blob(100 * 1024)), msg("user", "最后的问题"), msg("assistant", "最后的短回答")]);
    state.readBytes = 0;
    const tail = readSessionTail(file);
    expect(tail).toEqual(parseSessionTail(whole(file)));
    expect(tail).toEqual({ durableId: "sess-1", userText: "最后的问题", assistantText: "最后的短回答" });
    expect(state.readBytes).toBeLessThanOrEqual(SESSION_TAIL_CHARS * 4 + 64 * 1024 + 1024);
  });

  test("小文件与末行无换行：与整读解析一致", () => {
    const lines = [header(), msg("user", "问题"), msg("assistant", "回答")];
    for (const trailing of [true, false]) {
      const file = write(trailing ? "s.jsonl" : "t.jsonl", lines, trailing);
      expect(readSessionTail(file)).toEqual(parseSessionTail(whole(file)));
    }
    expect(readSessionTail(write("empty.jsonl", []))).toBeNull();
    expect(readSessionTail(join(dir, "missing.jsonl"))).toBeNull();
  });
});
