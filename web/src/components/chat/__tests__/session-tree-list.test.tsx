// @ts-nocheck
// 共用树列表与浮层搜索过滤（分支体验第三批 T1/T6，2026-12-18）：
// - filterTreeRows 纯函数：空查询原引用、大小写不敏感、三档过滤、叶被滤掉不报错
// - SessionTreeList 三态冒烟：loading / error / done（含 panel 变体缩进封顶）
// - 浮层：有搜索词时 Esc 只清空（浮层仍在），再按 Esc 才关；过滤按钮切档
// 环境说明同 session-tree-overlay.test.tsx：@ts-nocheck + 动态 import + @happy-dom 全局注册
// + createRoot + dispatchEvent；portal 渲染进 document.body，断言查全文档。
import { describe, expect, test, afterEach } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}
window.matchMedia = ((query: string) =>
  ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SessionTreeList } = await import("@/components/chat/session-tree-list");
const { SessionTreeOverlay } = await import("@/components/chat/session-tree-overlay");
const { deriveTreeRows, filterTreeRows } = await import("@/components/chat/session-tree-rows");
const { useUiStore } = await import("@/stores/ui");

const SID = "s-tree-list";
function node(id, parentId, overrides = {}) {
  return { id, parentId, role: "user", preview: `preview-${id}`, timestamp: "2026-11-14T10:00:00.000Z", childCount: 0, ...overrides };
}
function fixture() {
  return {
    sessionId: SID,
    source: "disk",
    nodes: [
      node("u1", null, { childCount: 2, preview: "长会话第 100 条用户消息" }),
      node("a1", "u1", { role: "assistant", preview: "第 101 条回复", childCount: 2 }),
      node("u2", "a1", { preview: "第二条 Branch" }),
      node("u2x", "a1", { preview: "离径分支" }),
    ],
    activeLeafId: "u2",
  };
}
const mounted = [];
function mount(Component, props) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  // R2（2026-12-18）：有分叉的树缺省进分支视图；本文件的浮层断言是全部节点视图，钉死 nodes
  if (props.sessionId) {
    act(() => {
      useUiStore.setState((s) => ({ treeViewBySession: { ...s.treeViewBySession, [props.sessionId]: "nodes" } }));
    });
  }
  act(() => {
    root.render(createElement(Component, props));
  });
  mounted.push({ host, root });
  return { host, root };
}
function setInput(el, value) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
afterEach(() => {
  for (const m of mounted.splice(0)) {
    act(() => m.root.unmount());
    m.host.remove();
  }
});

describe("filterTreeRows 纯函数", () => {
  const { rows, pathIds } = deriveTreeRows(fixture());
  const ids = (list) => list.map((r) => r.node.id);

  test("空查询 + all：原引用返回", () => {
    expect(filterTreeRows(rows, { query: "", mode: "all" }, pathIds)).toBe(rows);
    expect(filterTreeRows(rows, { query: "   ", mode: "all" }, pathIds)).toBe(rows);
  });
  test("大小写不敏感的包含匹配（预览与角色）", () => {
    expect(ids(filterTreeRows(rows, { query: "branch", mode: "all" }, pathIds))).toEqual(["u2"]);
    expect(ids(filterTreeRows(rows, { query: "assistant", mode: "all" }, pathIds))).toEqual(["a1"]);
    expect(ids(filterTreeRows(rows, { query: "第 100 条", mode: "all" }, pathIds))).toEqual(["u1"]);
  });
  test("三档：user 只看用户消息；path 只看当前路径；与查询叠加", () => {
    expect(ids(filterTreeRows(rows, { query: "", mode: "user" }, pathIds))).toEqual(["u1", "u2", "u2x"]);
    expect(ids(filterTreeRows(rows, { query: "", mode: "path" }, pathIds))).toEqual(["u1", "a1", "u2"]);
    expect(ids(filterTreeRows(rows, { query: "回复", mode: "user" }, pathIds))).toEqual([]);
  });
  test("叶被滤掉：返回空数组不报错（组件按 noMatch 文案渲染、不执行定位）", () => {
    expect(filterTreeRows(rows, { query: "不存在", mode: "all" }, pathIds)).toEqual([]);
  });
});

describe("SessionTreeList 三态冒烟", () => {
  test("loading 文案 / error 文案 / done 渲染扁平行（modal 与 panel 变体）", () => {
    const m1 = mount(SessionTreeList, { payload: null, state: "loading", onPick: () => {} });
    expect(document.body.textContent).toContain("加载分支树");
    const m2 = mount(SessionTreeList, { payload: null, state: "error", onPick: () => {} });
    expect(document.body.textContent).toContain("分支树加载失败");
    const m3 = mount(SessionTreeList, { payload: fixture(), state: "done", onPick: () => {}, variant: "panel" });
    const items = [...m3.host.ownerDocument.querySelectorAll("[data-testid=session-tree-node]")];
    // 三份挂载同在 body：按最后一个 body 容器取行数
    const body = m3.host.parentElement ? [...document.querySelectorAll("[data-testid=session-tree-body]")].at(-1) : null;
    expect(body.querySelectorAll("[data-testid=session-tree-node]").length).toBe(4);
    // 根行 8px；u2 在 a1 分叉下一级 = 8+16（panel 变体只在深度 >3 时封顶，此处未到）
    expect(body.querySelector('[data-node-id="u1"] button').style.paddingLeft).toBe("8px");
    expect(body.querySelector('[data-node-id="u2"] button').style.paddingLeft).toBe("24px");
    expect(items.length).toBeGreaterThan(0);
    // 不可达节点点击：出轻提示、不回调
    const picked = [];
    const payload = { ...fixture(), unreachableIds: ["u2x"] };
    const m4 = mount(SessionTreeList, { payload, state: "done", onPick: (id) => picked.push(id) });
    const lastBody = [...document.querySelectorAll("[data-testid=session-tree-body]")].at(-1);
    const before = useUiStore.getState().toasts.length;
    act(() => {
      lastBody.querySelector('[data-node-id="u2x"] button').dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(picked).toEqual([]);
    expect(useUiStore.getState().toasts.length).toBe(before + 1);
  });
  test("done + 查询无命中：noMatch 文案；有命中只渲染匹配行", () => {
    mount(SessionTreeList, { payload: fixture(), state: "done", onPick: () => {}, query: "branch" });
    const body = [...document.querySelectorAll("[data-testid=session-tree-body]")].at(-1);
    expect([...body.querySelectorAll("[data-testid=session-tree-node]")].map((e) => e.getAttribute("data-node-id"))).toEqual(["u2"]);
    mount(SessionTreeList, { payload: fixture(), state: "done", onPick: () => {}, query: "不存在" });
    const body2 = [...document.querySelectorAll("[data-testid=session-tree-body]")].at(-1);
    expect(body2.textContent).toContain("没有匹配的分支");
  });
});

describe("浮层搜索与过滤", () => {
  test("有搜索词时 Esc 只清空（浮层仍在），再按 Esc 才关；过滤按钮切档", async () => {
    let closed = 0;
    const { root } = mount(SessionTreeOverlay, {
      sessionId: SID,
      onClose: () => (closed += 1),
      fetchTree: async () => fixture(),
      onSwitchLeaf: () => {},
    });
    await act(async () => {});
    const search = document.querySelector("[data-testid=session-tree-search]");
    expect(search).not.toBeNull();
    setInput(search, "branch");
    const body = document.querySelector("[data-testid=session-tree-body]");
    expect([...body.querySelectorAll("[data-testid=session-tree-node]")].map((e) => e.getAttribute("data-node-id"))).toEqual(["u2"]);
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(closed).toBe(0);
    expect(document.querySelector("[data-testid=session-tree-overlay]")).not.toBeNull();
    expect(document.querySelector("[data-testid=session-tree-search]").value).toBe("");
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(closed).toBe(1);
    expect(root).toBeDefined();
  });
  test("过滤档：只看当前路径", async () => {
    mount(SessionTreeOverlay, { sessionId: SID, onClose: () => {}, fetchTree: async () => fixture(), onSwitchLeaf: () => {} });
    await act(async () => {});
    act(() => {
      document.querySelector("[data-testid=session-tree-filter-path]").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const body = document.querySelector("[data-testid=session-tree-body]");
    expect([...body.querySelectorAll("[data-testid=session-tree-node]")].map((e) => e.getAttribute("data-node-id"))).toEqual(["u1", "a1", "u2"]);
  });
});

// ── 分支视图（2026-12-18 第二轮 R2）：embedded 变体 + nodeIds 范围、V5 底部提示、浮层模式切换 ──
describe("分支视图接入", () => {
  test("embedded + nodeIds：只渲染段内节点、无滚动容器、查询/档位不生效、不出现 V5 提示", async () => {
    mount(SessionTreeList, {
      payload: fixture(),
      state: "done",
      variant: "embedded",
      nodeIds: ["u1", "a1"],
      query: "离径",
      mode: "user",
      onPick: () => {},
    });
    await act(async () => {});
    const body = document.querySelector("[data-testid=session-tree-body]");
    expect(body.className).not.toContain("overflow-y-auto");
    expect([...body.querySelectorAll("[data-testid=session-tree-node]")].map((e) => e.getAttribute("data-node-id"))).toEqual(["u1", "a1"]);
    expect(document.querySelector("[data-testid=session-tree-more-branches]")).toBeNull();
  });

  test("V5：当前位置之后仍有离径兄弟分支时底部固定提示（N=离径兄弟数），点击滚到第一条；无离径不出现", async () => {
    mount(SessionTreeList, { payload: fixture(), state: "done", onPick: () => {} });
    await act(async () => {});
    // fixture：u1 分出 a1（路径）与 u2x（离径，排在叶 u2 之后）；a1 的子节点只有 u2
    const hint = document.querySelector("[data-testid=session-tree-more-branches]");
    expect(hint).not.toBeNull();
    expect(hint.parentElement.textContent).toContain("下方还有 1 条其他分支");
    expect(hint.parentElement.className).toContain("sticky");
    expect(hint.parentElement.className).toContain("bottom-0");
    let scrolled = null;
    const target = document.querySelector('[data-node-id="u2x"]');
    target.scrollIntoView = (o) => {
      scrolled = o;
    };
    act(() => {
      hint.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(scrolled).toEqual({ block: "start" });
    // 无离径：线性树不出现提示
    const linear = { ...fixture(), nodes: [node("u1", null), node("a1", "u1", { role: "assistant" })], activeLeafId: "a1" };
    mount(SessionTreeList, { payload: linear, state: "done", onPick: () => {} });
    await act(async () => {});
    expect(document.querySelectorAll("[data-testid=session-tree-more-branches]")).toHaveLength(1);
  });

  test("分叉徽标显眼化：带图标与主色边框", async () => {
    mount(SessionTreeList, { payload: fixture(), state: "done", onPick: () => {} });
    await act(async () => {});
    const badge = document.querySelector("[data-testid=session-tree-branch-count]");
    expect(badge.className).toContain("border-primary/40");
    expect(badge.className).toContain("text-primary");
    expect(badge.querySelector("svg")).not.toBeNull();
  });

  test("浮层缺省模式：有分叉进分支视图（段行而非节点行）；切到全部节点后按会话记忆；无分叉直接全部节点", async () => {
    // 有分叉（fixture 里 u1/a1 childCount 2）→ 缺省 segments；mount 为既有用例钉了 nodes，
    // 这里挂载后清掉记忆让缺省生效
    mount(SessionTreeOverlay, { sessionId: SID, onClose: () => {}, fetchTree: async () => fixture(), onSwitchLeaf: () => {} });
    await act(async () => {});
    act(() => {
      useUiStore.setState({ treeViewBySession: {} });
    });
    expect(document.querySelectorAll("[data-testid=branch-segment]").length).toBeGreaterThan(0);
    expect(document.querySelector("[data-testid=session-tree-node]")).toBeNull();
    expect(document.querySelector("[data-testid=session-tree-view-segments]").getAttribute("aria-selected")).toBe("true");
    // 过滤档在分支视图下隐藏
    expect(document.querySelector("[data-testid=session-tree-filter-user]")).toBeNull();
    act(() => {
      document.querySelector("[data-testid=session-tree-view-nodes]").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(document.querySelectorAll("[data-testid=session-tree-node]").length).toBeGreaterThan(0);
    expect(document.querySelector("[data-testid=branch-segment]")).toBeNull();
    expect(document.querySelector("[data-testid=session-tree-filter-user]")).not.toBeNull();
    expect(useUiStore.getState().treeViewBySession[SID]).toBe("nodes");
    // 无分叉：记忆清空后缺省 nodes
    useUiStore.setState({ treeViewBySession: {} });
    const linear = { ...fixture(), nodes: [node("u1", null), node("a1", "u1", { role: "assistant" })], activeLeafId: "a1" };
    mount(SessionTreeOverlay, { sessionId: "s-linear", onClose: () => {}, fetchTree: async () => linear, onSwitchLeaf: () => {} });
    await act(async () => {});
    const toggles = document.querySelectorAll("[data-testid=session-tree-view-nodes]");
    expect(toggles[toggles.length - 1].getAttribute("aria-selected")).toBe("true");
  });

  test("浮层段行点击：onSwitchLeaf(段末 id, resume, raw=true)；展开后节点级点击不带 raw", async () => {
    const calls = [];
    mount(SessionTreeOverlay, {
      sessionId: SID,
      onClose: () => {},
      fetchTree: async () => fixture(),
      onSwitchLeaf: (id, intent, raw) => calls.push([id, intent, raw]),
    });
    await act(async () => {});
    act(() => {
      useUiStore.setState({ treeViewBySession: {} });
    });
    // fixture：u1→a1（分叉：u2 路径、u2x 离径），叶 u2；主干段 [u1,a1] 段末 a1（assistant → resume）
    const seg = document.querySelector('[data-segment-id="u1"]');
    act(() => {
      seg.querySelector("[data-testid=branch-segment-toggle]").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {});
    act(() => {
      seg.querySelector('[data-node-id="u1"] button').dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(calls).toEqual([["u1", "select", undefined]]);
    const seg2 = document.querySelector('[data-segment-id="u2"]');
    act(() => {
      seg2.querySelector("[data-testid=branch-segment-pick]").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    // 段末是 user 消息也走 resume（切视图语义，不进编辑位），raw=true
    expect(calls[1]).toEqual(["u2", "resume", true]);
  });
});
