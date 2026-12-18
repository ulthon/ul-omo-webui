// 路径模式窗口（B1，2026-12-17 分支切换第一批）：从叶沿父链取段的读取器——线性链与
// 文件序尾窗一致、分叉后只含叶的祖先链、叶为簿记条目、断链/自环、锚翻页、游标失效。
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CursorInvalidError, PAGE_LIMIT } from "../src/adapter/session-line";
import { readPathEntries, readTailEntries } from "../src/adapter/session-file";
import { resetSessionIndexRegistry } from "../src/adapter/session-index";

const tempDirs: string[] = [];
function mkFile(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "t-pathwin-"));
  tempDirs.push(dir);
  const p = join(dir, "s.jsonl");
  writeFileSync(p, lines.join("\n") + "\n");
  return p;
}
beforeEach(() => resetSessionIndexRegistry());
afterEach(() => {
  resetSessionIndexRegistry();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function header(): string {
  return JSON.stringify({ type: "session", version: 3, id: "s-path", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/p" });
}
/** 显式 id/parentId 的 message 行 */
function m(id: string, parentId: string | null, text = id): string {
  return JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role: id.startsWith("u") ? "user" : "assistant", content: [{ type: "text", text }] },
  });
}
function custom(id: string, parentId: string | null): string {
  return JSON.stringify({ type: "custom", customType: "bookkeeping", id, parentId, timestamp: "2026-01-01T00:00:01.000Z", data: {} });
}

describe("readPathEntries（路径模式窗口）", () => {
  test("线性链：路径窗与文件序尾窗逐条一致，leafId=末条，fileTailId=末条", async () => {
    const lines = [header(), ...Array.from({ length: 30 }, (_, i) => m(`e${i}`, i === 0 ? null : `e${i - 1}`))];
    const p = mkFile(lines);
    const tail = await readTailEntries(p);
    const path = await readPathEntries(p, {});
    expect(path.entries.map((e) => e.id)).toEqual(tail.entries.map((e) => e.id));
    expect(path.leafId).toBe("e29");
    expect(path.fileTailId).toBe("e29");
    expect(path.hasMore).toBe(false);
    expect(path.pathTruncated).toBe(false);
    expect(path.oldestId).toBe("e0");
  });

  test("分叉：文件序 [e0..e4, a1, a2, b1, b2, b3]，叶在各分支上只含自己的祖先链，不含兄弟", async () => {
    const lines = [
      header(),
      m("e0", null), m("e1", "e0"), m("e2", "e1"), m("e3", "e2"), m("e4", "e3"),
      m("a1", "e4"), m("a2", "a1"),
      m("b1", "e4"), m("b2", "b1"), m("b3", "b2"),
    ];
    const p = mkFile(lines);
    const leafA = await readPathEntries(p, { leafId: "a2" });
    expect(leafA.entries.map((e) => e.id)).toEqual(["e0", "e1", "e2", "e3", "e4", "a1", "a2"]);
    const leafBMid = await readPathEntries(p, { leafId: "b1" });
    expect(leafBMid.entries.map((e) => e.id)).toEqual(["e0", "e1", "e2", "e3", "e4", "b1"]);
    expect(leafBMid.leafId).toBe("b1");
    expect(leafBMid.fileTailId).toBe("b3"); // cursor 与叶解耦：文件末条
    const tailDefault = await readPathEntries(p, {});
    expect(tailDefault.entries.map((e) => e.id)).toEqual(["e0", "e1", "e2", "e3", "e4", "b1", "b2", "b3"]);
  });

  test("叶为簿记条目（导航后引擎追加的绑定条目在文件尾）：路径含其可见祖先", async () => {
    const lines = [header(), m("e0", null), m("a1", "e0"), m("b1", "e0"), custom("bk1", "a1")];
    const p = mkFile(lines);
    const win = await readPathEntries(p, {});
    expect(win.entries.map((e) => e.id)).toEqual(["e0", "a1", "bk1"]);
    expect(win.leafId).toBe("bk1");
  });

  test("断链：parentId 指向不在索引的条目 → 已收段 + pathTruncated + hasMore=false", async () => {
    const lines = [header(), m("e0", null), m("e1", "ghost")];
    const p = mkFile(lines);
    const win = await readPathEntries(p, { leafId: "e1" });
    expect(win.entries.map((e) => e.id)).toEqual(["e1"]);
    expect(win.pathTruncated).toBe(true);
    expect(win.hasMore).toBe(false);
  });

  test("自环：parentId 指向自身不死循环，返回该条且无更早", async () => {
    const lines = [header(), m("e0", null), m("x1", "x1")];
    const p = mkFile(lines);
    const win = await readPathEntries(p, { leafId: "x1" });
    expect(win.entries.map((e) => e.id)).toEqual(["x1"]);
    expect(win.hasMore).toBe(false);
  });

  test("叶不在索引 → CursorInvalidError", async () => {
    const p = mkFile([header(), m("e0", null)]);
    await expect(readPathEntries(p, { leafId: "nope" })).rejects.toBeInstanceOf(CursorInvalidError);
  });

  test("锚翻页：300 条线性链，首窗 PAGE_LIMIT 条 hasMore=true，沿 before 取到根，并集完整无重叠", async () => {
    const n = 300;
    const lines = [header(), ...Array.from({ length: n }, (_, i) => m(`e${String(i).padStart(3, "0")}`, i === 0 ? null : `e${String(i - 1).padStart(3, "0")}`))];
    const p = mkFile(lines);
    const first = await readPathEntries(p, {});
    expect(first.entries.length).toBe(PAGE_LIMIT);
    expect(first.hasMore).toBe(true);
    expect(first.oldestId).toBe(`e${String(n - PAGE_LIMIT).padStart(3, "0")}`);
    const ids: string[] = [];
    let anchor: string | null = first.oldestId;
    let page = first;
    let guard = 0;
    while (anchor && guard++ < 10) {
      ids.unshift(...page.entries.map((e) => e.id));
      if (!page.hasMore) break;
      page = await readPathEntries(p, { beforeId: anchor });
      anchor = page.oldestId;
    }
    expect(ids.length).toBe(n);
    expect(new Set(ids).size).toBe(n);
    expect(ids[0]).toBe("e000");
    expect(ids.at(-1)).toBe(`e${String(n - 1).padStart(3, "0")}`);
  });

  test("锚不在叶的祖先链上 → CursorInvalidError；锚为叶自身时窗口从其父代起", async () => {
    const lines = [header(), m("e0", null), m("a1", "e0"), m("b1", "e0")];
    const p = mkFile(lines);
    await expect(readPathEntries(p, { leafId: "b1", beforeId: "a1" })).rejects.toBeInstanceOf(CursorInvalidError);
    const selfAnchored = await readPathEntries(p, { leafId: "b1", beforeId: "b1" });
    expect(selfAnchored.entries.map((e) => e.id)).toEqual(["e0"]);
    expect(selfAnchored.leafId).toBe("b1");
  });

  test("兄弟摘要（B4）：路径上分叉点所在组按生效父归一，含不在窗内的兄弟与嫁接链下的兄弟，按文件序", async () => {
    // e0 → e1 分叉：a1（直连）、b1（直连）、g1（经簿记 g-bk 嫁接到 e1 下）；a1 下再分 c1/c2
    const lines = [
      header(),
      m("e0", null), m("e1", "e0"),
      m("a1", "e1"),
      custom("g-bk", "e1"), m("g1", "g-bk"),
      m("b1", "e1"),
      m("c1", "a1"), m("c2", "a1"),
    ];
    const p = mkFile(lines);
    const win = await readPathEntries(p, { leafId: "a1" });
    expect(win.entries.map((e) => e.id)).toEqual(["e0", "e1", "a1"]);
    expect(win.siblings).toHaveLength(1);
    const group = win.siblings[0]!;
    expect(group.key).toBe("e1");
    expect(group.members.map((x) => x.id)).toEqual(["a1", "g1", "b1"]);
    expect(group.members[0]).toMatchObject({ role: "assistant", parentId: "e1", index: 2 });
    expect(group.members[1]).toMatchObject({ parentId: "g-bk" });
    // 叶落在 c2：路径上 a1 所在组照给（a1 在路径上），c1/c2 组也在（c2 在路径上）
    const deep = await readPathEntries(p, { leafId: "c2" });
    expect(deep.siblings.map((g) => g.key).sort()).toEqual(["a1", "e1"]);
    // 单链会话无分叉：无摘要
    const linear = mkFile([header(), m("e0", null), m("e1", "e0")]);
    expect((await readPathEntries(linear, {})).siblings).toEqual([]);
  });
});
