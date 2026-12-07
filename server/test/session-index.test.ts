// 会话索引（2026-12-06）：构建 / 增量 / 失效重建 / 半行 / 游标失效 / LRU 淘汰，以及
// 读取器（尾窗、翻页、增量、模型切换、压缩记录、树投影）与「逐行解析参考实现」对拍。
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CursorInvalidError,
  PAGE_LIMIT,
  TREE_PREVIEW_CHARS,
  WINDOW_BYTE_CAP,
  contextTokensOf,
  countsTowardWindow,
  parseEntryLine,
  reasoningTokensOf,
} from "../src/adapter/session-line";
import {
  getIndexedSession,
  readTreeEntries,
  resetSessionIndexRegistry,
  sessionIndexStats,
} from "../src/adapter/session-index";
import {
  readAllEntries,
  readCompactionSummaries,
  readEntriesAfter,
  readEntriesBefore,
  readModelChangeEntries,
  readTailEntries,
} from "../src/adapter/session-file";
import type { EngineEntry } from "../src/adapter/engine-adapter";

const tempDirs: string[] = [];
function mkTemp(): string {
  const dir = mkdtempSync(join(tmpdir(), "t-idx-"));
  tempDirs.push(dir);
  return join(dir, "s.jsonl");
}
beforeEach(() => resetSessionIndexRegistry());
afterEach(() => {
  resetSessionIndexRegistry();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function header(id: string): string {
  return JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: "/p" });
}
function msg(i: number, role: "user" | "assistant" | "toolResult" = i % 2 === 0 ? "user" : "assistant", extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "message",
    id: `e${String(i).padStart(5, "0")}`,
    parentId: i === 0 ? null : `e${String(i - 1).padStart(5, "0")}`,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, i)).toISOString(),
    message: { role, content: [{ type: "text", text: `m${i}` }], ...(role === "assistant" ? { usage: { contextUsage: { input: 100 + i, output: 1 }, reasoning: i } } : {}) },
    ...extra,
  });
}
/** custom 条目：data 在前、id/parentId 在后（work-custody 真实形态），考验按结构取 id */
function custom(i: number, payloadId: string): string {
  return JSON.stringify({
    type: "custom",
    customType: "work-custody",
    data: { id: payloadId, key: `delivery:x:${payloadId}`, state: "queued", nested: { id: "deep" } },
    id: `c${String(i).padStart(4, "0")}`,
    parentId: `e${String(i).padStart(5, "0")}`,
    timestamp: "2026-01-01T00:00:01.000Z",
  });
}
function modelChange(i: number, model: string): string {
  return JSON.stringify({ type: "model_change", id: `mc${i}`, parentId: null, timestamp: "2026-01-01T00:00:02.000Z", provider: "p", modelId: model });
}
function compaction(i: number, tokensBefore: number): string {
  return JSON.stringify({ type: "compaction", id: `cp${i}`, parentId: null, timestamp: "2026-01-01T00:00:03.000Z", tokensBefore, usage: { reasoning: 7 } });
}
/** 失败的 assistant 回复（引擎 429 自动重试的落库形态：content 空、stopReason=error） */
function failed(i: number): string {
  return JSON.stringify({
    type: "message",
    id: `f${String(i).padStart(5, "0")}`,
    parentId: `e${String(i).padStart(5, "0")}`,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, i)).toISOString(),
    message: { role: "assistant", content: [], stopReason: "error", errorMessage: "429: rate limited" },
  });
}

// ---------------------------------------------------------------- 参考实现（逐行解析）

function referenceEntries(path: string): { all: EngineEntry[]; lines: string[]; parsed: Array<EngineEntry | null> } {
  const text = readFileSyncUtf8(path);
  const parts = text.split("\n");
  // 末尾残行丢弃（与读取器同约定）
  if (!text.endsWith("\n")) parts.pop();
  else parts.pop(); // 末尾 \n 之后的空串
  const parsed = parts.map((l) => parseEntryLine(l));
  return { all: parsed.filter((e): e is EngineEntry => e !== null), lines: parts, parsed };
}
import { readFileSync } from "node:fs";
function readFileSyncUtf8(p: string): string {
  return readFileSync(p, "utf8");
}
function refWindow(ref: ReturnType<typeof referenceEntries>, endIdx: number): { ids: string[]; hasMore: boolean } {
  const idxs: number[] = [];
  let conversation = 0;
  const hasMoreBefore = (): boolean => ref.parsed.slice(0, idxs[idxs.length - 1]!).some((e) => e !== null);
  for (let i = endIdx; i >= 0; i--) {
    if (ref.parsed[i] === null) continue;
    idxs.push(i);
    // 名额只数对话条目：失败回复与 custom/model_change/compaction 不占（countsTowardWindow）
    if (countsTowardWindow(ref.parsed[i]!)) conversation++;
    if (conversation >= PAGE_LIMIT) return { ids: idxs.map((k) => ref.parsed[k]!.id).reverse(), hasMore: hasMoreBefore() };
    if (sumBytes(ref.lines, idxs) >= WINDOW_BYTE_CAP) return { ids: idxs.map((k) => ref.parsed[k]!.id).reverse(), hasMore: hasMoreBefore() };
  }
  return { ids: idxs.map((k) => ref.parsed[k]!.id).reverse(), hasMore: false };
}
function sumBytes(lines: string[], idxs: number[]): number {
  let s = 0;
  for (const k of idxs) s += Buffer.byteLength(lines[k]!);
  return s;
}

// ---------------------------------------------------------------- 索引生命周期

describe("会话索引：构建、增量、失效", () => {
  test("首次访问构建：header 不计条目，id/parentId/type/偏移按字节精确", async () => {
    const path = mkTemp();
    writeFileSync(path, [header("h1"), msg(0), custom(1, "p-1"), msg(2)].join("\n") + "\n");
    const idx = await getIndexedSession(path);
    expect(idx.entries.map((e) => e.id)).toEqual(["e00000", "c0001", "e00002"]);
    expect(idx.entries[1]!.parentId).toBe("e00001"); // custom 条目的 parentId 取条目自己的，不是 data 里的
    expect(idx.headerLine).toBe(header("h1"));
    expect(sessionIndexStats().builds).toBe(1);
    // 偏移精确：按偏移读回的行就是该条目原文
    for (const e of idx.entries) {
      const buf = Buffer.alloc(e.length);
      const fh = await import("node:fs/promises").then((m) => m.open(path, "r"));
      await fh.read(buf, 0, e.length, e.offset);
      await fh.close();
      expect(parseEntryLine(buf.toString("utf8"))?.id).toBe(e.id);
    }
  });

  test("追加：只补新增行；半行等换行到了才入索引", async () => {
    const path = mkTemp();
    writeFileSync(path, [header("h1"), msg(0), msg(1)].join("\n") + "\n");
    await getIndexedSession(path);
    appendFileSync(path, msg(2) + "\n" + msg(3)); // 末尾半行（无换行）
    let idx = await getIndexedSession(path);
    expect(idx.entries.map((e) => e.id)).toEqual(["e00000", "e00001", "e00002"]);
    expect(idx.size).toBe(Buffer.byteLength(header("h1")) + 1 + Buffer.byteLength(msg(0)) + 1 + Buffer.byteLength(msg(1)) + 1 + Buffer.byteLength(msg(2)) + 1);
    expect(sessionIndexStats().updates).toBe(1);
    appendFileSync(path, "\n");
    idx = await getIndexedSession(path);
    expect(idx.entries.map((e) => e.id)).toEqual(["e00000", "e00001", "e00002", "e00003"]);
    expect(sessionIndexStats()).toMatchObject({ builds: 1, updates: 2, rebuilds: 0 });
    // 增量读到新条目
    const after = await readEntriesAfter(path, "e00002");
    expect(after.entries.map((e) => e.id)).toEqual(["e00003"]);
    expect(after.cursor).toBe("e00003");
  });

  test("追加的半行跨多次增量：半行逐段拼成完整行后才入索引一次", async () => {
    const path = mkTemp();
    writeFileSync(path, [header("h1"), msg(0)].join("\n") + "\n");
    await getIndexedSession(path);
    const line = msg(1);
    appendFileSync(path, line.slice(0, 10));
    await getIndexedSession(path);
    appendFileSync(path, line.slice(10, 40));
    await getIndexedSession(path);
    let idx = await getIndexedSession(path);
    expect(idx.entries.map((e) => e.id)).toEqual(["e00000"]);
    appendFileSync(path, line.slice(40) + "\n");
    idx = await getIndexedSession(path);
    expect(idx.entries.map((e) => e.id)).toEqual(["e00000", "e00001"]);
  });

  test("文件变小（截断/重写）→ 重建", async () => {
    const path = mkTemp();
    writeFileSync(path, [header("h1"), ...Array.from({ length: 30 }, (_, i) => msg(i))].join("\n") + "\n");
    await getIndexedSession(path);
    writeFileSync(path, [header("h1"), msg(0), msg(1)].join("\n") + "\n");
    const idx = await getIndexedSession(path);
    expect(idx.entries).toHaveLength(2);
    // rebuilds 计「判定失效后重建」的次数，builds 计全部整文件建表次数（含重建）
    expect(sessionIndexStats()).toMatchObject({ builds: 2, rebuilds: 1 });
  });

  test("文件被换掉（首行变了，moveSessionFile/rebind）→ 重建；原地改写（首行不变）→ 读回时 id 不符重建一次", async () => {
    const path = mkTemp();
    writeFileSync(path, [header("h1"), msg(0), msg(1)].join("\n") + "\n");
    await getIndexedSession(path);
    writeFileSync(path, [header("h2"), msg(0), msg(1), msg(2)].join("\n") + "\n");
    let idx = await getIndexedSession(path);
    expect(idx.headerLine).toBe(header("h2"));
    expect(idx.entries).toHaveLength(3);
    expect(sessionIndexStats().rebuilds).toBe(1);
    // 原地改写：首行与长度不变、中间条目 id 变了
    const other = msg(1).replace('"e00001"', '"x00001"');
    writeFileSync(path, [header("h2"), msg(0), other, msg(2)].join("\n") + "\n");
    const tail = await readTailEntries(path);
    expect(tail.entries.map((e) => e.id)).toEqual(["e00000", "x00001", "e00002"]);
    expect(sessionIndexStats().staleRetries).toBe(1);
    idx = await getIndexedSession(path);
    expect(idx.byId.has("x00001")).toBe(true);
  });

  test("并发首访共享一次构建", async () => {
    const path = mkTemp();
    writeFileSync(path, [header("h1"), ...Array.from({ length: 50 }, (_, i) => msg(i))].join("\n") + "\n");
    const [a, b] = await Promise.all([getIndexedSession(path), getIndexedSession(path)]);
    expect(a).toBe(b);
    expect(sessionIndexStats().builds).toBe(1);
  });

  test("LRU：超过会话数上限淘汰最近最少使用，再访问重建", async () => {
    const paths = Array.from({ length: 66 }, () => mkTemp());
    for (const [i, p] of paths.entries()) {
      writeFileSync(p, [header(`h${i}`), msg(0)].join("\n") + "\n");
      await getIndexedSession(p);
    }
    const s = sessionIndexStats();
    expect(s.sessions).toBeLessThanOrEqual(64);
    expect(s.evictions).toBeGreaterThanOrEqual(2);
    expect(s.estimatedBytes).toBeGreaterThan(0);
    const first = await getIndexedSession(paths[0]!);
    expect(first.entries).toHaveLength(1); // 被淘汰过的重建后仍正确
    expect(sessionIndexStats().builds).toBeGreaterThan(64);
  }, 30000);

  test("缺失文件：stat ENOENT 原样抛出", async () => {
    await expect(getIndexedSession(join(mkdtempSync(join(tmpdir(), "t-idx-")), "none.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

// ---------------------------------------------------------------- 读取器对拍

describe("读取器：索引路径与参考实现一致", () => {
  function fixture(n: number): string {
    const path = mkTemp();
    const lines: string[] = [header("h1")];
    for (let i = 0; i < n; i++) {
      lines.push(msg(i, i % 3 === 0 ? "user" : i % 3 === 1 ? "assistant" : "toolResult"));
      if (i % 7 === 3) lines.push(modelChange(i, `m${i}`));
      if (i % 11 === 5) lines.push(custom(i, `pay-${i}`));
      if (i % 13 === 7) lines.push(failed(i));
      if (i % 23 === 9) lines.push(compaction(i, 5000 + i));
    }
    lines.push("{corrupt line", ""); // 损坏行 + 末尾空行
    writeFileSync(path, lines.join("\n"));
    return path;
  }

  test("尾窗与连续翻页：逐窗 id 序列、hasMore/oldestId/leafId 与参考一致，翻到底零重复零丢失", async () => {
    const path = fixture(517);
    const ref = referenceEntries(path);
    const lastIdx = ref.parsed.length - 1 - [...ref.parsed].reverse().findIndex((e) => e !== null);
    const expectWindow = (endIdx: number) => refWindow(ref, endIdx);
    let expected = expectWindow(lastIdx);
    let page = await readTailEntries(path);
    const seen: string[] = [];
    for (let guard = 0; guard < 100; guard++) {
      expect(page.entries.map((e) => e.id)).toEqual(expected.ids);
      expect(page.oldestId).toBe(expected.ids[0] ?? null);
      expect(page.hasMore).toBe(expected.hasMore);
      // 上一窗含锚本身作重叠锚（客户端按 id 去重）：已见过的不再计入；窗口从尾往头翻，
      // 前插保持最终文件序
      const fresh = page.entries.map((e) => e.id).filter((id) => !seen.includes(id));
      seen.unshift(...fresh);
      if (!page.hasMore) break;
      const anchorIdx = ref.parsed.findIndex((e) => e?.id === page.oldestId);
      expected = expectWindow(anchorIdx);
      const next = await readEntriesBefore(path, page.oldestId!);
      expect(next.leafId).toBe(page.oldestId); // 翻页窗的 leafId 停在锚
      page = next;
    }
    expect(seen).toEqual(ref.all.map((e) => e.id));
    expect(new Set(seen).size).toBe(seen.length);
  });

  test("尾窗 leafId 为文件末条目；空会话空窗", async () => {
    const path = fixture(30);
    const ref = referenceEntries(path);
    const tail = await readTailEntries(path);
    expect(tail.leafId).toBe(ref.all.at(-1)!.id);
    const empty = mkTemp();
    writeFileSync(empty, header("h") + "\n");
    expect(await readTailEntries(empty)).toEqual({ entries: [], oldestId: null, leafId: null, hasMore: false });
    await expect(readEntriesBefore(empty, "nope")).rejects.toBeInstanceOf(CursorInvalidError);
  });

  test("前向增量：各锚点结果与参考一致；锚为末条时 0 条且回锚；锚不在文件 409", async () => {
    const path = fixture(400);
    const ref = referenceEntries(path);
    for (const at of [0, 1, 5, 37, 199, 216, ref.all.length - 2, ref.all.length - 1]) {
      const anchor = ref.all[at]!;
      const got = await readEntriesAfter(path, anchor.id);
      const expected = ref.all.slice(at + 1);
      expect(got.entries.map((e) => e.id)).toEqual(expected.map((e) => e.id));
      expect(got.cursor).toBe(expected.at(-1)?.id ?? anchor.id);
    }
    await expect(readEntriesAfter(path, "missing")).rejects.toBeInstanceOf(CursorInvalidError);
    await expect(readEntriesAfter(path, "nope")).rejects.toMatchObject({ code: "cursor_invalid" });
  });

  test("模型切换：只回 model_change（文件序），与参考一致", async () => {
    const path = fixture(300);
    const ref = referenceEntries(path);
    const got = await readModelChangeEntries(path);
    expect(got.map((e) => e.id)).toEqual(ref.all.filter((e) => e.type === "model_change").map((e) => e.id));
  });

  test("树投影条目：非 message 只带身份，message 带 role/预览/时间戳，预览截到上限", async () => {
    const path = mkTemp();
    const long = "x".repeat(TREE_PREVIEW_CHARS + 50);
    writeFileSync(
      path,
      [
        header("h"),
        msg(0, "user", { message: { role: "user", content: [{ type: "text", text: long }] } }),
        modelChange(1, "a"),
        msg(2, "assistant", { message: { role: "assistant", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] } }),
        custom(3, "p"),
      ].join("\n") + "\n",
    );
    const entries = await readTreeEntries(path);
    expect(entries.map((e) => [e.type, e.id, e.parentId])).toEqual([
      ["message", "e00000", null],
      ["model_change", "mc1", null],
      ["message", "e00002", "e00001"],
      ["custom", "c0003", "e00003"],
    ]);
    const m0 = entries[0]!.message as { role: string; content: Array<{ text: string }> };
    expect(m0.role).toBe("user");
    expect(m0.content[0]!.text).toHaveLength(TREE_PREVIEW_CHARS);
    const m2 = entries[2]!.message as { role: string; content: Array<{ text: string }> };
    expect(m2.content[0]!.text).toBe("a b");
    expect(typeof entries[1]!.timestamp).toBe("string");
  });

  test("压缩记录：轮数/思考累计/压缩前后水位与逐行解析的参考算法一致", async () => {
    const path = fixture(600);
    const ref = referenceEntries(path);
    // 参考算法：按解析后的条目逐条累计（与旧 readCompactionSummaries 同口径）
    const items: Array<Record<string, unknown>> = [];
    let awaiting = false;
    let users = 0;
    let calls = 0;
    let pu = 0;
    let pc = 0;
    let reasoning = 0;
    for (const e of ref.all) {
      const role = e.type === "message" ? (e.message as { role?: string }).role : undefined;
      if (role === "user") users++;
      else if (role === "assistant") calls++;
      reasoning += reasoningTokensOf(e);
      if (e.type === "compaction") {
        items.push({ id: e.id, tokensBefore: (e.tokensBefore as number) ?? 0, turn: users, modelCalls: calls, turnsSincePrev: users - pu, modelCallsSincePrev: calls - pc });
        pu = users;
        pc = calls;
        awaiting = true;
        continue;
      }
      if (awaiting && role === "assistant" && contextTokensOf(e.message) > 0) {
        items[items.length - 1]!.tokensAfter = contextTokensOf(e.message);
        awaiting = false;
      }
    }
    const got = await readCompactionSummaries(path);
    expect(got.reasoningTokens).toBe(reasoning);
    expect(got.items.length).toBeGreaterThan(0);
    expect(got.items.map((r) => [r.id, r.tokensBefore, r.turn, r.modelCalls, r.turnsSincePrev, r.modelCallsSincePrev])).toEqual(
      items.map((r) => [r.id, r.tokensBefore, r.turn, r.modelCalls, r.turnsSincePrev, r.modelCallsSincePrev]),
    );
    expect(got.items.map((r) => r.tokensAfter)).toEqual(items.map((r) => r.tokensAfter ?? null));
    expect(got.items.every((r) => r.tokensAfter !== null)).toBe(true);
  });

  test("readAllEntries（full=1）不受索引影响，与参考全量一致", async () => {
    const path = fixture(120);
    const ref = referenceEntries(path);
    const all = await readAllEntries(path);
    expect(all.entries.map((e) => e.id)).toEqual(ref.all.map((e) => e.id));
    expect(all.leafId).toBe(ref.all.at(-1)!.id);
  });

  test("多字节字符跨 64KB 分块：偏移与内容不漂移（中文与 emoji 混排）", async () => {
    const path = mkTemp();
    const lines = [header("h")];
    for (let i = 0; i < 400; i++) {
      lines.push(JSON.stringify({ type: "message", id: `u${i}`, parentId: null, timestamp: "t", message: { role: "user", content: [{ type: "text", text: "中文😀".repeat(60) + i }] } }));
    }
    writeFileSync(path, lines.join("\n") + "\n");
    const idx = await getIndexedSession(path);
    expect(idx.entries).toHaveLength(400);
    const tail = await readTailEntries(path);
    expect(tail.entries.at(-1)!.id).toBe("u399");
    const all = await readAllEntries(path);
    expect(all.entries.at(-1)!.id).toBe("u399");
    const after = await readEntriesAfter(path, "u0");
    expect(after.entries).toHaveLength(399);
  });
});
