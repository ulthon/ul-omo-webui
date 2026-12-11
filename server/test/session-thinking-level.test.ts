// 思考档直读单测（2026-12-11，UA3 发消息卡顿修复）：readSessionThinkingLevel 改为增量跟随后
// 的口径回归——取最后一条合法 thinking_level_change、损坏行跳过、追加只读新增部分、残行
// 试探、文件被替换 / 变小后整读重建；关键步骤都与整读对照实现一致。
import { afterEach, describe, expect, test } from "vitest";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearSessionThinkingLevelCache, readSessionThinkingLevel } from "../src/api/engine-runtime";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
  clearSessionThinkingLevelCache();
});

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "thinking-"));
  cleanup.push(dir);
  return dir;
}

function changeLine(level: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: "thinking_level_change", thinkingLevel: level, ...extra });
}

/** 对照实现：改前 readSessionThinkingLevel 的整读口径（无换行末行一并处理） */
function referenceLevel(path: string): string | undefined {
  let level: string | undefined;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.includes("thinking_level_change")) continue;
    try {
      const parsed = JSON.parse(line) as { type?: unknown; thinkingLevel?: unknown } | null;
      if (
        parsed?.type === "thinking_level_change" &&
        typeof parsed.thinkingLevel === "string" &&
        ["low", "high", "max"].includes(parsed.thinkingLevel)
      ) {
        level = parsed.thinkingLevel;
      }
    } catch {
      // 损坏行跳过
    }
  }
  return level;
}

/** 本进程累计读取字节数（/proc/self/io，仅 Linux）；读不到返回 null，断言跳过 */
function rchar(): number | null {
  try {
    const m = /^rchar: (\d+)/m.exec(readFileSync("/proc/self/io", "utf8"));
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

/** 约 200KB 的无关对话条目行 */
function fillerLine(): string {
  return JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(200_000) }] } });
}

describe("readSessionThinkingLevel（增量跟随后的口径回归）", () => {
  test("文件缺失 / 无记录 / 只有损坏或无关行 → undefined", () => {
    const dir = tmpDir();
    expect(readSessionThinkingLevel(join(dir, "missing.jsonl"))).toBeUndefined();
    const path = join(dir, "s.jsonl");
    writeFileSync(path, [JSON.stringify({ type: "message" }), "{ torn thinking_level_change", changeLine("ultra")].join("\n") + "\n");
    expect(readSessionThinkingLevel(path)).toBeUndefined();
    expect(referenceLevel(path)).toBeUndefined();
  });

  test("取最后一条合法档；非法档名与无关的 thinking_level_change 字样行不计", () => {
    const dir = tmpDir();
    const path = join(dir, "s.jsonl");
    writeFileSync(
      path,
      [
        changeLine("low"),
        changeLine("bogus"),
        JSON.stringify({ type: "thinking_level_change" }),
        changeLine("high"),
        JSON.stringify({ type: "message", text: "thinking_level_change" }),
      ].join("\n") + "\n",
    );
    expect(readSessionThinkingLevel(path)).toBe("high");
    expect(referenceLevel(path)).toBe("high");
  });

  test("追加新档位只读新增部分并更新（读取量远小于文件大小）", () => {
    const dir = tmpDir();
    const path = join(dir, "big.jsonl");
    writeFileSync(path, [...Array.from({ length: 40 }, fillerLine), changeLine("low")].join("\n") + "\n");
    const size = statSync(path).size;
    expect(readSessionThinkingLevel(path)).toBe("low");

    const before = rchar();
    appendFileSync(path, fillerLine() + "\n");
    expect(readSessionThinkingLevel(path)).toBe("low");
    appendFileSync(path, changeLine("max") + "\n");
    expect(readSessionThinkingLevel(path)).toBe("max");
    const after = rchar();
    if (before !== null && after !== null) {
      // 新增约 200KB：只读文件头指纹、锚点与新增字节；整读一遍是 size 字节
      expect(after - before).toBeLessThan(size / 10);
    }
  });

  test("撕裂写入：半条不生效；补齐未换行即生效（残行试探）；换行后结论不变；每步与整读一致", () => {
    const dir = tmpDir();
    const path = join(dir, "torn.jsonl");
    writeFileSync(path, changeLine("low") + "\n");
    expect(readSessionThinkingLevel(path)).toBe("low");

    const next = changeLine("high");
    const cut = Math.floor(next.length / 2);
    appendFileSync(path, next.slice(0, cut));
    expect(readSessionThinkingLevel(path)).toBe("low");
    expect(referenceLevel(path)).toBe("low");

    appendFileSync(path, next.slice(cut)); // 条目完整但还没换行
    expect(readSessionThinkingLevel(path)).toBe("high");
    expect(referenceLevel(path)).toBe("high");

    appendFileSync(path, "\n");
    expect(readSessionThinkingLevel(path)).toBe("high");
    expect(referenceLevel(path)).toBe("high");
  });

  test("文件被替换（rename 同开头）→ 以新文件为准；清缓存后重建结论不变", () => {
    const dir = tmpDir();
    const head = JSON.stringify({ type: "session", id: "s1" }) + "\n";
    const path = join(dir, "s.jsonl");
    writeFileSync(path, head + changeLine("low") + "\n");
    expect(readSessionThinkingLevel(path)).toBe("low");

    const other = join(dir, "other.jsonl");
    writeFileSync(other, head + JSON.stringify({ type: "message" }) + "\n" + changeLine("max") + "\n");
    renameSync(other, path);
    expect(readSessionThinkingLevel(path)).toBe("max");
    clearSessionThinkingLevelCache();
    expect(readSessionThinkingLevel(path)).toBe("max");
  });

  test("文件变小 → 整读重建，结论以当前内容为准", () => {
    const dir = tmpDir();
    const path = join(dir, "s.jsonl");
    writeFileSync(path, changeLine("low") + "\n" + changeLine("max") + "\n");
    expect(readSessionThinkingLevel(path)).toBe("max");
    truncateSync(path, changeLine("low").length + 1);
    expect(readSessionThinkingLevel(path)).toBe("low");
  });
});
