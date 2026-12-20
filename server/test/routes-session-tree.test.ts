/**
 * session-branching todo 3：GET /api/sessions/:id/tree + POST /api/sessions/:id/navigate
 * 路由层测试。
 * - tree 磁盘优先：多分支 fixture 直读（树形/childCount/activeLeafId=文件末条/全文不下发）
 * - 预览 160 字定死（超长文本截断）
 * - activeLeafId 双口径：在途取引擎 RPC 叶 + unreachableIds 压缩剪除回填；
 *   引擎叶对账失败退回文件末条（stale_state 兑底）
 * - 文件不在回退引擎 getTree RPC（嵌套树平铺）；网关无树通道 501 tree_unsupported
 * - navigate：happy（select 回 leafId+editorText、CAS expectedLeafId 原样透传）/
 *   resume 无 editorText / 引擎在途 409 already_processing / 坏 body 三连 400 /
 *   task-10 缺陷 C：引擎 stale_leaf 映射 409+error.data.leafId（非 stale 码不上抬）
 * - todo 9：POST /edit-assistant（改写副本成新叶，CAS 透传/outcome/entry 回传/坏 body
 *   400/409/501；stale_leaf 变体帧无 errorData 时从原文消息解析 leafId）
 *   + POST /continue（从叶无新 prompt 续跑，CAS 透传/409/501/stale 同源映射）
 * - 鉴权：/api/* cookie 中间件，无 cookie 401
 */
import { describe, expect, test, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createSessionRoutes, TREE_PREVIEW_CHARS } from "../src/api/routes-session";
import { openMetaDb } from "../src/db/meta";
import { openConfigStore } from "../src/conf/config-store";
import { createProjectConfigStores } from "../src/api/config-migration";
import { createAuth } from "../src/auth/password";
import type { EngineGateway } from "../src/api/engine-runtime";
import type {
  EngineCommandInfo,
  EngineEntry,
  EngineModelInfo,
  EngineMessagesPage,
  EngineNavigateTreeInput,
  EngineNavigateTreeResult,
  EngineAssistantEditInput,
  EngineAssistantEditResult,
  EnginePermissionReply,
  EnginePromptInput,
  EngineQueueSnapshot,
  EngineQuestionFrame,
  EngineSessionSummary,
  EngineThinkingLevel,
  EngineTreeNode,
  EngineUsageStats,
} from "../src/adapter/engine-adapter";
import { ApiError } from "../src/api/http";

// 临时目录登记与统一清理（session-file.test 同口径）
const tempDirs: string[] = [];
function mkTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// ── fixture：多分支会话文件（e4/mc 在 A 支，e5 是 e3 的兄弟分支）──────────────

const LONG_TEXT = "x".repeat(300);

function msgEntry(id: string, parentId: string | null, role: "user" | "assistant", text: string): EngineEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: `2026-01-01T00:00:0${id.length}.000Z`,
    message: { role, content: [{ type: "text", text }] },
  };
}

const FIXTURE_ENTRIES: EngineEntry[] = [
  msgEntry("e1", null, "user", "你好，帮我看看这个问题"),
  msgEntry("e2", "e1", "assistant", "好的，我先分析一下"),
  msgEntry("e3", "e2", "user", "换个思路"),
  msgEntry("e4", "e3", "assistant", LONG_TEXT),
  { type: "model_change", id: "mc1", parentId: "e4", timestamp: "2026-01-01T00:00:09.000Z", model: "p/m" },
  msgEntry("e5", "e3", "user", "再试一次"),
];

function writeSessionFile(entries: EngineEntry[]): string {
  const dir = mkTemp("routes-tree-");
  const path = join(dir, "s.jsonl");
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: "hdr-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/p" }),
    ...entries.map((e) => JSON.stringify(e)),
  ];
  writeFileSync(path, lines.join("\n") + "\n");
  return path;
}

/** 引擎嵌套树节点（测试构造用） */
function engineNode(entry: EngineEntry, children: EngineTreeNode[] = []): EngineTreeNode {
  return { entry, children };
}

/** 引擎 RpcCommandError 同形（SDK dist/modes/rpc/rpc-command-error：message +
 *  errorCode + errorData；todo-1 实调 §3.6 原文帧：errorCode="stale_leaf"、
 *  error="Session leaf moved (expected X, now Y)"、errorData={leafId:Y}（edit 变体帧可缺席）） */
function rpcStaleLeaf(expected: string, now: string, withLeafId = true): Error & { errorCode?: string; errorData?: unknown } {
  const err = new Error(`Session leaf moved (expected ${expected}, now ${now})`) as Error & {
    errorCode?: string;
    errorData?: unknown;
  };
  err.errorCode = "stale_leaf";
  if (withLeafId) err.errorData = { leafId: now };
  return err;
}

// ── FakeGateway：仅实现本测试触及的面；树三面可编程 ──────────────────────

class FakeGateway implements EngineGateway {
  /** sessionPath 可选面返回值（指向不存在的文件 = 未落盘/别名回退引擎路径） */
  sessionPathResult = "unset";
  runningValue = false;
  treeGetResult: { tree: EngineTreeNode[]; leafId: string | null } = { tree: [], leafId: null };
  treeGetError: unknown = null;
  navigateResult: EngineNavigateTreeResult = { leafId: null, cancelled: false };
  navigateError: unknown = null;
  capturedNavigate: Array<{ id: string; input: EngineNavigateTreeInput }> = [];
  editResult: EngineAssistantEditResult = { outcome: "edited", leafId: null };
  editError: unknown = null;
  capturedEdit: Array<{ id: string; input: EngineAssistantEditInput }> = [];
  continueError: unknown = null;
  capturedContinue: Array<{ id: string; input?: { expectedLeafId?: string } }> = [];

  async sessionPath(_id: string): Promise<string> {
    return this.sessionPathResult;
  }
  async peekSessionRunning(_id: string): Promise<boolean> {
    return this.runningValue;
  }
  async treeGet(_id: string): Promise<{ tree: EngineTreeNode[]; leafId: string | null }> {
    this.treeGetCalls += 1;
    if (this.treeGetError) throw this.treeGetError;
    return this.treeGetResult;
  }
  /** 整树读取次数（2026-12-20 大会话事故后：运行中叶子对账不得走 treeGet） */
  treeGetCalls = 0;
  /** 轻量取叶（适配层 leafSince 的 fake）：返回值 / 抛错 / 收到的 since 游标 */
  engineLeafValue: string | null = null;
  engineLeafError: unknown = null;
  engineLeafCalls: Array<{ id: string; since: string | undefined }> = [];
  async engineLeaf(id: string, since?: string): Promise<string | null> {
    this.engineLeafCalls.push({ id, since });
    if (this.engineLeafError) throw this.engineLeafError;
    return this.engineLeafValue;
  }
  /** 运行中允许整树读取的文件上限（路由层不可达核对设闸；测试注入小值触发“大会话”分支） */
  treeWhileRunningMaxBytes?: number;
  async treeNavigate(id: string, input: EngineNavigateTreeInput): Promise<EngineNavigateTreeResult> {
    this.capturedNavigate.push({ id, input });
    if (this.navigateError) throw this.navigateError;
    return this.navigateResult;
  }
  async treeEditAssistant(id: string, input: EngineAssistantEditInput): Promise<EngineAssistantEditResult> {
    this.capturedEdit.push({ id, input });
    if (this.editError) throw this.editError;
    return this.editResult;
  }
  async treeContinueFromLeaf(id: string, input?: { expectedLeafId?: string }): Promise<void> {
    this.capturedContinue.push({ id, input });
    if (this.continueError) throw this.continueError;
  }
  async sessionsList(): Promise<EngineSessionSummary[]> {
    return [];
  }
  async createSession(
    _project: string,
    _opts: { provider?: string; modelId?: string; thinkingLevel?: EngineThinkingLevel },
  ): Promise<{ id: string; sessionPath: string; durable: boolean }> {
    throw new ApiError(500, "internal", "not expected");
  }
  async messages(_id: string, _cursor?: string): Promise<EngineMessagesPage> {
    return { entries: [], leafId: null, cursor: null };
  }
  // deno-lint-ignore require-await
  async prompt(
    _id: string,
    _input: {
      text: string;
      images?: EnginePromptInput["images"];
      model?: string;
      thinkingLevel?: EngineThinkingLevel;
      streamingBehavior?: EnginePromptInput["streamingBehavior"];
    },
  ): Promise<{ disposition: string }> {
    return { disposition: "started" };
  }
  async queueList(): Promise<EngineQueueSnapshot> {
    return { steering: [], followUp: [], ordered: [] };
  }
  async queueClear(): Promise<EngineQueueSnapshot> {
    return { steering: [], followUp: [], ordered: [] };
  }
  async abort(): Promise<void> {}
  async permissionRespond(_id: string, _requestId: string, _reply: EnginePermissionReply): Promise<void> {}
  async questionsList(_id: string): Promise<EngineQuestionFrame[]> {
    return [];
  }
  async usage(): Promise<EngineUsageStats> {
    return {
      sessionId: "s1",
      sessionFile: "/proj/s1.jsonl",
      userMessages: 0,
      assistantMessages: 0,
      toolCalls: 0,
      toolResults: 0,
      totalMessages: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      cost: 0,
      contextUsage: { tokens: 0, contextWindow: 1000000, percent: 0 },
    };
  }
  async modelsList(): Promise<EngineModelInfo[]> {
    return [];
  }
  async commandsList(_project: string): Promise<EngineCommandInfo[] | null> {
    return null;
  }
  async deleteSession(): Promise<{ sessionPath: string; fileExisted: boolean }> {
    return { sessionPath: "/proj/s1.jsonl", fileExisted: false };
  }
  async exportSessionHtml(): Promise<{ html: string; row: EngineSessionSummary }> {
    throw new ApiError(409, "session_not_persisted", "not expected");
  }
  async forkSession(): Promise<{ id: string; sessionPath: string; durable: boolean; text: string }> {
    throw new ApiError(500, "internal", "not expected");
  }
  peekActiveSessionPaths(): Promise<string[] | null> {
    return Promise.resolve([]);
  }
  async restartProject(): Promise<void> {}
  async stopAll(): Promise<void> {}
}

function buildApp(engines: EngineGateway): Hono {
  const app = new Hono();
  const configs = openConfigStore({ globalDir: join(mkTemp("routes-tree-cfg-"), "global") });
  const meta = openMetaDb({ path: join(mkTemp("routes-tree-meta-"), "meta.db") });
  app.route("/", createSessionRoutes({ meta, engines, configs, projectConfigs: createProjectConfigStores(configs) }));
  return app;
}

function diskGateway(sessionPath: string): FakeGateway {
  const gateway = new FakeGateway();
  gateway.sessionPathResult = sessionPath;
  return gateway;
}

// ── GET /api/sessions/:id/tree ────────────────────────────────────────────

describe("GET /api/sessions/:id/tree（session-branching todo 3）", () => {
  test("磁盘直读：多分支 fixture 树形/childCount/activeLeafId=末条，全文不下发；非 message 条目不下发", async () => {
    const gateway = diskGateway(writeSessionFile(FIXTURE_ENTRIES));
    const res = await buildApp(gateway).request("/api/sessions/s1/tree");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sessionId: string;
      source: string;
      activeLeafId: string | null;
      nodes: Array<{ id: string; parentId: string | null; role: string; preview: string; timestamp: string; childCount: number }>;
      unreachableIds?: string[];
    };
    expect(body.sessionId).toBe("s1");
    expect(body.source).toBe("disk");
    // 文件序可见节点（header 行、非 message 内部条目均不计——mc1 不下发）
    expect(body.nodes.map((n) => n.id)).toEqual(["e1", "e2", "e3", "e4", "e5"]);
    // parentId 链：e1 根、e3 有两个子（分支点）、e5 与 e4 同父
    expect(body.nodes[0]).toMatchObject({ id: "e1", parentId: null, role: "user", childCount: 1 });
    expect(body.nodes[2]).toMatchObject({ id: "e3", parentId: "e2", childCount: 2 });
    expect(body.nodes[3]).toMatchObject({ id: "e4", parentId: "e3", childCount: 0 }); // 唯一子 mc1 被滤，可见子数重计
    expect(body.nodes[4]).toMatchObject({ id: "e5", parentId: "e3", childCount: 0 });
    // 口径投影（2026-11-18）：非 message 条目（mc1）绝不下发
    expect(body.nodes.some((n) => n.id === "mc1")).toBe(false);
    expect(body.nodes.every((n) => ["user", "assistant"].includes(n.role))).toBe(true);
    // 空闲态（不在途）：activeLeafId = 文件末条 id
    expect(body.activeLeafId).toBe("e5");
    // 全文绝不下发（misleading_success_output：以响应体为准，非日志）
    expect(JSON.stringify(body).includes(LONG_TEXT)).toBe(false);
    // 引擎未参与：treeGet 未被调用
    expect(gateway.capturedNavigate).toHaveLength(0);
  });

  test(`预览截断：超长文本 preview 恰 ${TREE_PREVIEW_CHARS} 字`, async () => {
    const gateway = diskGateway(writeSessionFile(FIXTURE_ENTRIES));
    const res = await buildApp(gateway).request("/api/sessions/s1/tree");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { nodes: Array<{ id: string; preview: string }> };
    const e4 = body.nodes.find((n) => n.id === "e4")!;
    expect(e4.preview).toBe(LONG_TEXT.slice(0, TREE_PREVIEW_CHARS));
    expect(e4.preview.length).toBe(TREE_PREVIEW_CHARS);
  });

  test("activeLeafId 引擎口径：在途取 RPC 叶 + unreachableIds 压缩剪除回填（收窄到可见条目）", async () => {
    const gateway = diskGateway(writeSessionFile(FIXTURE_ENTRIES));
    gateway.runningValue = true;
    // 引擎在 A 支（叶 e4），且压缩后 mc1/e5 不在引擎树中
    gateway.treeGetResult = {
      tree: [engineNode(FIXTURE_ENTRIES[0]!, [engineNode(FIXTURE_ENTRIES[1]!, [engineNode(FIXTURE_ENTRIES[2]!, [engineNode(FIXTURE_ENTRIES[3]!)])])])],
      leafId: "e4",
    };
    const res = await buildApp(gateway).request("/api/sessions/s1/tree");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { source: string; activeLeafId: string | null; unreachableIds?: string[] };
    // 引擎叶优先于文件末条（流式中文件滞后，引擎是真相源）
    expect(body.activeLeafId).toBe("e4");
    expect(body.source).toBe("disk");
    // 磁盘有而引擎树无 = 不可达（文件序）；收窄到可见 message 条目——mc1 被滤不下发，无从展示不可达态
    expect(body.unreachableIds).toEqual(["e5"]);
  });

  test("运行中大会话（文件超上限）：叶子来自分页读、跳过整树与不可达核对；小文件照旧核对（2026-12-20 事故）", async () => {
    const entries = [...FIXTURE_ENTRIES];
    const path = writeSessionFile(entries);
    const big = diskGateway(path);
    big.runningValue = true;
    big.treeWhileRunningMaxBytes = 10; // 注入小阈值：fixture 文件必然超过
    big.engineLeafValue = "e4";
    big.treeGetResult = { tree: [], leafId: "e4" };
    big.treeGetError = new Error("整树读取不该发生");
    const body = (await (await buildApp(big).request("/api/sessions/s1/tree")).json()) as { activeLeafId: string | null; unreachableIds?: string[] };
    expect(body.activeLeafId).toBe("e4");
    expect(body.unreachableIds).toBeUndefined();
    expect(big.treeGetCalls).toBe(0);
    expect(big.engineLeafCalls).toEqual([{ id: "s1", since: "e5" }]);

    const small = diskGateway(path);
    small.runningValue = true;
    small.treeWhileRunningMaxBytes = 10 * 1024 * 1024;
    small.engineLeafValue = "e4";
    small.treeGetResult = {
      tree: [engineNode(entries[0]!, [engineNode(entries[1]!, [engineNode(entries[2]!, [engineNode(entries[3]!)])])])],
      leafId: "e4",
    };
    const body2 = (await (await buildApp(small).request("/api/sessions/s1/tree")).json()) as { activeLeafId: string | null; unreachableIds?: string[] };
    expect(body2.activeLeafId).toBe("e4");
    expect(body2.unreachableIds).toEqual(["e5"]);
    expect(small.treeGetCalls).toBe(1);
  });

  test("口径投影：非 message 链压缩重链（子挂最近可见祖先），childCount 可见重计", async () => {
    // e1 → mc1 → mc2 → e6：e6 的父是被滤掉的 mc2，重链挂到 e1
    const entries: EngineEntry[] = [
      msgEntry("e1", null, "user", "主干开头"),
      { type: "model_change", id: "mc1", parentId: "e1", timestamp: "2026-01-01T00:00:09.000Z", model: "p/m" },
      { type: "custom", id: "mc2", parentId: "mc1", timestamp: "2026-01-01T00:00:09.100Z", data: {} },
      msgEntry("e6", "mc2", "user", "前导链之后的消息"),
    ];
    const gateway = diskGateway(writeSessionFile(entries));
    const res = await buildApp(gateway).request("/api/sessions/s1/tree");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      nodes: Array<{ id: string; parentId: string | null; childCount: number }>;
      activeLeafId: string | null;
    };
    expect(body.nodes.map((n) => n.id)).toEqual(["e1", "e6"]);
    expect(body.nodes[0]).toMatchObject({ id: "e1", parentId: null, childCount: 1 });
    expect(body.nodes[1]).toMatchObject({ id: "e6", parentId: "e1", childCount: 0 }); // 跨滤重链
    expect(body.activeLeafId).toBe("e6");
  });

  test("口径投影：叶落在被滤条目时回溯最近可见条目；纯噪声会话空树空叶", async () => {
    // 叶 = mc3（model_change）：activeLeafId 回溯到 e1，否则前端当前路径高亮丢失
    const leafOnNoise: EngineEntry[] = [
      msgEntry("e1", null, "user", "唯一消息"),
      { type: "model_change", id: "mc3", parentId: "e1", timestamp: "2026-01-01T00:00:09.000Z", model: "p/m" },
    ];
    const gateway = diskGateway(writeSessionFile(leafOnNoise));
    const res = await buildApp(gateway).request("/api/sessions/s1/tree");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { nodes: Array<{ id: string }>; activeLeafId: string | null };
    expect(body.nodes.map((n) => n.id)).toEqual(["e1"]);
    expect(body.activeLeafId).toBe("e1");

    // 纯噪声（引擎启动前导链，无任何 message）：空树 + null 叶（前端渲染空态）
    const noiseOnly: EngineEntry[] = [
      { type: "model_change", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", model: "p/m" },
      { type: "thinking_level_change", id: "t1", parentId: "m1", timestamp: "2026-01-01T00:00:01.100Z", level: "off" },
      { type: "custom", id: "c1", parentId: "t1", timestamp: "2026-01-01T00:00:01.200Z", data: {} },
    ];
    const gw2 = diskGateway(writeSessionFile(noiseOnly));
    const res2 = await buildApp(gw2).request("/api/sessions/s1/tree");
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as { nodes: Array<{ id: string }>; activeLeafId: string | null };
    expect(body2.nodes).toEqual([]);
    expect(body2.activeLeafId).toBeNull();
  });

  test("引擎回退口径投影：嵌套树内非 message 条目同样滤除重链，引擎叶回溯", async () => {
    const gateway = new FakeGateway();
    gateway.sessionPathResult = join(mkTemp("routes-tree-missing-"), "missing.jsonl");
    // e1 → mc1 → e6 嵌套；引擎叶落在 mc1（非 message）
    gateway.treeGetResult = {
      tree: [
        engineNode(
          msgEntry("e1", null, "user", "主干开头"),
          [
            engineNode(
              { type: "model_change", id: "mc1", parentId: "e1", timestamp: "2026-01-01T00:00:09.000Z", model: "p/m" } as EngineEntry,
              [engineNode(msgEntry("e6", "mc1", "user", "嵌套树里的消息"))],
            ),
          ],
        ),
      ],
      leafId: "mc1",
    };
    const res = await buildApp(gateway).request("/api/sessions/s1/tree");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      source: string;
      activeLeafId: string | null;
      nodes: Array<{ id: string; parentId: string | null; childCount: number }>;
    };
    expect(body.source).toBe("engine");
    expect(body.nodes.map((n) => n.id)).toEqual(["e1", "e6"]);
    expect(body.nodes[1]).toMatchObject({ id: "e6", parentId: "e1", childCount: 0 });
    expect(body.activeLeafId).toBe("e1"); // 引擎叶 mc1 被滤，回溯最近可见 e1
  });

  test("引擎叶对账失败退回文件末条（stale_state 兑底不炸读取）", async () => {
    const gateway = diskGateway(writeSessionFile(FIXTURE_ENTRIES));
    gateway.runningValue = true;
    gateway.treeGetError = new Error("rpc down");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await buildApp(gateway).request("/api/sessions/s1/tree");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { activeLeafId: string | null; unreachableIds?: string[] };
      expect(body.activeLeafId).toBe("e5");
      expect(body.unreachableIds).toBeUndefined();
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("引擎回退：文件不在走 getTree RPC，嵌套树平铺 childCount=children 长度", async () => {
    const gateway = new FakeGateway();
    // sessionPath 面在但文件不存在（未落盘/别名）
    gateway.sessionPathResult = join(mkTemp("routes-tree-missing-"), "missing.jsonl");
    gateway.treeGetResult = {
      tree: [
        engineNode(FIXTURE_ENTRIES[0]!, [engineNode(FIXTURE_ENTRIES[1]!, [engineNode(FIXTURE_ENTRIES[2]!)])]),
      ],
      leafId: "e3",
    };
    const res = await buildApp(gateway).request("/api/sessions/s1/tree");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      source: string;
      activeLeafId: string | null;
      nodes: Array<{ id: string; childCount: number; role: string; parentId: string | null }>;
    };
    expect(body.source).toBe("engine");
    expect(body.activeLeafId).toBe("e3");
    expect(body.nodes.map((n) => n.id)).toEqual(["e1", "e2", "e3"]);
    expect(body.nodes[0]).toMatchObject({ id: "e1", parentId: null, role: "user", childCount: 1 });
    expect(body.nodes[2]).toMatchObject({ id: "e3", childCount: 0 });
  });

  test("网关无树通道：501 tree_unsupported", async () => {
    const gateway = new FakeGateway();
    // 网关无 sessionPath 直读面（老 fake）且无 treeGet
    (gateway as Partial<EngineGateway>).sessionPath = undefined;
    (gateway as Partial<EngineGateway>).treeGet = undefined;
    const res = await buildApp(gateway).request("/api/sessions/s1/tree");
    expect(res.status).toBe(501);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("tree_unsupported");
  });
});

// ── POST /api/sessions/:id/navigate ───────────────────────────────────────

describe("POST /api/sessions/:id/navigate（session-branching todo 3）", () => {
  test("happy：select 回 leafId+editorText，入参（含 CAS expectedLeafId）原样透传", async () => {
    const gateway = new FakeGateway();
    gateway.navigateResult = { leafId: "e3", cancelled: false, editorText: "回填原文" };
    const res = await buildApp(gateway).request("/api/sessions/s1/navigate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entryId: "e3", intent: "select", expectedLeafId: "e5" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { sessionId: string; leafId: string | null; editorText?: string; cancelled?: boolean };
    expect(body).toEqual({ sessionId: "s1", leafId: "e3", editorText: "回填原文" });
    // CAS 透传断言：网关收到的入参与请求体逐字段一致
    expect(gateway.capturedNavigate).toEqual([
      { id: "s1", input: { entryId: "e3", intent: "select", expectedLeafId: "e5" } },
    ]);
  });

  test("resume 无 expectedLeafId：回执无 editorText 字段，透传缺省", async () => {
    const gateway = new FakeGateway();
    gateway.navigateResult = { leafId: "e2", cancelled: false };
    const res = await buildApp(gateway).request("/api/sessions/s1/navigate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entryId: "e2", intent: "resume" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { leafId: string | null; editorText?: string };
    expect(body.leafId).toBe("e2");
    expect("editorText" in body).toBe(false);
    const captured = gateway.capturedNavigate.at(-1)!;
    expect(captured.input).toEqual({ entryId: "e2", intent: "resume", expectedLeafId: undefined });
  });

  test("引擎在途 409 already_processing（错误码保持，fork 先例同款）", async () => {
    const gateway = new FakeGateway();
    gateway.navigateError = new ApiError(409, "already_processing", "该会话回合进行中，导航前请等待回合结束或 abort");
    const res = await buildApp(gateway).request("/api/sessions/s1/navigate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entryId: "e3", intent: "select" }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("already_processing");
    expect(body.error.message).toContain("回合进行中");
  });

  test("task-10 缺陷 C：引擎 stale_leaf 拒绝映射 409 + error.data.leafId 附引擎当前叶（todo-1 §4 映射表）", async () => {
    const gateway = new FakeGateway();
    gateway.navigateError = rpcStaleLeaf("b2019836", "9587b1e7");
    const res = await buildApp(gateway).request("/api/sessions/s1/navigate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entryId: "e3", intent: "select", expectedLeafId: "b2019836" }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string; message: string; data?: { leafId?: string } } };
    expect(body.error.code).toBe("stale_leaf");
    expect(body.error.message).toContain("Session leaf moved (expected b2019836, now 9587b1e7)");
    // 引擎拒答自带的新叶原样透传（客户端校准重试的 CAS 值）
    expect(body.error.data).toEqual({ leafId: "9587b1e7" });
  });

  test("非 stale 引擎业务码不上抬 409（映射只锁 stale_leaf，其余原样上抛）", async () => {
    const gateway = new FakeGateway();
    const err = new Error("Entry sb-no-such-entry-000 not found") as Error & { errorCode?: string };
    err.errorCode = "not_found";
    gateway.navigateError = err;
    const res = await buildApp(gateway).request("/api/sessions/s1/navigate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entryId: "e3", intent: "select" }),
    });
    expect(res.status).toBe(500); // 既有行为：无映射落 internal（todo 3 范围不变）
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("internal");
  });

  test("坏 body 三连：缺 entryId/坏 intent/坏 expectedLeafId/非 JSON 各自独立错误码", async () => {
    const app = buildApp(new FakeGateway());
    const post = (raw: string) =>
      app.request("/api/sessions/s1/navigate", { method: "POST", headers: { "content-type": "application/json" }, body: raw });

    const noEntry = await post(JSON.stringify({ intent: "select" }));
    expect(noEntry.status).toBe(400);
    expect(((await noEntry.json()) as { error: { code: string } }).error.code).toBe("invalid_entry");

    const badIntent = await post(JSON.stringify({ entryId: "e3", intent: "jump" }));
    expect(badIntent.status).toBe(400);
    expect(((await badIntent.json()) as { error: { code: string } }).error.code).toBe("invalid_intent");

    const badLeaf = await post(JSON.stringify({ entryId: "e3", intent: "select", expectedLeafId: 42 }));
    expect(badLeaf.status).toBe(400);
    expect(((await badLeaf.json()) as { error: { code: string } }).error.code).toBe("invalid_leaf");

    const badJson = await post("not-json");
    expect(badJson.status).toBe(400);
    expect(((await badJson.json()) as { error: { code: string } }).error.code).toBe("invalid_json");
  });

  test("网关无导航通道：501 tree_unsupported", async () => {
    const gateway = new FakeGateway();
    (gateway as Partial<EngineGateway>).treeNavigate = undefined;
    const res = await buildApp(gateway).request("/api/sessions/s1/navigate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entryId: "e3", intent: "select" }),
    });
    expect(res.status).toBe(501);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("tree_unsupported");
  });
});

// ── POST /api/sessions/:id/edit-assistant（todo 9：edit_assistant_message）──────

describe("POST /api/sessions/:id/edit-assistant（session-branching todo 9）", () => {
  test("happy：改写副本成新叶，outcome/leafId/entry 回传，CAS expectedLeafId 原样透传", async () => {
    const gateway = new FakeGateway();
    gateway.editResult = {
      outcome: "edited",
      leafId: "copy-graft-1",
      entry: FIXTURE_ENTRIES[1]!,
    };
    const res = await buildApp(gateway).request("/api/sessions/s1/edit-assistant", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entryId: "e2", text: "编辑后的回复", expectedLeafId: "e5" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sessionId: string;
      outcome: string;
      leafId: string | null;
      entry?: EngineEntry;
    };
    expect(body.sessionId).toBe("s1");
    expect(body.outcome).toBe("edited");
    expect(body.leafId).toBe("copy-graft-1");
    expect(body.entry?.id).toBe("e2");
    // CAS 透传断言：网关收到的入参与请求体逐字段一致（误导性成功输出防线）
    expect(gateway.capturedEdit).toEqual([
      { id: "s1", input: { entryId: "e2", text: "编辑后的回复", expectedLeafId: "e5" } },
    ]);
  });

  test("坏 body：缺 entryId / 空 text / 坏 expectedLeafId 各自独立 400 错误码", async () => {
    const app = buildApp(new FakeGateway());
    const post = (raw: string) =>
      app.request("/api/sessions/s1/edit-assistant", { method: "POST", headers: { "content-type": "application/json" }, body: raw });

    const noEntry = await post(JSON.stringify({ text: "x" }));
    expect(noEntry.status).toBe(400);
    expect(((await noEntry.json()) as { error: { code: string } }).error.code).toBe("invalid_entry");

    const blankText = await post(JSON.stringify({ entryId: "e2", text: "   " }));
    expect(blankText.status).toBe(400);
    expect(((await blankText.json()) as { error: { code: string } }).error.code).toBe("invalid_text");

    const badLeaf = await post(JSON.stringify({ entryId: "e2", text: "x", expectedLeafId: 42 }));
    expect(badLeaf.status).toBe(400);
    expect(((await badLeaf.json()) as { error: { code: string } }).error.code).toBe("invalid_leaf");
  });

  test("引擎在途 409 already_processing（单驱动纪律，treeNavigate 同款）", async () => {
    const gateway = new FakeGateway();
    gateway.editError = new ApiError(409, "already_processing", "该会话回合进行中，编辑前请等待回合结束或 abort");
    const res = await buildApp(gateway).request("/api/sessions/s1/edit-assistant", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entryId: "e2", text: "x" }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("already_processing");
  });

  test("task-10 缺陷 C：edit 变体帧不带 errorData——仍 409 stale_leaf，leafId 从引擎原文消息解析", async () => {
    const gateway = new FakeGateway();
    gateway.editError = rpcStaleLeaf("sb-stale-leaf-000", "8f353a3b", false);
    const res = await buildApp(gateway).request("/api/sessions/s1/edit-assistant", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entryId: "e2", text: "x", expectedLeafId: "sb-stale-leaf-000" }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string; data?: { leafId?: string } } };
    expect(body.error.code).toBe("stale_leaf");
    // errorData 缺席：回退解析原文消息 now 位（todo-1 §3.6 edit 变体帧形态）
    expect(body.error.data).toEqual({ leafId: "8f353a3b" });
  });

  test("网关无编辑通道：501 tree_unsupported", async () => {
    const gateway = new FakeGateway();
    (gateway as Partial<EngineGateway>).treeEditAssistant = undefined;
    const res = await buildApp(gateway).request("/api/sessions/s1/edit-assistant", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entryId: "e2", text: "x" }),
    });
    expect(res.status).toBe(501);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("tree_unsupported");
  });
});

// ── POST /api/sessions/:id/continue（todo 9：continue_from_leaf）──────────

describe("POST /api/sessions/:id/continue（session-branching todo 9）", () => {
  test("happy：从叶无新 prompt 续跑，expectedLeafId 透传，回 sessionId", async () => {
    const gateway = new FakeGateway();
    const res = await buildApp(gateway).request("/api/sessions/s1/continue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedLeafId: "copy-graft-1" }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()) as unknown).toEqual({ sessionId: "s1" });
    expect(gateway.capturedContinue).toEqual([{ id: "s1", input: { expectedLeafId: "copy-graft-1" } }]);
  });

  test("空体缺省：不带 expectedLeafId 也可续跑（宿主预留 CAS 通道缺省不发）", async () => {
    const gateway = new FakeGateway();
    const res = await buildApp(gateway).request("/api/sessions/s1/continue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(gateway.capturedContinue).toEqual([{ id: "s1", input: { expectedLeafId: undefined } }]);
  });

  test("引擎在途 409 already_processing；坏 expectedLeafId 400 invalid_leaf", async () => {
    const gateway = new FakeGateway();
    gateway.continueError = new ApiError(409, "already_processing", "该会话回合进行中，续跑前请等待回合结束或 abort");
    const res = await buildApp(gateway).request("/api/sessions/s1/continue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("already_processing");

    const badLeaf = await buildApp(new FakeGateway()).request("/api/sessions/s1/continue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedLeafId: "" }),
    });
    expect(badLeaf.status).toBe(400);
    expect(((await badLeaf.json()) as { error: { code: string } }).error.code).toBe("invalid_leaf");
  });

  test("task-10 缺陷 C 同源映射：continue 若拒 stale_leaf 同归 409+data.leafId（引擎启用 CAS 后零改动受益）", async () => {
    const gateway = new FakeGateway();
    gateway.continueError = rpcStaleLeaf("copy-graft-1", "copy-graft-2");
    const res = await buildApp(gateway).request("/api/sessions/s1/continue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedLeafId: "copy-graft-1" }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string; data?: { leafId?: string } } };
    expect(body.error.code).toBe("stale_leaf");
    expect(body.error.data).toEqual({ leafId: "copy-graft-2" });
  });

  test("网关无续跑通道：501 tree_unsupported", async () => {
    const gateway = new FakeGateway();
    (gateway as Partial<EngineGateway>).treeContinueFromLeaf = undefined;
    const res = await buildApp(gateway).request("/api/sessions/s1/continue", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(501);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("tree_unsupported");
  });
});

// ── 鉴权（/api/* cookie 中间件，auth.test 同款装配）────────────────────────

describe("tree/navigate 鉴权", () => {
  test("无 cookie：GET /tree 与 POST /navigate 均 401", async () => {
    const dataDir = mkTemp("routes-tree-auth-");
    const auth = createAuth(dataDir, "test-pass");
    const app = new Hono();
    app.use("/api/*", auth.middleware);
    app.route("/", buildApp(new FakeGateway()));
    const tree = await app.request("/api/sessions/s1/tree");
    expect(tree.status).toBe(401);
    const nav = await app.request("/api/sessions/s1/navigate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entryId: "e3", intent: "select" }),
    });
    expect(nav.status).toBe(401);
  });
});

// ── GET /api/sessions/:id/messages?path=1（B1，2026-12-17 分支切换第一批）──────────
// 文件序 fixture：e1 e2 e3 e4 mc1 e5（mc1 挂 e4 下；e5 是 e3 的兄弟分支）

describe("GET /api/sessions/:id/messages?path=1（路径模式窗口）", () => {
  type Page = {
    entries: Array<{ id: string }>;
    leafId: string | null;
    cursor: string | null;
    hasMore: boolean;
    oldestId: string | null;
    path?: boolean;
    pathTruncated?: boolean;
  };

  test("无叶、引擎未运行：按文件叶取路径段，不带兄弟分支，cursor=文件末条", async () => {
    const gateway = diskGateway(writeSessionFile(FIXTURE_ENTRIES));
    const res = await buildApp(gateway).request("/api/sessions/s1/messages?path=1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Page;
    expect(body.path).toBe(true);
    expect(body.pathTruncated).toBe(false);
    expect(body.entries.map((e) => e.id)).toEqual(["e1", "e2", "e3", "e5"]);
    expect(body.leafId).toBe("e5");
    expect(body.cursor).toBe("e5");
    expect(body.oldestId).toBe("e1");
    expect(body.hasMore).toBe(false);
  });

  test("显式 leaf=e4：只含 e4 的祖先链（兄弟 e5 不带），cursor 仍是文件末条 e5", async () => {
    const gateway = diskGateway(writeSessionFile(FIXTURE_ENTRIES));
    const body = (await (await buildApp(gateway).request("/api/sessions/s1/messages?path=1&leaf=e4")).json()) as Page;
    expect(body.entries.map((e) => e.id)).toEqual(["e1", "e2", "e3", "e4"]);
    expect(body.leafId).toBe("e4");
    expect(body.cursor).toBe("e5");
  });

  test("引擎运行中：缺省叶取引擎叶（轻量分页读 engineLeaf，不走 treeGet）；引擎叶不在索引时回退文件叶", async () => {
    const path = writeSessionFile(FIXTURE_ENTRIES);
    const running = diskGateway(path);
    running.runningValue = true;
    running.engineLeafValue = "e4";
    running.treeGetResult = { tree: [], leafId: "e4" };
    const body = (await (await buildApp(running).request("/api/sessions/s1/messages?path=1")).json()) as Page;
    expect(body.leafId).toBe("e4");
    expect(body.entries.map((e) => e.id)).toEqual(["e1", "e2", "e3", "e4"]);
    // 2026-12-20 大会话事故后：运行中不再整读引擎树；游标 = 磁盘末条
    expect(running.treeGetCalls).toBe(0);
    expect(running.engineLeafCalls).toEqual([{ id: "s1", since: "e5" }]);

    const drifted = diskGateway(path);
    drifted.runningValue = true;
    drifted.engineLeafValue = "not-on-disk-yet";
    const fallback = (await (await buildApp(drifted).request("/api/sessions/s1/messages?path=1")).json()) as Page;
    expect(fallback.leafId).toBe("e5");
    expect(fallback.entries.map((e) => e.id)).toEqual(["e1", "e2", "e3", "e5"]);
    expect(drifted.treeGetCalls).toBe(0);
  });

  test("引擎运行中、网关无 engineLeaf 面或分页读失败：不调 treeGet，叶退回文件末条", async () => {
    const path = writeSessionFile(FIXTURE_ENTRIES);
    const failing = diskGateway(path);
    failing.runningValue = true;
    failing.engineLeafError = new Error("Entry not found: e5");
    failing.treeGetResult = { tree: [], leafId: "e4" };
    const body = (await (await buildApp(failing).request("/api/sessions/s1/messages?path=1")).json()) as Page;
    expect(body.leafId).toBe("e5");
    expect(failing.treeGetCalls).toBe(0);
    const noFace = diskGateway(path);
    noFace.runningValue = true;
    (noFace as { engineLeaf?: unknown }).engineLeaf = undefined;
    noFace.treeGetResult = { tree: [], leafId: "e4" };
    const body2 = (await (await buildApp(noFace).request("/api/sessions/s1/messages?path=1")).json()) as Page;
    expect(body2.leafId).toBe("e5");
    expect(noFace.treeGetCalls).toBe(0);
  });

  test("显式 leaf 不在索引 → 409 cursor_invalid；锚不在叶的链上 → 409", async () => {
    const gateway = diskGateway(writeSessionFile(FIXTURE_ENTRIES));
    const app = buildApp(gateway);
    expect((await app.request("/api/sessions/s1/messages?path=1&leaf=ghost")).status).toBe(409);
    expect((await app.request("/api/sessions/s1/messages?path=1&leaf=e5&before=e4")).status).toBe(409);
  });

  test("路径翻页：before=e3&leaf=e5 取锚之前的段；裸 before（无 path）文件序窗口不变", async () => {
    const gateway = diskGateway(writeSessionFile(FIXTURE_ENTRIES));
    const app = buildApp(gateway);
    const paged = (await (await app.request("/api/sessions/s1/messages?path=1&leaf=e5&before=e3")).json()) as Page;
    expect(paged.entries.map((e) => e.id)).toEqual(["e1", "e2"]);
    expect(paged.leafId).toBe("e5");
    expect(paged.hasMore).toBe(false);

    const bare = (await (await app.request("/api/sessions/s1/messages?before=e5")).json()) as Page;
    expect(bare.path).toBeUndefined();
    expect(bare.entries.map((e) => e.id)).toEqual(["e1", "e2", "e3", "e4", "mc1", "e5"]);
  });
});
