/**
 * 会话摘要按字节增量（计划 webui-session-list-summary）：与引擎 SDK SessionManager.list 逐字段
 * 对拍为准（SDK 是替换前的行为基准）。覆盖：常规/改名/空会话/残行/首行门禁/目录过滤的
 * 逐字段等价；追加后只走增量不重建；变小、首行被改、文件被替换后重建；落盘后冷启动零整读、
 * 落盘文件损坏时全部重建；适配器接线与 SDK 结果一致。
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@code-yeongyu/senpi";
import {
  listSessionSummaries,
  overrideSessionSummaryStorePath,
  resetSessionSummaryCache,
  flushSessionSummaryStore,
  sessionSummaryStats,
} from "../src/adapter/session-summary";
import { SenpiAdapter, encodeCwdToSessionDirName, mapSessionSummary } from "../src/adapter/senpi-adapter";

let root: string;
let project: string;
let agentDir: string;
let sessionsDir: string;
let storePath: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "session-summary-"));
  project = join(root, "proj");
  agentDir = join(root, "agent");
  sessionsDir = join(agentDir, "sessions", encodeCwdToSessionDirName(project));
  mkdirSync(project, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  storePath = join(root, "session-summaries.json");
  resetSessionSummaryCache();
  overrideSessionSummaryStorePath(storePath);
});

afterEach(() => {
  resetSessionSummaryCache();
  rmSync(root, { recursive: true, force: true });
});

let seq = 0;
const nextId = () => (seq++).toString(16).padStart(8, "0");

function header(id: string, extra: Record<string, unknown> = {}): object {
  return { type: "session", version: 3, id, timestamp: "2026-12-01T00:00:00.000Z", cwd: project, ...extra };
}

function msg(role: "user" | "assistant", content: unknown, timestamp?: number): object {
  return {
    type: "message",
    id: nextId(),
    parentId: null,
    timestamp: "2026-12-01T00:01:00.000Z",
    message: timestamp === undefined ? { role, content } : { role, content, timestamp },
  };
}

/** 写会话文件：lines 逐行 JSON；trailingNewline=false 制造末尾残行 */
function write(name: string, lines: unknown[], trailingNewline = true): string {
  const file = join(sessionsDir, name);
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + (trailingNewline && lines.length > 0 ? "\n" : ""));
  return file;
}

type Plain = Record<string, string | number | undefined>;

/** SDK 基准 → 可比较的纯对象（按路径排序；Invalid Date 不抛错） */
function canon(rows: ReadonlyArray<{ path: string; id: string; cwd: string; name?: string; parentSessionPath?: unknown; created: Date; modified: Date; messageCount: number; firstMessage: string }>): Plain[] {
  const date = (d: Date) => (Number.isNaN(d.getTime()) ? "Invalid Date" : d.toISOString());
  return [...rows]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((r) => ({
      path: r.path,
      id: r.id,
      cwd: r.cwd,
      name: r.name,
      parentSessionPath: typeof r.parentSessionPath === "string" ? r.parentSessionPath : undefined,
      created: date(r.created),
      modified: date(r.modified),
      messageCount: r.messageCount,
      firstMessage: r.firstMessage,
    }));
}

async function expectSameAsSdk(): Promise<void> {
  const sdk = await SessionManager.list(project, sessionsDir);
  const ours = await listSessionSummaries(project, sessionsDir);
  expect(canon(ours)).toEqual(canon(sdk));
}

describe("逐字段与 SDK 对拍", () => {
  test("常规、改名、空会话、父会话、无文字消息、数组内容拼接", async () => {
    write("a.jsonl", [header("sess-a"), msg("user", "第一条"), msg("assistant", [{ type: "text", text: "回一" }, { type: "text", text: "续" }]), msg("user", "第二条")]);
    write("b.jsonl", [header("sess-b"), msg("user", "问"), { type: "session_info", id: nextId(), name: "  改过的名字  " }, msg("assistant", "答")]);
    write("c.jsonl", [header("sess-c")]);
    write("d.jsonl", [header("sess-d", { parentSession: "/elsewhere/parent.jsonl" }), msg("user", "子会话")]);
    write("e.jsonl", [header("sess-e"), msg("assistant", [{ type: "tool_call", name: "x" }]), msg("user", [{ type: "image", data: "..." }]), msg("user", "有字了")]);
    await expectSameAsSdk();
    const ours = await listSessionSummaries(project, sessionsDir);
    const byId = Object.fromEntries(ours.map((r) => [r.id, r]));
    expect(byId["sess-b"]!.name).toBe("改过的名字");
    expect(byId["sess-c"]!.firstMessage).toBe("(no messages)");
    expect(byId["sess-c"]!.messageCount).toBe(0);
    expect(byId["sess-d"]!.parentSessionPath).toBe("/elsewhere/parent.jsonl");
    expect(byId["sess-e"]!.firstMessage).toBe("有字了");
    expect(byId["sess-a"]!.firstMessage).toBe("第一条");
  });

  test("空名清除、消息数数全部 message 条目、修改时间回退链", async () => {
    write("f.jsonl", [header("sess-f"), { type: "session_info", id: nextId(), name: "先有名" }, msg("user", "问"), { type: "session_info", id: nextId() }, msg("assistant", "答")]);
    // 没有可用时间（文件头时间戳与条目时间戳都坏）：modified 回退到文件修改时间
    write("g.jsonl", [header("sess-g", { timestamp: "不是时间" }), { ...msg("user", "x"), timestamp: "也坏" }]);
    // 可见消息带数字时间戳：modified 取它；消息数含无文字消息
    write("h.jsonl", [header("sess-h"), msg("assistant", [], 1796140800000), msg("user", "y"), msg("toolResult" as never, "z")]);
    await expectSameAsSdk();
    const ours = Object.fromEntries((await listSessionSummaries(project, sessionsDir)).map((r) => [r.id, r]));
    expect(ours["sess-f"]!.name).toBeUndefined();
    expect(ours["sess-f"]!.messageCount).toBe(2);
    // 修改时间回退到文件修改时间：与 SDK 同用 Stats.mtime（按纳秒取整，不等于 mtimeMs 直接建 Date）
    expect(ours["sess-g"]!.modified.toISOString()).toBe(statSync(join(sessionsDir, "g.jsonl")).mtime.toISOString());
    expect(ours["sess-h"]!.modified.getTime()).toBe(1796140800000);
    expect(ours["sess-h"]!.messageCount).toBe(3);
    expect(ours["sess-h"]!.firstMessage).toBe("y");
  });

  test("首行门禁、空文件、残行、空行与坏行、目录过滤", async () => {
    write("bad.jsonl", [msg("user", "没有会话头")]);
    write("empty.jsonl", []);
    // 末尾残行：完整 JSON 但没有换行，SDK 整读会计入
    write("torn.jsonl", [header("sess-torn"), msg("user", "问"), msg("assistant", "残行回执")], false);
    write("blank.jsonl", [header("sess-blank"), msg("user", "前")]);
    appendFileSync(join(sessionsDir, "blank.jsonl"), "\n\n不是 JSON 的一行\n" + JSON.stringify(msg("assistant", "后")) + "\n");
    // 文件头 cwd 是别的项目：SDK 丢弃，这里交 findById 判定后同样丢弃
    write("other.jsonl", [header("sess-other", { cwd: join(root, "other-proj") }), msg("user", "别人")]);
    writeFileSync(join(sessionsDir, "notes.txt"), "不是会话文件");
    await expectSameAsSdk();
    const ours = await listSessionSummaries(project, sessionsDir);
    expect(ours.map((r) => r.id).sort()).toEqual(["sess-blank", "sess-torn"]);
    expect(ours.find((r) => r.id === "sess-torn")!.messageCount).toBe(2);
    expect(ours.find((r) => r.id === "sess-torn")!.firstMessage).toBe("问");
  });

  test("会话名为 null 清名保留会话；首写撕裂的会话头（无换行）入列", async () => {
    write("n.jsonl", [header("sess-n"), { type: "session_info", id: nextId(), name: "旧名" }, { type: "session_info", id: nextId(), name: null }, msg("user", "问")]);
    const torn = write("h.jsonl", [header("sess-h")], false);
    await expectSameAsSdk();
    const ours = Object.fromEntries((await listSessionSummaries(project, sessionsDir)).map((r) => [r.id, r]));
    expect(ours["sess-n"]!.name).toBeUndefined();
    expect(ours["sess-h"]!.messageCount).toBe(0);
    expect(ours["sess-h"]!.firstMessage).toBe("(no messages)");
    // 换行到了：不重建，会话头落进已提交状态
    const before = sessionSummaryStats().rebuilds;
    appendFileSync(torn, "\n" + JSON.stringify(msg("user", "来了")) + "\n");
    await expectSameAsSdk();
    expect(sessionSummaryStats().rebuilds).toBe(before);
    expect((await listSessionSummaries(project, sessionsDir)).find((r) => r.id === "sess-h")!.messageCount).toBe(1);
  });

  test("目录不存在返回空", async () => {
    expect(await listSessionSummaries(project, join(agentDir, "sessions", "--nope--"))).toEqual([]);
  });
});

describe("增量、重建与缓存", () => {
  test("追加后只走增量不重建；未变再列命中缓存", async () => {
    const file = write("a.jsonl", [header("sess-a"), msg("user", "问")]);
    const size = readFileSync(file).length;
    await listSessionSummaries(project, sessionsDir);
    expect(sessionSummaryStats()).toMatchObject({ rebuilds: 1, follows: 0, hits: 0, baselineBytes: size });
    await listSessionSummaries(project, sessionsDir);
    expect(sessionSummaryStats()).toMatchObject({ rebuilds: 1, follows: 0, hits: 1, baselineBytes: size });
    appendFileSync(file, JSON.stringify(msg("assistant", "答")) + "\n");
    await expectSameAsSdk();
    expect(sessionSummaryStats()).toMatchObject({ rebuilds: 1, follows: 1, baselineBytes: size });
  });

  test("残行换行后幂等重放", async () => {
    const file = write("a.jsonl", [header("sess-a"), msg("user", "问")], false);
    await expectSameAsSdk();
    const before = sessionSummaryStats().rebuilds;
    appendFileSync(file, "\n" + JSON.stringify(msg("assistant", "答")));
    await expectSameAsSdk();
    appendFileSync(file, "\n");
    await expectSameAsSdk();
    expect(sessionSummaryStats().rebuilds).toBe(before);
    const row = (await listSessionSummaries(project, sessionsDir))[0]!;
    expect(row.messageCount).toBe(2);
    expect(row.firstMessage).toBe("问");
  });

  test("文件变小、首行被改、文件被替换后重建", async () => {
    const file = write("a.jsonl", [header("sess-a"), msg("user", "问"), msg("assistant", "答")]);
    await listSessionSummaries(project, sessionsDir);
    // 变小
    writeFileSync(file, JSON.stringify(header("sess-a")) + "\n" + JSON.stringify(msg("user", "问")) + "\n");
    await expectSameAsSdk();
    expect(sessionSummaryStats()).toMatchObject({ rebuilds: 2 });
    // 同一文件原地改写首行（大小同时变化，越过指纹缓存）
    writeFileSync(file, JSON.stringify(header("sess-a2")) + "\n" + JSON.stringify(msg("user", "问")) + "\n" + JSON.stringify(msg("assistant", "答答")) + "\n");
    await expectSameAsSdk();
    expect((await listSessionSummaries(project, sessionsDir))[0]!.id).toBe("sess-a2");
    expect(sessionSummaryStats().rebuilds).toBe(3);
    // 换文件（新 inode）
    const temp = `${file}.tmp`;
    writeFileSync(temp, JSON.stringify(header("sess-a3")) + "\n" + JSON.stringify(msg("user", "新文件")) + "\n");
    renameSync(temp, file);
    await expectSameAsSdk();
    expect((await listSessionSummaries(project, sessionsDir))[0]!.id).toBe("sess-a3");
    expect(sessionSummaryStats().rebuilds).toBe(4);
  });

  test("并发列表共享同一次首见解析", async () => {
    write("a.jsonl", [header("sess-a"), msg("user", "问")]);
    const [x, y] = await Promise.all([listSessionSummaries(project, sessionsDir), listSessionSummaries(project, sessionsDir)]);
    expect(x).toEqual(y);
    expect(sessionSummaryStats().rebuilds).toBe(1);
  });
});

describe("落盘与冷启动", () => {
  test("落盘后模拟重启：零整读，追加后从落盘状态增量", async () => {
    const file = write("a.jsonl", [header("sess-a"), msg("user", "问")]);
    write("b.jsonl", [header("sess-b", { timestamp: "坏时间" }), { type: "session_info", id: nextId(), name: "名字" }, msg("assistant", "答")]);
    await listSessionSummaries(project, sessionsDir);
    await flushSessionSummaryStore();
    expect(existsSync(storePath)).toBe(true);
    // 模拟服务重启：内存缓存与快照清空，只剩落盘文件
    resetSessionSummaryCache();
    await expectSameAsSdk();
    expect(sessionSummaryStats()).toMatchObject({ rebuilds: 0, persistedHits: 2 });
    appendFileSync(file, JSON.stringify(msg("assistant", "追加")) + "\n");
    await expectSameAsSdk();
    // 冷启动后两个落盘条目各走一次跟随校验，追加后再跟随一次，全程零整读
    expect(sessionSummaryStats()).toMatchObject({ rebuilds: 0, follows: 3 });
    // 文件删掉后条目不再落盘
    rmSync(file);
    await listSessionSummaries(project, sessionsDir);
    await flushSessionSummaryStore();
    const stored = JSON.parse(readFileSync(storePath, "utf8")) as { version: number; entries: Record<string, unknown> };
    expect(stored.version).toBe(1);
    expect(Object.keys(stored.entries).some((p) => p.endsWith("a.jsonl"))).toBe(false);
    expect(Object.keys(stored.entries).some((p) => p.endsWith("b.jsonl"))).toBe(true);
  });

  test("落盘文件损坏时全部重建，不抛错", async () => {
    write("a.jsonl", [header("sess-a"), msg("user", "问")]);
    writeFileSync(storePath, "{ 不是 JSON");
    await expectSameAsSdk();
    expect(sessionSummaryStats().rebuilds).toBe(1);
  });

  test("落盘条目被改坏（偏移越界、字节不是 base64）时重建", async () => {
    const file = write("a.jsonl", [header("sess-a"), msg("user", "问")]);
    await listSessionSummaries(project, sessionsDir);
    await flushSessionSummaryStore();
    const stored = JSON.parse(readFileSync(storePath, "utf8")) as { entries: Record<string, { follow: { state: Record<string, unknown> } }> };
    stored.entries[file]!.follow.state.offset = 10_000_000;
    writeFileSync(storePath, JSON.stringify(stored));
    resetSessionSummaryCache();
    await expectSameAsSdk();
    expect(sessionSummaryStats().rebuilds).toBe(1);
  });

  test("落盘条目形状损坏（follow 不是对象、state 是字符串、head 不是 base64）不影响列表", async () => {
    const shapes: Array<(stored: Record<string, never>) => void> = [
      (stored) => { stored.follow = 123 as never; },
      (stored) => { stored.follow = { state: "x", fold: {} } as never; },
      (stored) => { stored.follow = { state: { dev: 1, ino: 2, offset: 0, head: 123, anchor: "", tail: "" }, fold: {} } as never; },
    ];
    for (const shape of shapes) {
      resetSessionSummaryCache();
      rmSync(join(sessionsDir, "a.jsonl"), { force: true });
      write("a.jsonl", [header("sess-a"), msg("user", "问")]);
      await listSessionSummaries(project, sessionsDir);
      await flushSessionSummaryStore();
      const stored = JSON.parse(readFileSync(storePath, "utf8")) as { entries: Record<string, Record<string, never>> };
      const key = Object.keys(stored.entries)[0]!;
      shape(stored.entries[key]!);
      writeFileSync(storePath, JSON.stringify(stored));
      resetSessionSummaryCache();
      await expectSameAsSdk();
      expect(sessionSummaryStats().rebuilds).toBe(1);
    }
  });

  test("关闭落盘时不写文件", async () => {
    overrideSessionSummaryStorePath(null);
    write("a.jsonl", [header("sess-a"), msg("user", "问")]);
    await listSessionSummaries(project, sessionsDir);
    await flushSessionSummaryStore();
    expect(existsSync(join(root, "session-summaries.json"))).toBe(false);
  });
});

describe("适配器接线", () => {
  test("SenpiAdapter.sessionsList 与 SDK 结果经同一映射后一致", async () => {
    overrideSessionSummaryStorePath(null);
    write("a.jsonl", [header("sess-a"), msg("user", "问"), msg("assistant", "答")]);
    write("b.jsonl", [header("sess-b"), { type: "session_info", id: nextId(), name: "名" }, msg("user", "x")]);
    const adapter = new SenpiAdapter({
      projectDir: project,
      agentDir,
      provider: "zai-coding-cn",
      modelId: "glm-5.3-flash",
      engineCliPath: "/fake/cli.js",
      pluginDir: "/fake/plugin",
      clientFactory: () => {
        throw new Error("sessionsList 不应触达引擎");
      },
    });
    const ours = await adapter.sessionsList(project);
    const sdk = (await SessionManager.list(project, sessionsDir)).map(mapSessionSummary);
    const key = (r: { path: string }) => r.path;
    expect([...ours].sort((a, b) => key(a).localeCompare(key(b)))).toEqual([...sdk].sort((a, b) => key(a).localeCompare(key(b))));
    expect(ours.map((r) => r.id).sort()).toEqual(["sess-a", "sess-b"]);
  });
});
