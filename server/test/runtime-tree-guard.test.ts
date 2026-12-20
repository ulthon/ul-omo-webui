// 运行中大会话整树读取总闸（2026-12-20）：ProjectRuntime.treeGet 在 ensureForSession 之前用
// resolveSession（不拉起引擎）取文件路径，有在途回合且文件超上限直接拒 413
// tree_too_large_while_running，管理器零接触；空闲或小文件放行——本测试用一个一碰就抛的假管理器
// 证明"放行"确实走到了 ensureForSession 那一步。背景：引擎 get_tree 无分页无字段裁剪，大会话
//（25MB/39MB）回包超 worker 单帧 16MB 上限会被隔离 worker、拗断在途回合。
import { describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProjectRuntime, TREE_WHILE_RUNNING_MAX_BYTES } from "../src/api/engine-runtime";
import { encodeCwdToSessionDirName } from "../src/adapter/senpi-adapter";
import { ApiError } from "../src/api/http";

const PROJECT = "/tmp/opencode/rt-tree-guard-proj";
const ID = "01d66666-0000-7000-8000-000000000007";
const BODY =
  JSON.stringify({ type: "session", version: 3, id: ID, timestamp: "2026-01-01T00:00:00.000Z", cwd: PROJECT }) +
  "\n" +
  JSON.stringify({ type: "message", id: "e1", timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "hi" } }) +
  "\n";

function setup(opts: { maxBytes?: number } = {}) {
  const root = mkdtempSync(join("/tmp", "rt-tree-guard-"));
  const agentDir = join(root, "agent");
  const dir = join(agentDir, "sessions", encodeCwdToSessionDirName(PROJECT));
  mkdirSync(dir, { recursive: true });
  const sessionPath = join(dir, `${ID}.jsonl`);
  writeFileSync(sessionPath, BODY);
  let touched = 0;
  // 一碰就抛的假管理器：任何方法调用都计数并抛错——证明守卫路径没碰它、放行路径碰到了它
  const manager = new Proxy(
    {},
    {
      get: () => () => {
        touched += 1;
        throw new Error("manager touched");
      },
    },
  ) as never;
  const rt = new ProjectRuntime(manager, PROJECT, {
    listProjects: () => [PROJECT],
    agentDir,
    ...(opts.maxBytes !== undefined ? { treeWhileRunningMaxBytes: opts.maxBytes } : {}),
  });
  const runningTurns = (rt as unknown as { runningTurns: Map<string, unknown> }).runningTurns;
  return { root, sessionPath, rt, runningTurns, touched: () => touched };
}

describe("ProjectRuntime.treeGet 运行中大会话总闸", () => {
  test("有在途回合且文件超上限：拒 413 tree_too_large_while_running，管理器零接触", async () => {
    const h = setup({ maxBytes: 16 });
    h.runningTurns.set(h.sessionPath, {});
    try {
      await expect(h.rt.treeGet(ID)).rejects.toMatchObject({ status: 413, code: "tree_too_large_while_running" });
      await expect(h.rt.treeGet(ID)).rejects.toBeInstanceOf(ApiError);
      expect(h.touched()).toBe(0);
    } finally {
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  test("有在途回合但文件不超上限：放行到 ensureForSession（假管理器被碰到）", async () => {
    const h = setup({ maxBytes: 1024 * 1024 });
    h.runningTurns.set(h.sessionPath, {});
    try {
      await expect(h.rt.treeGet(ID)).rejects.toThrow("manager touched");
      expect(h.touched()).toBeGreaterThan(0);
    } finally {
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  test("无在途回合的大文件：放行到 ensureForSession", async () => {
    const h = setup({ maxBytes: 16 });
    try {
      await expect(h.rt.treeGet(ID)).rejects.toThrow("manager touched");
    } finally {
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  test("轻量取叶 engineLeaf 不受总闸影响（运行中大文件照样放行到适配层）", async () => {
    const h = setup({ maxBytes: 16 });
    h.runningTurns.set(h.sessionPath, {});
    try {
      await expect(h.rt.engineLeaf(ID, "e1")).rejects.toThrow("manager touched");
    } finally {
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  test("上限缺省 = TREE_WHILE_RUNNING_MAX_BYTES（8MB），注入值优先", () => {
    const a = setup();
    expect(a.rt.treeWhileRunningMaxBytes).toBe(TREE_WHILE_RUNNING_MAX_BYTES);
    expect(TREE_WHILE_RUNNING_MAX_BYTES).toBe(8 * 1024 * 1024);
    rmSync(a.root, { recursive: true, force: true });
    const b = setup({ maxBytes: 123 });
    expect(b.rt.treeWhileRunningMaxBytes).toBe(123);
    rmSync(b.root, { recursive: true, force: true });
  });
});
