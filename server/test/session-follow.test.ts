// 会话 jsonl 追加跟随单测（2026-12-11 UA3 发消息卡 9–12 秒定因修复）：整读建基线、
// 按字节只读新增的完整行、残行保留原始字节（多字节字符被切开也不失真）、文件身份不符 /
// 变小 / 短读一律要求整读重建、残行试探口径。
import { afterEach, describe, expect, test } from "vitest";
import { appendFileSync, mkdtempSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { followSessionLines, parseTailLine, readAllSessionLines, type SessionLines } from "../src/api/session-follow";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFile(name: string, content: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "follow-"));
  cleanup.push(dir);
  const path = join(dir, name);
  writeFileSync(path, content);
  return { dir, path };
}

function must(value: SessionLines | null): SessionLines {
  if (value === null) throw new Error("读取返回 null");
  return value;
}

describe("readAllSessionLines：整读建基线", () => {
  test("完整行进 lines，末尾无换行的残行留在 state.tail，offset 停在残行起点", () => {
    const { path } = makeFile("s.jsonl", '{"a":1}\n{"b":2}\n{"c":');
    const r = must(readAllSessionLines(path, statSync(path), "background"));
    expect(r.lines).toEqual(['{"a":1}', '{"b":2}']);
    expect(r.state.tail.toString("utf8")).toBe('{"c":');
    expect(r.state.offset).toBe('{"a":1}\n{"b":2}\n'.length);
  });

  test("以换行结尾 → 无残行，offset 等于文件大小", () => {
    const { path } = makeFile("s.jsonl", '{"a":1}\n\n{"b":2}\n');
    const r = must(readAllSessionLines(path, statSync(path), "background"));
    expect(r.lines).toEqual(['{"a":1}', "", '{"b":2}']);
    expect(r.state.tail.length).toBe(0);
    expect(r.state.offset).toBe(statSync(path).size);
  });

  test("空文件 → 零行零残行，offset 为 0", () => {
    const { path } = makeFile("s.jsonl", "");
    const r = must(readAllSessionLines(path, statSync(path), "background"));
    expect(r.lines).toEqual([]);
    expect(r.state.offset).toBe(0);
    expect(r.state.tail.length).toBe(0);
    expect(r.state.head.length).toBe(0);
  });

  test("残行里的多字节字符保留原始字节，不产生替换符", () => {
    const { path } = makeFile("s.jsonl", '{"a":1}\n{"t":"中文');
    const r = must(readAllSessionLines(path, statSync(path), "background"));
    expect(r.state.tail.equals(Buffer.from('{"t":"中文', "utf8"))).toBe(true);
  });
});

describe("followSessionLines：只读新增的完整行", () => {
  test("追加后只返回新增行，残行跨次拼接", () => {
    const { path } = makeFile("s.jsonl", '{"a":1}\n{"b":');
    const base = must(readAllSessionLines(path, statSync(path), "background"));
    appendFileSync(path, '2}\n{"c":3}\n{"d":4}\n');
    const grown = must(followSessionLines(path, statSync(path), base.state));
    expect(grown.lines).toEqual(['{"b":2}', '{"c":3}', '{"d":4}']);
    expect(grown.state.tail.length).toBe(0);
    expect(grown.state.offset).toBe(statSync(path).size);
  });

  test("多字节字符被读取边界切开：残行保留原始字节，补齐后解码无损", () => {
    const line = JSON.stringify({ type: "message", text: "中文内容🎉" });
    const bytes = Buffer.from(line + "\n", "utf8");
    const cut = bytes.indexOf(Buffer.from("🎉", "utf8")) + 1; // 切在 4 字节字符中间
    const { path } = makeFile("s.jsonl", '{"a":1}\n');
    const base = must(readAllSessionLines(path, statSync(path), "background"));
    appendFileSync(path, bytes.subarray(0, cut));
    const partial = must(followSessionLines(path, statSync(path), base.state));
    expect(partial.lines).toEqual([]);
    expect(partial.state.tail.equals(bytes.subarray(0, cut))).toBe(true);
    expect(parseTailLine(partial.state.tail)).toBeUndefined();
    appendFileSync(path, bytes.subarray(cut));
    const done = must(followSessionLines(path, statSync(path), partial.state));
    expect(done.lines).toEqual([line]);
    expect(done.state.tail.length).toBe(0);
  });

  test("文件未变 → 零新增行，offset 与残行不变", () => {
    const { path } = makeFile("s.jsonl", '{"a":1}\n{"b":');
    const base = must(readAllSessionLines(path, statSync(path), "background"));
    const same = must(followSessionLines(path, statSync(path), base.state));
    expect(same.lines).toEqual([]);
    expect(same.state.offset).toBe(base.state.offset);
    expect(same.state.tail.equals(base.state.tail)).toBe(true);
  });

  test("文件变小 → null（要求整读重建）", () => {
    const { path } = makeFile("s.jsonl", '{"a":1}\n{"b":2}\n{"c":3}\n');
    const base = must(readAllSessionLines(path, statSync(path), "background"));
    truncateSync(path, 8);
    expect(followSessionLines(path, statSync(path), base.state)).toBeNull();
  });

  test("残行区间被截短后重新长回去（两次调用之间没观察到变小）→ null（已见末尾锚点不符）", () => {
    const { path } = makeFile("s.jsonl", '{"a":1}\n{"t":"' + "x".repeat(300) + '"}\n{"b":');
    const base = must(readAllSessionLines(path, statSync(path), "background"));
    expect(base.state.tail.toString("utf8")).toBe('{"b":');
    truncateSync(path, base.state.offset); // 残行被截回上一行末尾
    appendFileSync(path, '{"c":3}\n{"d":4}\n'); // 改写成别的内容并长得比原来长
    expect(statSync(path).size).toBeGreaterThan(base.state.offset + base.state.tail.length);
    expect(followSessionLines(path, statSync(path), base.state)).toBeNull();
    const rebuilt = must(readAllSessionLines(path, statSync(path), "background"));
    expect(rebuilt.lines).toHaveLength(4);
  });

  test("被同开头的另一文件替换（rename，inode 不同）→ null；整读重建后可继续跟随", () => {
    const head = JSON.stringify({ type: "session", id: "s1" }) + "\n";
    const { dir, path } = makeFile("s.jsonl", head + '{"a":1}\n');
    const base = must(readAllSessionLines(path, statSync(path), "background"));
    const other = join(dir, "other.jsonl");
    writeFileSync(other, head + '{"a":1}\n' + '{"x":"' + "y".repeat(5000) + '"}\n');
    renameSync(other, path);
    expect(followSessionLines(path, statSync(path), base.state)).toBeNull();
    const rebuilt = must(readAllSessionLines(path, statSync(path), "background"));
    expect(rebuilt.lines).toHaveLength(3);
    appendFileSync(path, '{"z":9}\n');
    expect(must(followSessionLines(path, statSync(path), rebuilt.state)).lines).toEqual(['{"z":9}']);
  });

  test("同 inode 原地重写成更大且文件头相同 → null（已读位置之前的锚点字节不符）", () => {
    const head = '{"type":"session","id":"s1"}\n';
    const first = head + Array.from({ length: 20 }, (_, i) => JSON.stringify({ i }) + "\n").join("");
    const { path } = makeFile("s.jsonl", first);
    const base = must(readAllSessionLines(path, statSync(path), "background"));
    // writeFileSync 截断重写同一文件：inode 不变、文件头相同、内容不同且更大
    const rewritten = head + Array.from({ length: 60 }, (_, i) => JSON.stringify({ i: i * 7 + 100000 }) + "\n").join("");
    writeFileSync(path, rewritten);
    expect(statSync(path).ino).toBe(base.state.ino);
    expect(followSessionLines(path, statSync(path), base.state)).toBeNull();
  });

  test("stat 之后文件被截短（按过期 stat 跟随 = 短读）→ null", () => {
    const { path } = makeFile("s.jsonl", '{"a":1}\n{"b":2}\n');
    const base = must(readAllSessionLines(path, statSync(path), "background"));
    appendFileSync(path, '{"c":3}\n');
    const st = statSync(path); // 先 stat（此刻文件比基线长）
    truncateSync(path, 5); // 随后文件被截短
    expect(followSessionLines(path, st, base.state)).toBeNull();
  });
});

describe("parseTailLine：残行试探", () => {
  test("残行已是完整 JSON 条目 → 返回解析值；撕裂 / 空白 / 空 → undefined", () => {
    expect(parseTailLine(Buffer.from('{"type":"x"}', "utf8"))).toEqual({ type: "x" });
    expect(parseTailLine(Buffer.from('  {"a":1}  ', "utf8"))).toEqual({ a: 1 });
    expect(parseTailLine(Buffer.from('{"a":', "utf8"))).toBeUndefined();
    expect(parseTailLine(Buffer.from("   ", "utf8"))).toBeUndefined();
    expect(parseTailLine(Buffer.alloc(0))).toBeUndefined();
  });
});
