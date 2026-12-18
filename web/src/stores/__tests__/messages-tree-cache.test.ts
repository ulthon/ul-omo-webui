// 会话树缓存（分支体验第三批 T3a，2026-12-18）：loadTree 在途共享、命中缓存不出网、
// invalidateTree 后重拉；三处自动失效（切叶落地 / compacting 结束 / agent_end）；
// 在途期间失效则该次结果不落缓存；clearSession 连带清树缓存。只断言机器值。
// @ts-nocheck
import { describe, expect, test, beforeEach, vi } from "vitest";

const { useMessagesStore } = await import("@/stores/messages");

const SID = "s1";

function msg(id, parentId, role = "user", text = id) {
  return {
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:00.000Z",
    message: { role, content: [{ type: "text", text }] },
  };
}
function tree(leafId = "a1") {
  return {
    sessionId: SID,
    source: "disk",
    nodes: [
      { id: "u1", parentId: null, role: "user", preview: "u1", timestamp: "2026-01-01T00:00:00.000Z" },
      { id: "a1", parentId: "u1", role: "assistant", preview: "a1", timestamp: "2026-01-01T00:00:01.000Z" },
    ],
    activeLeafId: leafId,
  };
}
function seed() {
  useMessagesStore.getState().setEntries(SID, [msg("u1", null), msg("a1", "u1", "assistant")], "a1", "a1");
}

beforeEach(() => {
  useMessagesStore.setState({ bySession: {}, treeBySession: {} });
});

describe("loadTree / invalidateTree", () => {
  test("并发 loadTree 只出网一次；命中缓存后不再出网", async () => {
    const fetchTree = vi.fn(async () => tree());
    const deps = { fetchTree };
    const [p1, p2] = [useMessagesStore.getState().loadTree(SID, deps), useMessagesStore.getState().loadTree(SID, deps)];
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(fetchTree).toHaveBeenCalledTimes(1);
    expect(r1).toBe(r2);
    expect(useMessagesStore.getState().treeBySession[SID]).toBe(r1);
    const r3 = await useMessagesStore.getState().loadTree(SID, deps);
    expect(fetchTree).toHaveBeenCalledTimes(1);
    expect(r3).toBe(r1);
  });

  test("invalidateTree 后重拉；无缓存时 invalidateTree 为 no-op（state 引用不变）", async () => {
    const fetchTree = vi.fn(async () => tree());
    await useMessagesStore.getState().loadTree(SID, { fetchTree });
    useMessagesStore.getState().invalidateTree(SID);
    expect(useMessagesStore.getState().treeBySession[SID]).toBeUndefined();
    await useMessagesStore.getState().loadTree(SID, { fetchTree });
    expect(fetchTree).toHaveBeenCalledTimes(2);
    const before = useMessagesStore.getState();
    useMessagesStore.getState().invalidateTree("other");
    expect(useMessagesStore.getState()).toBe(before);
  });

  test("取数失败不落缓存，下次重拉", async () => {
    const fetchTree = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce(tree());
    await expect(useMessagesStore.getState().loadTree(SID, { fetchTree })).rejects.toThrow("boom");
    expect(useMessagesStore.getState().treeBySession[SID]).toBeUndefined();
    await useMessagesStore.getState().loadTree(SID, { fetchTree });
    expect(fetchTree).toHaveBeenCalledTimes(2);
    expect(useMessagesStore.getState().treeBySession[SID]).toBeDefined();
  });

  test("在途期间失效：该次结果不落缓存，下次重拉", async () => {
    let resolve: (v: unknown) => void = () => {};
    const fetchTree = vi
      .fn()
      .mockImplementationOnce(() => new Promise((r) => (resolve = r)))
      .mockResolvedValueOnce(tree("a2"));
    const p = useMessagesStore.getState().loadTree(SID, { fetchTree });
    useMessagesStore.getState().invalidateTree(SID);
    resolve(tree());
    await p;
    expect(useMessagesStore.getState().treeBySession[SID]).toBeUndefined();
    await useMessagesStore.getState().loadTree(SID, { fetchTree });
    expect(fetchTree).toHaveBeenCalledTimes(2);
    expect(useMessagesStore.getState().treeBySession[SID].activeLeafId).toBe("a2");
  });
});

describe("三处自动失效", () => {
  test("compacting 结束（setCompacting false）失效树缓存", async () => {
    seed();
    await useMessagesStore.getState().loadTree(SID, { fetchTree: async () => tree() });
    expect(useMessagesStore.getState().treeBySession[SID]).toBeDefined();
    useMessagesStore.getState().setCompacting(SID, true, "auto");
    expect(useMessagesStore.getState().treeBySession[SID]).toBeDefined(); // 开始不失效
    useMessagesStore.getState().setCompacting(SID, false);
    expect(useMessagesStore.getState().treeBySession[SID]).toBeUndefined();
  });

  test("agent_end 落定失效树缓存", async () => {
    seed();
    await useMessagesStore.getState().loadTree(SID, { fetchTree: async () => tree() });
    useMessagesStore.getState().applyWireEvent(SID, { type: "agent_end" });
    expect(useMessagesStore.getState().treeBySession[SID]).toBeUndefined();
  });

  test("切叶落地（leafNavSeq 自增）失效树缓存", async () => {
    seed();
    await useMessagesStore.getState().loadTree(SID, { fetchTree: async () => tree() });
    const r = await useMessagesStore.getState().switchLeaf(SID, "u1", {
      navigate: async () => ({ sessionId: SID, leafId: "u1" }),
      fetchWindow: async () => ({ sessionId: SID, entries: [msg("u1", null)], leafId: "u1", cursor: "u1", hasMore: false, oldestId: "u1" }),
    });
    expect(r.ok).toBe(true);
    expect(useMessagesStore.getState().bySession[SID].leafNavSeq).toBe(1);
    expect(useMessagesStore.getState().treeBySession[SID]).toBeUndefined();
  });

  test("clearSession 连带清树缓存", async () => {
    seed();
    await useMessagesStore.getState().loadTree(SID, { fetchTree: async () => tree() });
    useMessagesStore.getState().clearSession(SID);
    expect(useMessagesStore.getState().treeBySession[SID]).toBeUndefined();
  });
});
