// 任务 16（docs08-2026-10-22-batch）：首载尾窗直读与向上翻页
// - session-file.ts 反向分块直读：尾窗形状 / 短会话 / 空会话 / 恰窗 / 残行丢弃
//   / 跨块长行 / before 翻页拼缝零重复零丢失 / cursor_invalid
// - 任务 5（engine-open-read-batch A-2）：reverseScan 字节上限（≥8MiB 截停至少保
//   1 条）/ readAllEntries 正向流式全量 / full=1 磁盘优先（引擎零参与）/ ?cursor=
//   游标失效 409 cursor_invalid（客户端升级 full=1 分层闭环）/ fake 网关（无
//   sessionPath）回退引擎
// - 任务 13（F4 IS-2 纯看免拉起）：readEntriesAfter 前向增量直读 / ?cursor= 磁盘优先
//   （文件在零引擎，不在才回退引擎，切回校准不再冷 spawn）
import { describe, expect, test, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import {
  OVERLAP,
  PAGE_LIMIT,
  TAIL_WINDOW,
  WINDOW_BYTE_CAP,
  CursorInvalidError,
  readAllEntries,
  readCompactionSummaries,
  readEntriesAfter,
  readEntriesBefore,
  readModelChangeEntries,
  readTailEntries,
} from "../src/adapter/session-file";
import { EngineAdapterError } from "../src/adapter/engine-adapter";
import type { EngineMessagesPage, EngineSessionSummary } from "../src/adapter/engine-adapter";
import type { EngineGateway } from "../src/api/engine-runtime";
import { createSessionRoutes } from "../src/api/routes-session";
import { openMetaDb } from "../src/db/meta";
import { openConfigStore } from "../src/conf/config-store";
import { createProjectConfigStores } from "../src/api/config-migration";

// 临时目录登记与统一清理（终验微修）：测试结束后 /tmp 零 t16-* 残留
const tempDirs: string[] = [];
function mkTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function line(i: number, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "message",
    id: `e${String(i).padStart(5, "0")}`,
    parentId: i === 0 ? null : `e${String(i - 1).padStart(5, "0")}`,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, i)).toISOString(),
    message: { role: i % 2 === 0 ? "user" : "assistant", content: [{ type: "text", text: `m${i}` }] },
    ...extra,
  });
}

function header(id: string): string {
  return JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: "/p" });
}

function makeSessionFile(n: number, opts?: { trailingPartial?: boolean; id?: string }): string {
  const dir = mkTemp("t16-session-");
  const path = join(dir, "s.jsonl");
  const lines = [header(opts?.id ?? "hdr-1")];
  for (let i = 0; i < n; i++) lines.push(line(i));
  let content = lines.join("\n") + "\n";
  if (opts?.trailingPartial) content += '{"type":"message","id":"partial';
  writeFileSync(path, content);
  return path;
}

/** 引擎 429 自动重试的落库形态（2026-12-07）：每次失败 1 条失败回复 + 3 条 custom 簿记
 *  （senpi.hooks.stop-state ×1、session-lifecycle ×2）；padBytes 给簿记条目塞载荷（字节上限用例） */
function stormLine(k: number, kind: "failed" | 0 | 1 | 2, parentId: string, padBytes = 0): string {
  const seq = String(k).padStart(4, "0");
  const id = kind === "failed" ? `f${seq}` : `c${seq}${kind}`;
  if (kind === "failed") {
    return JSON.stringify({
      type: "message",
      id,
      parentId,
      timestamp: "2026-01-02T00:00:00.000Z",
      message: { role: "assistant", content: [], stopReason: "error", errorMessage: "429: usage limit" },
    });
  }
  return JSON.stringify({
    type: "custom",
    customType: kind === 0 ? "senpi.hooks.stop-state" : "session-lifecycle",
    data: { state: "running", seq: k * 3 + kind, pad: padBytes > 0 ? "x".repeat(padBytes) : undefined },
    id,
    parentId,
    timestamp: "2026-01-02T00:00:00.000Z",
  });
}

/** 对话 n 条（user/assistant 交替）之后接 k 次失败重试风暴的会话文件（父子链线性） */
function makeStormSessionFile(
  n: number,
  attempts: number,
  opts?: { padBytes?: number },
): { path: string; conversationIds: string[]; stormIds: string[] } {
  const dir = mkTemp("t16-storm-");
  const path = join(dir, "s.jsonl");
  const lines = [header("storm-1")];
  const conversationIds: string[] = [];
  for (let i = 0; i < n; i++) {
    lines.push(line(i));
    conversationIds.push(`e${String(i).padStart(5, "0")}`);
  }
  const stormIds: string[] = [];
  let parentId = conversationIds.at(-1) ?? "";
  for (let k = 1; k <= attempts; k++) {
    for (const kind of ["failed", 0, 1, 2] as const) {
      const text = stormLine(k, kind, parentId, opts?.padBytes ?? 0);
      const id = (JSON.parse(text) as { id: string }).id;
      lines.push(text);
      stormIds.push(id);
      parentId = id;
    }
  }
  writeFileSync(path, lines.join("\n") + "\n");
  return { path, conversationIds, stormIds };
}

// ---------------------------------------------------------------- session-file

describe("readTailEntries 尾窗直读", () => {
  test("大会话：返回最新 PAGE_LIMIT 条，文件序，hasMore=true，oldestId/leafId 正确", async () => {
    const path = makeSessionFile(2000);
    const page = await readTailEntries(path);
    expect(page.entries).toHaveLength(PAGE_LIMIT);
    expect(page.entries[0]!.id).toBe("e01784"); // 2000-216
    expect(page.entries.at(-1)!.id).toBe("e01999");
    expect(page.hasMore).toBe(true);
    expect(page.oldestId).toBe("e01784");
    expect(page.leafId).toBe("e01999");
    // 文件序（旧→新）
    expect(page.entries.map((e) => e.id)).toEqual(
      [...page.entries].sort((a, b) => a.id.localeCompare(b.id)).map((e) => e.id),
    );
  });

  test("短会话（< 窗口）：全量返回，hasMore=false", async () => {
    const path = makeSessionFile(50);
    const page = await readTailEntries(path);
    expect(page.entries).toHaveLength(50);
    expect(page.entries[0].id).toBe("e00000");
    expect(page.hasMore).toBe(false);
    expect(page.leafId).toBe("e00049");
  });

  test("恰好窗口大小：hasMore=false（不多报翻页游标）", async () => {
    const path = makeSessionFile(PAGE_LIMIT);
    const page = await readTailEntries(path);
    expect(page.entries).toHaveLength(PAGE_LIMIT);
    expect(page.hasMore).toBe(false);
    expect(page.oldestId).toBe("e00000");
  });

  test("空会话（仅 header）：空窗，oldestId/leafId 为 null", async () => {
    const path = makeSessionFile(0);
    const page = await readTailEntries(path);
    expect(page.entries).toEqual([]);
    expect(page.oldestId).toBeNull();
    expect(page.leafId).toBeNull();
    expect(page.hasMore).toBe(false);
  });

  test("末尾残缺行（写入中）丢弃不崩", async () => {
    const path = makeSessionFile(10, { trailingPartial: true });
    const page = await readTailEntries(path);
    expect(page.entries).toHaveLength(10);
    expect(page.leafId).toBe("e00009");
  });

  test("超 64KB 大条目跨块解析不丢", async () => {
    const dir = mkTemp("t16-session-");
    const path = join(dir, "s.jsonl");
    const big = "x".repeat(200 * 1024);
    const lines = [header("h")];
    for (let i = 0; i < 5; i++) {
      lines.push(
        JSON.stringify({
          type: "message",
          id: `big${i}`,
          parentId: null,
          timestamp: "2026-01-01T00:00:00.000Z",
          message: { role: "user", content: [{ type: "text", text: big }] },
        }),
      );
    }
    writeFileSync(path, lines.join("\n") + "\n");
    const page = await readTailEntries(path);
    expect(page.entries).toHaveLength(5);
    expect((page.entries[0].message as { content: Array<{ text: string }> }).content[0].text).toBe(big);
  });

  test("常量契约：窗口 200 + 重叠 16 = 单窗上限", () => {
    expect(TAIL_WINDOW).toBe(200);
    expect(OVERLAP).toBe(16);
    expect(PAGE_LIMIT).toBe(216);
  });
});

describe("窗口名额只数对话条目（失败回复重试与 custom 簿记不占名额）", () => {
  test("风暴占满旧尾窗：尾窗仍带回最近 PAGE_LIMIT 条对话，风暴条目随窗全量下发", async () => {
    // 320 条风暴 > PAGE_LIMIT：旧口径（数全部条目）下窗内 0 条对话
    const { path, conversationIds, stormIds } = makeStormSessionFile(300, 80);
    const page = await readTailEntries(path);
    expect(page.entries.filter((e) => conversationIds.includes(e.id)).map((e) => e.id)).toEqual(
      conversationIds.slice(-PAGE_LIMIT),
    );
    expect(page.entries.filter((e) => stormIds.includes(e.id)).map((e) => e.id)).toEqual(stormIds);
    expect(page.entries).toHaveLength(PAGE_LIMIT + stormIds.length);
    expect(page.oldestId).toBe("e00084");
    expect(page.leafId).toBe(stormIds.at(-1)!);
    expect(page.hasMore).toBe(true);
  });

  test("上一窗同口径：翻到文件头，拼缝零重复零丢失", async () => {
    const { path, conversationIds, stormIds } = makeStormSessionFile(300, 80);
    const w1 = await readTailEntries(path);
    const w2 = await readEntriesBefore(path, w1.oldestId!);
    expect(w2.entries.map((e) => e.id)).toEqual(conversationIds.slice(0, conversationIds.length - PAGE_LIMIT + 1));
    expect(w2.hasMore).toBe(false);
    const union = [...w2.entries.slice(0, -1), ...w1.entries].map((e) => e.id);
    expect(new Set(union).size).toBe(union.length);
    expect(union).toEqual([...conversationIds, ...stormIds]);
  });

  test("对话不足一窗：整份返回，hasMore=false（风暴条目不误报翻页）", async () => {
    const { path, conversationIds, stormIds } = makeStormSessionFile(10, 200);
    const page = await readTailEntries(path);
    expect(page.entries).toHaveLength(10 + stormIds.length);
    expect(page.entries[0]!.id).toBe(conversationIds[0]);
    expect(page.entries.at(-1)!.id).toBe(stormIds.at(-1)!);
    expect(page.hasMore).toBe(false);
  });

  test("字节上限仍然生效：风暴单页超 8MiB 时按字节截停，续翻到对话拼缝零重复零丢失", async () => {
    // 45 次 × 3 条 × 64KB ≈ 8.6MB 簿记：对话只有 4 条且在文件头，首窗按字节停在风暴里
    const { path, conversationIds, stormIds } = makeStormSessionFile(4, 45, { padBytes: 64 * 1024 });
    const w1 = await readTailEntries(path);
    expect(w1.entries.at(-1)!.id).toBe(stormIds.at(-1)!);
    expect(w1.entries.length).toBeLessThan(4 + stormIds.length);
    expect(w1.hasMore).toBe(true);
    const bytes = w1.entries.reduce((n, e) => n + Buffer.byteLength(JSON.stringify(e)), 0);
    expect(bytes).toBeLessThanOrEqual(WINDOW_BYTE_CAP + 2 * 64 * 1024);
    const union: string[] = [];
    let page = w1;
    for (let guard = 0; guard < 20; guard++) {
      // 窗内新条目前插（锚自身已在上一窗），保持文件序
      union.unshift(...page.entries.filter((e) => !union.includes(e.id)).map((e) => e.id));
      if (!page.hasMore) break;
      page = await readEntriesBefore(path, page.oldestId!);
    }
    expect(page.hasMore).toBe(false);
    expect(union).toEqual([...conversationIds, ...stormIds]);
  });
});

describe("readEntriesBefore 上一窗与拼缝", () => {
  test("翻页零重复零丢失：两窗按 id 去重并集 = 文件精确前缀", async () => {
    const n = 600;
    const path = makeSessionFile(n);
    const w1 = await readTailEntries(path);
    expect(w1.hasMore).toBe(true);
    const w2 = await readEntriesBefore(path, w1.oldestId!);
    // w2 含重叠锚（oldestId 自身）与更早条目
    expect(w2.entries.at(-1)!.id).toBe(w1.oldestId);
    const w2New = w2.entries.filter((e) => e.id !== w1.oldestId);
    // 去重并集恰好是文件前缀，无重复无缺口
    const union = [...w2New, ...w1.entries].map((e) => e.id);
    expect(new Set(union).size).toBe(union.length);
    // 两窗并集恰为文件连续区间 [600-431, 600)：无重复无缺口
    expect(union).toEqual(
      Array.from({ length: union.length }, (_, i) => `e${String(i + 169).padStart(5, "0")}`),
    );
    expect(w2.hasMore).toBe(true);
    expect(w2.oldestId).toBe(w2.entries[0].id);
  });

  test("翻到文件头：hasMore=false，窗口不足额", async () => {
    const path = makeSessionFile(300);
    const w1 = await readTailEntries(path);
    const w2 = await readEntriesBefore(path, w1.oldestId!);
    expect(w2.entries[0].id).toBe("e00000");
    expect(w2.hasMore).toBe(false);
  });

  test("无效 before：CursorInvalidError（路由转 409）", async () => {
    const path = makeSessionFile(10);
    await expect(readEntriesBefore(path, "nonexistent")).rejects.toBeInstanceOf(CursorInvalidError);
  });
});

// ---------------------------------------------------------------- 路由

class TailFakeGateway implements EngineGateway {
  testid = "tail-fake";
  engineCalls = 0;
  /** 注入面：messages() 抛出该错误（模拟引擎游标失效上抛） */
  messagesError?: Error;
  constructor(
    private readonly sessions: EngineSessionSummary[],
    private readonly page: EngineMessagesPage = { entries: [], leafId: "leaf-1", cursor: "leaf-1" },
  ) {}
  async sessionsList(): Promise<EngineSessionSummary[]> {
    return this.sessions;
  }
  async createSession(): Promise<{ id: string; sessionPath: string; durable: boolean }> {
    throw new Error("not used");
  }
  async sessionPath(id: string): Promise<string> {
    const row = this.sessions.find((r) => r.id === id);
    if (!row) throw new Error("session_not_found");
    return row.path;
  }
  async messages(): Promise<EngineMessagesPage> {
    this.engineCalls++;
    if (this.messagesError) throw this.messagesError;
    return this.page;
  }
  async prompt(): Promise<{ disposition: string }> {
    throw new Error("not used");
  }
  async queueList() {
    return { steering: [], followUp: [], ordered: [] };
  }
  async queueClear() {
    return { steering: [], followUp: [], ordered: [] };
  }
  async abort(): Promise<void> {}
  async permissionRespond(): Promise<void> {}
  async questionsList(): Promise<never[]> {
    return [];
  }
  async usage(): Promise<never> {
    throw new Error("not used");
  }
  async modelsList(): Promise<never[]> {
    return [];
  }
  async commandsList(): Promise<null> {
    return null;
  }
  async deleteSession(): Promise<{ sessionPath: string; fileExisted: boolean }> {
    return { sessionPath: "", fileExisted: false };
  }
  async exportSessionHtml(): Promise<{ html: string; row: EngineSessionSummary }> {
    throw new Error("not used");
  }
  async forkSession(): Promise<never> {
    throw new Error("not used");
  }
  async peekActiveSessionPaths(): Promise<null> {
    return null;
  }
  async restartProject(): Promise<void> {}
  async stopAll(): Promise<void> {}
  listProjects(): string[] {
    return ["/p"];
  }
}

function row(id: string, path: string): EngineSessionSummary {
  return {
    path,
    id,
    cwd: "/p",
    created: "2026-01-01T00:00:00.000Z",
    modified: "2026-01-01T00:00:00.000Z",
    messageCount: 1,
    firstMessage: "hello",
  };
}

function buildApp(engines: EngineGateway): Hono {
  const meta = openMetaDb({ path: join(mkTemp("t16-meta-"), "meta.db") });
  const configs = openConfigStore({ globalDir: join(mkTemp("t16-cfg-"), "global") });
  const app = new Hono();
  app.route("/", createSessionRoutes({ meta, engines, configs, projectConfigs: createProjectConfigStores(configs) }));
  return app;
}

describe("GET messages 尾窗直读路由", () => {
  test("无 cursor：直读尾窗返回 hasMore/oldestId，不走引擎", async () => {
    const path = makeSessionFile(500);
    const engines = new TailFakeGateway([row("s1", path)]);
    const app = buildApp(engines);
    const res = await app.request("/api/sessions/s1/messages");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      entries: Array<{ id: string }>;
      hasMore: boolean;
      oldestId: string | null;
      cursor: string | null;
      leafId: string | null;
    };
    expect(body.entries).toHaveLength(PAGE_LIMIT);
    expect(body.hasMore).toBe(true);
    expect(body.oldestId).toBe("e00284");
    expect(body.cursor).toBe("e00499");
    expect(engines.engineCalls).toBe(0);
  });

  test("?before= 上一窗；无效 before 409 cursor_invalid", async () => {
    const path = makeSessionFile(500);
    const engines = new TailFakeGateway([row("s1", path)]);
    const app = buildApp(engines);
    const res = await app.request("/api/sessions/s1/messages?before=e00284");
    const body = (await res.json()) as { entries: Array<{ id: string }>; hasMore: boolean };
    expect(res.status).toBe(200);
    expect(body.entries.at(-1)!.id).toBe("e00284");
    expect(body.entries).toHaveLength(PAGE_LIMIT);

    const bad = await app.request("/api/sessions/s1/messages?before=nonexistent");
    expect(bad.status).toBe(409);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("cursor_invalid");
  });

  test("?cursor= 磁盘优先（任务 13）：文件在零引擎；?full=1 磁盘正向全量", async () => {
    const path = makeSessionFile(500);
    const engines = new TailFakeGateway([row("s1", path)], {
      entries: [{ type: "message", id: "a", parentId: null, timestamp: "t" }],
      leafId: "a",
      cursor: "a",
    });
    const app = buildApp(engines);
    // 增量 0 条（cursor 即文件 leaf）：对齐引擎 since=leafId 语义，cursor 停在 leaf
    const incr = await app.request("/api/sessions/s1/messages?cursor=e00499");
    expect(incr.status).toBe(200);
    const incrBody = (await incr.json()) as {
      entries: Array<{ id: string }>;
      cursor: string | null;
      leafId: string | null;
      hasMore: boolean;
    };
    expect(incrBody.entries).toEqual([]);
    expect(incrBody.cursor).toBe("e00499");
    expect(incrBody.leafId).toBe("e00499");
    expect(incrBody.hasMore).toBe(false);
    // 中部游标：恰为其后条目（文件序全量增量，磁盘直读）
    const mid = await app.request("/api/sessions/s1/messages?cursor=e00490");
    const midBody = (await mid.json()) as { entries: Array<{ id: string }>; cursor: string | null };
    expect(midBody.entries.map((e) => e.id)).toEqual([
      "e00491", "e00492", "e00493", "e00494", "e00495", "e00496", "e00497", "e00498", "e00499",
    ]);
    expect(midBody.cursor).toBe("e00499");
    const full = await app.request("/api/sessions/s1/messages?full=1");
    const fullBody = (await full.json()) as {
      entries: Array<{ id: string }>;
      hasMore: boolean;
      leafId: string | null;
      oldestId: string | null;
    };
    expect(full.status).toBe(200);
    // 磁盘全量：全部 500 条文件序，头尾 id 正确（SSE gap 对账不被尾窗截断）
    expect(fullBody.entries).toHaveLength(500);
    expect(fullBody.entries[0]!.id).toBe("e00000");
    expect(fullBody.entries.at(-1)!.id).toBe("e00499");
    expect(fullBody.leafId).toBe("e00499");
    expect(fullBody.oldestId).toBe("e00000");
    expect(fullBody.hasMore).toBe(false);
    // 任务 13：cursor 与 full 全程零引擎（误导性成功输出防线：计数器断言而非仅无错）
    expect(engines.engineCalls).toBe(0);
  });

  test("会话无文件（未落盘/别名）：回退引擎全量", async () => {
    const dir = mkTemp("t16-empty-");
    const engines = new TailFakeGateway([row("s1", join(dir, "missing.jsonl"))], {
      entries: [{ type: "message", id: "x", parentId: null, timestamp: "t" }],
      leafId: "x",
      cursor: "x",
    });
    const app = buildApp(engines);
    const res = await app.request("/api/sessions/s1/messages");
    const body = (await res.json()) as { entries: Array<{ id: string }>; hasMore: boolean };
    expect(res.status).toBe(200);
    expect(body.entries.map((e) => e.id)).toEqual(["x"]);
    expect(body.hasMore).toBe(false);
    expect(engines.engineCalls).toBe(1);
  });
});

// ------------------------------------------------- reverseScan 字节上限（任务 5）

/** 大条目会话文件：count 条 × bytesPerEntry 文本载荷（每行实际字节数略多） */
function makeFatSessionFile(count: number, bytesPerEntry: number): { path: string; ids: string[] } {
  const dir = mkTemp("t16-fat-");
  const path = join(dir, "s.jsonl");
  const ids: string[] = [];
  const parts = [header("hdr-fat")];
  for (let i = 0; i < count; i++) {
    const id = `fat${String(i).padStart(4, "0")}`;
    ids.push(id);
    parts.push(
      JSON.stringify({
        type: "message",
        id,
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text: "x".repeat(bytesPerEntry) }] },
      }),
    );
  }
  writeFileSync(path, parts.join("\n") + "\n");
  return { path, ids };
}

describe("reverseScan 字节上限（≥8MiB 截停）", () => {
  test("尾窗字节截停：条数未达 PAGE_LIMIT 即停，形态与条数截停同形（hasMore/oldestId）", async () => {
    // 30 条 × ~300KB ≈ 9MB：条数远小于 216，字节先到
    const { path, ids } = makeFatSessionFile(30, 300 * 1024);
    const page = await readTailEntries(path);
    expect(page.entries.length).toBeGreaterThanOrEqual(1);
    expect(page.entries.length).toBeLessThan(30);
    // 尾部对齐（最新条目必在窗内）+ 文件序 + 形态与条数截停同形
    expect(page.entries.at(-1)!.id).toBe(ids.at(-1));
    expect(page.leafId).toBe(ids.at(-1));
    expect(page.hasMore).toBe(true);
    expect(page.oldestId).toBe(page.entries[0]!.id);
    expect(page.entries.map((e) => e.id)).toEqual(
      [...page.entries].sort((a, b) => a.id.localeCompare(b.id)).map((e) => e.id),
    );
    // 窗内字节数受 8MiB 上限约束（余量 = 单条超限容忍）
    const bytes = page.entries.reduce((n, e) => n + Buffer.byteLength(JSON.stringify(e)), 0);
    expect(bytes).toBeLessThanOrEqual(WINDOW_BYTE_CAP + 301 * 1024);
  });

  test("字节截停后 before 翻页拼缝零丢失：两窗并集 = 全文件，末窗不误报翻页", async () => {
    const { path, ids } = makeFatSessionFile(30, 300 * 1024);
    const w1 = await readTailEntries(path);
    expect(w1.hasMore).toBe(true);
    const w2 = await readEntriesBefore(path, w1.oldestId!);
    // 含重叠锚
    expect(w2.entries.at(-1)!.id).toBe(w1.oldestId);
    const union = [...w2.entries, ...w1.entries.filter((e) => e.id !== w1.oldestId)].map((e) => e.id);
    expect([...new Set(union)]).toEqual(ids);
    // 扫尽文件头不误报（剩余仅 header 行不算条目）
    expect(w2.hasMore).toBe(false);
  });

  test("单条超 8MiB：至少保 1 条完整交付，不误报翻页", async () => {
    const { path } = makeFatSessionFile(1, 9 * 1024 * 1024);
    const page = await readTailEntries(path);
    expect(page.entries).toHaveLength(1);
    expect(page.leafId).toBe("fat0000");
    expect(page.oldestId).toBe("fat0000");
    expect(page.hasMore).toBe(false);
  });
});

// ------------------------------------------------- readAllEntries 正向流式全量（任务 5）

describe("readAllEntries 正向流式全量", () => {
  test("全量文件序返回，header 不计，leafId = 最后条目", async () => {
    const path = makeSessionFile(50);
    const all = await readAllEntries(path);
    expect(all.entries).toHaveLength(50);
    expect(all.entries[0]!.id).toBe("e00000");
    expect(all.entries.at(-1)!.id).toBe("e00049");
    expect(all.leafId).toBe("e00049");
  });

  test("空会话（仅 header）：entries 空、leafId null", async () => {
    const path = makeSessionFile(0);
    const all = await readAllEntries(path);
    expect(all.entries).toEqual([]);
    expect(all.leafId).toBeNull();
  });

  test("损坏行跳过不崩 + 末尾残行丢弃（与 reverseScan 同约定）", async () => {
    const dir = mkTemp("t16-fwd-");
    const path = join(dir, "s.jsonl");
    const lines = [header("h"), line(0), "not json {{{", line(1)];
    writeFileSync(path, lines.join("\n") + "\n" + '{"type":"message","id":"partial');
    const all = await readAllEntries(path);
    expect(all.entries.map((e) => e.id)).toEqual(["e00000", "e00001"]);
    expect(all.leafId).toBe("e00001");
  });

  test("多 chunk 大文件（约 18MB，跨 64KB 分块与长行边界）全量不丢不重", async () => {
    const dir = mkTemp("t16-fwd-big-");
    const path = join(dir, "s.jsonl");
    const count = 300;
    const per = 60 * 1024;
    const parts = [header("h-big")];
    for (let i = 0; i < count; i++) {
      parts.push(
        JSON.stringify({
          type: "message",
          id: `big${String(i).padStart(4, "0")}`,
          parentId: null,
          timestamp: "2026-01-01T00:00:00.000Z",
          message: { role: "user", content: [{ type: "text", text: "y".repeat(per) }] },
        }),
      );
    }
    writeFileSync(path, parts.join("\n") + "\n");
    // 300 × 60KB 文本 + JSON 包裹 ≈ 17.6MB：远超 64KB 分块与单窗 8MiB 字节上限
    expect(statSync(path).size).toBeGreaterThan(17 * 1024 * 1024);
    const all = await readAllEntries(path);
    expect(all.entries).toHaveLength(count);
    expect(all.entries[0]!.id).toBe("big0000");
    expect(all.entries.at(-1)!.id).toBe("big0299");
    expect(all.leafId).toBe("big0299");
    // 长行内容跨块完整性拙验（首末两条）
    const first = (all.entries[0]!.message as { content: Array<{ text: string }> }).content[0]!.text;
    expect(first.length).toBe(per);
  });
});

// ------------------------------------------------- full=1 磁盘优先路由（任务 5）

describe("GET messages full=1 磁盘优先与游标失效 409", () => {
  test("full=1 大文件（约 18MB）磁盘正向全量：引擎调用计数 === 0", async () => {
    // 300 条 × 60KB ≈ 18MB：超过单窗 8MiB 字节上限与 64KB 分块，证明真流式全量
    const dir = mkTemp("t16-route-big-");
    const path = join(dir, "s.jsonl");
    const parts = [header("h-route")];
    for (let i = 0; i < 300; i++) {
      parts.push(
        JSON.stringify({
          type: "message",
          id: `big${String(i).padStart(4, "0")}`,
          parentId: null,
          timestamp: "2026-01-01T00:00:00.000Z",
          message: { role: "user", content: [{ type: "text", text: "y".repeat(60 * 1024) }] },
        }),
      );
    }
    writeFileSync(path, parts.join("\n") + "\n");
    const engines = new TailFakeGateway([row("s1", path)], { entries: [], leafId: null, cursor: null });
    const app = buildApp(engines);
    const res = await app.request("/api/sessions/s1/messages?full=1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      entries: Array<{ id: string }>;
      hasMore: boolean;
      leafId: string | null;
    };
    expect(body.entries).toHaveLength(300);
    expect(body.entries[0]!.id).toBe("big0000");
    expect(body.entries.at(-1)!.id).toBe("big0299");
    expect(body.leafId).toBe("big0299");
    expect(body.hasMore).toBe(false);
    // 误导性成功输出防线：引擎 RPC 调用计数严格为 0（计数器而非仅无错）
    expect(engines.engineCalls).toBe(0);
  });

  test("full=1 文件缺失（未落盘/别名）：回退引擎分页循环", async () => {
    const dir = mkTemp("t16-route-nofile-");
    const engines = new TailFakeGateway([row("s1", join(dir, "missing.jsonl"))], {
      entries: [{ type: "message", id: "x", parentId: null, timestamp: "t" }],
      leafId: "x",
      cursor: "x",
    });
    const app = buildApp(engines);
    const res = await app.request("/api/sessions/s1/messages?full=1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { entries: Array<{ id: string }> };
    expect(body.entries.map((e) => e.id)).toEqual(["x"]);
    expect(engines.engineCalls).toBe(1);
  });

  test("?cursor= 游标失效（磁盘判定）：409 cursor_invalid，升级 full=1 后磁盘全量成功", async () => {
    const path = makeSessionFile(5);
    const engines = new TailFakeGateway([row("s1", path)]);
    engines.messagesError = new EngineAdapterError("cursor_invalid", "增量游标已失效");
    const app = buildApp(engines);
    const bad = await app.request("/api/sessions/s1/messages?cursor=stale");
    expect(bad.status).toBe(409);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("cursor_invalid");
    // 任务 13：409 由磁盘锚点未命中判定（stale 不在文件），引擎未被触碰
    //（messagesError 注入面零命中）；升级链路服务端侧就绪：同会话 full=1 走磁盘成功
    const full = await app.request("/api/sessions/s1/messages?full=1");
    expect(full.status).toBe(200);
    expect(((await full.json()) as { entries: unknown[] }).entries).toHaveLength(5);
    expect(engines.engineCalls).toBe(0);
  });
});

// ------------------------------------------- readEntriesAfter 前向增量（任务 13）

describe("readEntriesAfter 前向增量直读（任务 13）", () => {
  test("中部锚点：恰为锚点之后全部条目（文件序），cursor 为文件末条目", async () => {
    const path = makeSessionFile(5);
    const page = await readEntriesAfter(path, "e00002");
    expect(page.entries.map((e) => e.id)).toEqual(["e00003", "e00004"]);
    expect(page.cursor).toBe("e00004");
  });

  test("锚点即文件 leaf：增量 0 条，cursor 停在锚点（引擎 since=leafId 同语义）", async () => {
    const path = makeSessionFile(5);
    const page = await readEntriesAfter(path, "e00004");
    expect(page.entries).toEqual([]);
    expect(page.cursor).toBe("e00004");
  });

  test("锚点为首条目：其后全部交付（跨 64KB 分块边界不丢不重）", async () => {
    const path = makeSessionFile(3000);
    const page = await readEntriesAfter(path, "e00000");
    expect(page.entries).toHaveLength(2999);
    expect(page.entries[0]!.id).toBe("e00001");
    expect(page.entries.at(-1)!.id).toBe("e02999");
    expect(page.cursor).toBe("e02999");
  });

  test("锚点不在文件（含尾部残行）→ CursorInvalidError", async () => {
    const path = makeSessionFile(5, { trailingPartial: true });
    await expect(readEntriesAfter(path, "nonexistent")).rejects.toBeInstanceOf(CursorInvalidError);
    // 残行不是完整条目：锚点落在残行同样未命中（与引擎「读到即完整条目」同口径）
    await expect(readEntriesAfter(path, "partial")).rejects.toBeInstanceOf(CursorInvalidError);
  });

  test("字节截停（≥8MiB）：至少保 1 条，cursor 回退最后交付条目，续读零重复零丢失", async () => {
    // 29 条待读 × ~300KB ≈ 8.7MB > 8MiB：字节先到，截停在末条附近
    const { path } = makeFatSessionFile(30, 300 * 1024);
    const page = await readEntriesAfter(path, "fat0000");
    expect(page.entries.length).toBeGreaterThanOrEqual(1);
    expect(page.entries.length).toBeLessThan(29);
    expect(page.cursor).toBe(page.entries.at(-1)!.id);
    // 续读（前端 setCursor 后下次校准同路径）：拿到余下全部，与已交付零重叠
    const delivered = new Set(page.entries.map((e) => e.id));
    const rest = await readEntriesAfter(path, page.cursor);
    const restIds = rest.entries.map((e) => e.id);
    expect(rest.entries.length).toBeGreaterThan(0);
    expect(restIds.at(-1)).toBe("fat0029");
    for (const id of restIds) expect(delivered.has(id)).toBe(false);
    expect(delivered.size + restIds.length).toBe(29);
  });
});

describe("GET messages ?cursor= 磁盘优先（任务 13）", () => {
  test("文件缺失（未落盘/别名）：回退引擎原路径（stale_state 缺文件面）", async () => {
    const dir = mkTemp("t13-route-nofile-");
    const engines = new TailFakeGateway([row("s1", join(dir, "missing.jsonl"))], {
      entries: [{ type: "message", id: "x", parentId: null, timestamp: "t" }],
      leafId: "x",
      cursor: "x",
    });
    const app = buildApp(engines);
    const res = await app.request("/api/sessions/s1/messages?cursor=whatever");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { entries: Array<{ id: string }>; cursor: string | null };
    expect(body.entries.map((e) => e.id)).toEqual(["x"]);
    expect(body.cursor).toBe("x");
    expect(engines.engineCalls).toBe(1);
  });
});

// ---- 首屏流量直做批（台账 2026-11-08 #35）：model_change 轻量精筛 ----
function mcLine(i: number, provider = "p", modelId = "m"): string {
  return JSON.stringify({
    type: "model_change",
    id: `mc-${i}`,
    provider,
    modelId,
    timestamp: "2026-01-01T00:00:00.000Z",
  });
}

describe("readModelChangeEntries 精筛读", () => {
  test("只回 model_change 条目（文件序）；header/普通消息/损坏行跳过", async () => {
    const dir = mkTemp("t-mc-");
    const path = join(dir, "s.jsonl");
    writeFileSync(
      path,
      [header("h"), line(0), mcLine(1), line(1), "{broken", mcLine(2, "zai-coding-cn", "glm-5.3"), line(2), ""].join("\n"),
      "utf8",
    );
    const entries = await readModelChangeEntries(path);
    expect(entries.map((e) => e.id)).toEqual(["mc-1", "mc-2"]);
    expect(entries[1]).toMatchObject({ provider: "zai-coding-cn", modelId: "glm-5.3" });
  });

  test("空会话/无命中：空数组", async () => {
    const dir = mkTemp("t-mc-");
    const path = join(dir, "s.jsonl");
    writeFileSync(path, [header("h"), line(0)].join("\n"), "utf8");
    expect(await readModelChangeEntries(path)).toEqual([]);
  });
});

describe("GET model-changes 轻量回读路由", () => {
  test("磁盘精筛只回 model_change，引擎零参与", async () => {
    const dir = mkTemp("t-mc-route-");
    const path = join(dir, "s.jsonl");
    writeFileSync(path, [header("h"), line(0), mcLine(1), line(1), mcLine(2), line(2)].join("\n"), "utf8");
    const engines = new TailFakeGateway([row("s1", path)]);
    const app = buildApp(engines);
    const res = await app.request("/api/sessions/s1/model-changes");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sessionId: string; entries: Array<{ id: string; type: string }> };
    expect(body.sessionId).toBe("s1");
    expect(body.entries.map((e) => e.id)).toEqual(["mc-1", "mc-2"]);
    expect(body.entries.every((e) => e.type === "model_change")).toBe(true);
    expect(engines.engineCalls).toBe(0);
  });

  test("文件不在（未落盘/别名）：回空列表不报错", async () => {
    const engines = new TailFakeGateway([row("s1", "/nonexistent/mc.jsonl")]);
    const app = buildApp(engines);
    const res = await app.request("/api/sessions/s1/model-changes");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { entries: unknown[] }).entries).toEqual([]);
  });
});

// ---- 2026-11-25 统计页签「上下文压缩」分区：压缩记录精筛 ----
function cpLine(i: number, tokensBefore: number): string {
  return JSON.stringify({
    type: "compaction",
    id: `cp-${i}`,
    parentId: null,
    timestamp: new Date(Date.UTC(2026, 0, 2, 0, 0, 0, i)).toISOString(),
    summary: `摘要${i}`,
    firstKeptEntryId: `e0000${i}`,
    tokensBefore,
    details: { schema: "senpi.compaction.summary.v1" },
  });
}

function assistantUsageLine(id: string, usage: Record<string, unknown>, stopReason = "stop"): string {
  return JSON.stringify({
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-01-02T00:00:01.000Z",
    message: { role: "assistant", stopReason, content: [{ type: "text", text: "回复" }], usage },
  });
}

/** 无 provider contextUsage 的常规用量：totalTokens = 输入侧 + 输出 */
function billed(input: number, cacheRead = 0, output = 10): Record<string, unknown> {
  return { input, output, cacheRead, cacheWrite: 0, totalTokens: input + cacheRead + output };
}

describe("readCompactionSummaries 压缩记录精筛读", () => {
  function write(lines: string[]): string {
    const dir = mkTemp("t-cp-");
    const path = join(dir, "s.jsonl");
    writeFileSync(path, lines.join("\n") + "\n", "utf8");
    return path;
  }

  test("每次压缩一行（文件序）：压缩前水位取条目，压缩后水位取其后首条有效回复（中止回复跳过、contextUsage 优先）", async () => {
    const path = write([
      header("h"),
      line(0),
      cpLine(1, 293620),
      mcLine(9),
      assistantUsageLine("a-aborted", { ...billed(999999), reasoning: 500 }, "aborted"),
      assistantUsageLine("a-ok", { ...billed(42000, 3000), reasoning: 1000 }),
      line(2),
      cpLine(2, 309392),
      assistantUsageLine("a-ok-2", { ...billed(100), contextUsage: { input: 45000, output: 800 }, reasoning: 2000 }),
    ]);
    const scan = await readCompactionSummaries(path);
    expect(scan.items).toEqual([
      { id: "cp-1", timestamp: "2026-01-02T00:00:00.001Z", tokensBefore: 293620, tokensAfter: 45010, turn: 1, modelCalls: 0, turnsSincePrev: 1, modelCallsSincePrev: 0 },
      { id: "cp-2", timestamp: "2026-01-02T00:00:00.002Z", tokensBefore: 309392, tokensAfter: 45800, turn: 2, modelCalls: 2, turnsSincePrev: 1, modelCallsSincePrev: 2 },
    ]);
    // 思考累计照引擎 getSessionStats 口径：中止回复的用量照计
    expect(scan.reasoningTokens).toBe(3500);
  });

  test("压缩后尚无回复：tokensAfter 为 null；无压缩的会话回空数组", async () => {
    const path = write([header("h"), line(0), cpLine(1, 1000), line(1)]);
    expect(await readCompactionSummaries(path)).toEqual({
      items: [{ id: "cp-1", timestamp: "2026-01-02T00:00:00.001Z", tokensBefore: 1000, tokensAfter: null, turn: 1, modelCalls: 0, turnsSincePrev: 1, modelCallsSincePrev: 0 }],
      reasoningTokens: 0,
    });
    const plain = write([header("h"), line(0), assistantUsageLine("a", billed(500)), "{broken", mcLine(1)]);
    expect(await readCompactionSummaries(plain)).toEqual({ items: [], reasoningTokens: 0 });
  });

  test("行内提及压缩子串的普通消息/损坏行不误计；超 64KB 的压缩条目跨块解析不丢", async () => {
    const noise = (id: string) =>
      JSON.stringify({
        type: "message",
        id,
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { role: "user", content: [{ type: "text", text: '含 "type":"compaction" 与 "role":"assistant" 子串' }] },
      });
    const noisy = write([header("h"), noise("n1"), "{broken", noise("n2")]);
    expect(await readCompactionSummaries(noisy)).toEqual({ items: [], reasoningTokens: 0 });

    const cp = JSON.parse(cpLine(7, 7777)) as { summary: string };
    cp.summary = "摘要".repeat(30000); // 180KB 多字节文本，必跨 64KB 块边界
    const pad = JSON.stringify({
      type: "message",
      id: "pad",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: { role: "user", content: [{ type: "text", text: "x".repeat(70000) }] },
    });
    const big = write([header("h"), pad, JSON.stringify(cp), assistantUsageLine("a", billed(30000))]);
    expect(await readCompactionSummaries(big)).toEqual({
      items: [{ id: "cp-7", timestamp: "2026-01-02T00:00:00.007Z", tokensBefore: 7777, tokensAfter: 30010, turn: 1, modelCalls: 0, turnsSincePrev: 1, modelCallsSincePrev: 0 }],
      reasoningTokens: 0,
    });
  });

  test("轮数：turn 数到压缩时的用户消息、modelCalls 数到压缩时的 assistant 消息（toolResult 不计），距上次为差值", async () => {
    const toolResult = (id: string) =>
      JSON.stringify({
        type: "message",
        id,
        parentId: null,
        timestamp: "2026-01-02T00:00:00.500Z",
        message: { role: "toolResult", content: [{ type: "text", text: "ok" }], usage: billed(7) },
      });
    const path = write([
      header("h"),
      line(0),
      assistantUsageLine("a1", billed(100)),
      toolResult("t1"),
      assistantUsageLine("a2", billed(100)),
      cpLine(1, 1000),
      line(2),
      assistantUsageLine("a3", billed(100)),
      line(4),
      assistantUsageLine("a4", billed(100)),
      assistantUsageLine("a5", billed(100)),
      cpLine(2, 2000),
    ]);
    const { items } = await readCompactionSummaries(path);
    expect(items.map((r) => [r.turn, r.modelCalls, r.turnsSincePrev, r.modelCallsSincePrev])).toEqual([
      [1, 2, 1, 2],
      [3, 5, 2, 3],
    ]);
  });

  test("思考累计：assistant / toolResult 消息与 usage 条目的 reasoning 计入；其他条目行内出现同键名不误计", async () => {
    const toolResult = JSON.stringify({
      type: "message",
      id: "t1",
      parentId: null,
      timestamp: "2026-01-02T00:00:00.500Z",
      message: { role: "toolResult", content: [{ type: "text", text: "ok" }], usage: { ...billed(7), reasoning: 20 } },
    });
    const usageEntry = JSON.stringify({
      type: "usage",
      id: "u1",
      kind: "cache_warm",
      provider: "p",
      model: "m",
      timestamp: "2026-01-02T00:00:00.600Z",
      usage: { ...billed(1), reasoning: 3 },
    });
    const custom = JSON.stringify({
      type: "custom",
      id: "c1",
      parentId: null,
      timestamp: "2026-01-02T00:00:00.700Z",
      customType: "x",
      data: { reasoning: 999 },
    });
    const path = write([
      header("h"),
      line(0),
      assistantUsageLine("a", { ...billed(100), reasoning: 500 }),
      toolResult,
      usageEntry,
      custom,
    ]);
    expect(await readCompactionSummaries(path)).toEqual({ items: [], reasoningTokens: 523 });
  });
});

describe("GET compactions 压缩记录回读路由", () => {
  test("磁盘精筛只回压缩记录，引擎零参与", async () => {
    const dir = mkTemp("t-cp-route-");
    const path = join(dir, "s.jsonl");
    writeFileSync(
      path,
      [header("h"), line(0), cpLine(1, 293620), assistantUsageLine("a", { ...billed(42000, 3000), reasoning: 1234 }), mcLine(1)].join("\n"),
      "utf8",
    );
    const engines = new TailFakeGateway([row("s1", path)]);
    const app = buildApp(engines);
    const res = await app.request("/api/sessions/s1/compactions");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sessionId: string;
      items: Array<{ id: string; tokensBefore: number; tokensAfter: number | null; turn: number; modelCalls: number }>;
      reasoningTokens: number;
    };
    expect(body.sessionId).toBe("s1");
    expect(body.items).toEqual([
      { id: "cp-1", timestamp: "2026-01-02T00:00:00.001Z", tokensBefore: 293620, tokensAfter: 45010, turn: 1, modelCalls: 0, turnsSincePrev: 1, modelCallsSincePrev: 0 },
    ]);
    expect(body.reasoningTokens).toBe(1234);
    expect(engines.engineCalls).toBe(0);
  });

  test("文件不在（未落盘/别名）：回空列表不报错", async () => {
    const engines = new TailFakeGateway([row("s1", "/nonexistent/cp.jsonl")]);
    const app = buildApp(engines);
    const res = await app.request("/api/sessions/s1/compactions");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { items: unknown[]; reasoningTokens: number };
    expect(body.items).toEqual([]);
    expect(body.reasoningTokens).toBe(0);
  });
});
