// @ts-nocheck
// 段内逐轮列表与浮层（分支体验第三批 T1/T6，2026-12-18；第三轮模式合一后列表只剩 embedded 形态，
// 2026-12-19）：
// - filterTreeRows 纯函数：空查询原引用、大小写不敏感、四档过滤（含"不含工具"）
// - SessionTreeList：三态、nodeIds 范围、筛选档、不可达点击出轻提示、缩进封顶
// - 浮层：一棵可折叠的树——搜索过滤段行、Esc 先清空再关、筛选档切档、段行两个落点与展开后节点级
//   点击的调用形状、键盘（↓ 移焦点、Ctrl+O 循环筛选、[ ] 折叠/展开）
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
const { deriveTreeRows, filterTreeRows, TREE_FILTER_ORDER } = await import("@/components/chat/session-tree-rows");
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
  act(() => {
    useUiStore.setState({ treeExpandedBySession: {} });
  });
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
const bodies = () => [...document.querySelectorAll("[data-testid=session-tree-body]")];
const lastBody = () => bodies().at(-1);
const nodeIdsIn = (root) => [...root.querySelectorAll("[data-testid=session-tree-node]")].map((e) => e.getAttribute("data-node-id"));
const click = (el) =>
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
const key = (k, opts = {}) =>
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...opts }));
  });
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
  test("四档：noTools 隐藏工具结果；user 只看用户消息；path 只看当前路径；与查询叠加", () => {
    const withTool = deriveTreeRows({ ...fixture(), nodes: [...fixture().nodes, node("t1", "a1", { role: "toolResult", preview: "工具结果" })] });
    expect(ids(filterTreeRows(withTool.rows, { query: "", mode: "noTools" }, withTool.pathIds))).toEqual(["u1", "a1", "u2", "u2x"]);
    expect(ids(filterTreeRows(rows, { query: "", mode: "user" }, pathIds))).toEqual(["u1", "u2", "u2x"]);
    expect(ids(filterTreeRows(rows, { query: "", mode: "path" }, pathIds))).toEqual(["u1", "a1", "u2"]);
    expect(ids(filterTreeRows(rows, { query: "回复", mode: "user" }, pathIds))).toEqual([]);
  });
  test("叶被滤掉：返回空数组不报错（组件按 noMatch 文案渲染）", () => {
    expect(filterTreeRows(rows, { query: "不存在", mode: "all" }, pathIds)).toEqual([]);
  });
  test("筛选循环顺序：全部 → 不含工具 → 只看用户 → 只看路径（命令行版 Ctrl+O 同款）", () => {
    expect(TREE_FILTER_ORDER).toEqual(["all", "noTools", "user", "path"]);
  });
});

describe("SessionTreeList 段内逐轮列表", () => {
  test("loading 文案 / error 文案 / done 渲染行；缩进根行 8px、分叉下一级 24px", () => {
    mount(SessionTreeList, { payload: null, state: "loading", onPick: () => {} });
    expect(lastBody().textContent).toContain("加载分支树");
    mount(SessionTreeList, { payload: null, state: "error", onPick: () => {} });
    expect(lastBody().textContent).toContain("分支树加载失败");
    mount(SessionTreeList, { payload: fixture(), state: "done", onPick: () => {} });
    expect(nodeIdsIn(lastBody())).toEqual(["u1", "a1", "u2", "u2x"]);
    expect(lastBody().querySelector('[data-node-id="u1"] button').style.paddingLeft).toBe("8px");
    expect(lastBody().querySelector('[data-node-id="u2"] button').style.paddingLeft).toBe("24px");
    expect(lastBody().className).not.toContain("overflow-y-auto");
  });
  test("nodeIds 范围限定：只渲染段内节点；筛选档叠加", () => {
    mount(SessionTreeList, { payload: fixture(), state: "done", onPick: () => {}, nodeIds: ["u1", "a1"] });
    expect(nodeIdsIn(lastBody())).toEqual(["u1", "a1"]);
    mount(SessionTreeList, { payload: fixture(), state: "done", onPick: () => {}, nodeIds: ["u1", "a1"], mode: "user" });
    expect(nodeIdsIn(lastBody())).toEqual(["u1"]);
  });
  test("筛选档把行滤空：noMatch 文案", () => {
    mount(SessionTreeList, { payload: fixture(), state: "done", onPick: () => {}, nodeIds: ["a1"], mode: "user" });
    expect(lastBody().textContent).toContain("没有匹配的分支");
  });
  test("不可达节点点击：出轻提示、不回调；可达节点回调整节点", () => {
    const picked = [];
    const payload = { ...fixture(), unreachableIds: ["u2x"] };
    mount(SessionTreeList, { payload, state: "done", onPick: (n) => picked.push(n.id) });
    const before = useUiStore.getState().toasts.length;
    click(lastBody().querySelector('[data-node-id="u2x"] button'));
    expect(picked).toEqual([]);
    expect(useUiStore.getState().toasts.length).toBe(before + 1);
    click(lastBody().querySelector('[data-node-id="a1"] button'));
    expect(picked).toEqual(["a1"]);
  });
});

describe("浮层：一棵可折叠的树", () => {
  test("默认折叠成段行；搜索按首轮/末轮预览过滤段行（命中展开、其余淡出）；Esc 先清空再关", async () => {
    let closed = 0;
    mount(SessionTreeOverlay, { sessionId: SID, onClose: () => (closed += 1), fetchTree: async () => fixture(), onSwitchLeaf: () => {} });
    await act(async () => {});
    const segs = () => [...document.querySelectorAll("[data-testid=branch-segment]")];
    expect(segs().map((e) => e.getAttribute("data-segment-id"))).toEqual(["u1", "u2", "u2x"]);
    expect(document.querySelector("[data-testid=session-tree-search]")).not.toBeNull();
    expect(document.querySelector("[data-testid=session-tree-view-nodes]")).toBeNull();
    setInput(document.querySelector("[data-testid=session-tree-search]"), "branch");
    expect(segs().find((e) => e.getAttribute("data-segment-id") === "u2").firstElementChild.className).not.toContain("opacity-40");
    expect(segs().find((e) => e.getAttribute("data-segment-id") === "u2x").firstElementChild.className).toContain("opacity-40");
    expect(nodeIdsIn(document.querySelector("[data-segment-id=u2]"))).toEqual(["u2"]);
    key("Escape");
    expect(closed).toBe(0);
    expect(document.querySelector("[data-testid=session-tree-search]").value).toBe("");
    key("Escape");
    expect(closed).toBe(1);
  });

  test("筛选档四钮；只看当前路径作用于展开后的逐轮行", async () => {
    mount(SessionTreeOverlay, { sessionId: SID, onClose: () => {}, fetchTree: async () => fixture(), onSwitchLeaf: () => {} });
    await act(async () => {});
    for (const m of ["all", "noTools", "user", "path"]) expect(document.querySelector(`[data-testid=session-tree-filter-${m}]`)).not.toBeNull();
    click(document.querySelector('[data-segment-id="u1"] [data-testid="branch-segment-toggle"]'));
    expect(nodeIdsIn(document.querySelector("[data-segment-id=u1]"))).toEqual(["u1", "a1"]);
    click(document.querySelector("[data-testid=session-tree-filter-user]"));
    expect(nodeIdsIn(document.querySelector("[data-segment-id=u1]"))).toEqual(["u1"]);
  });

  test("段行两个落点与节点级点击的调用形状：主体 = 段末 resume+raw；分叉点小钮 = 首轮父节点 resume+raw；节点 user → select，助手 → resume+raw", async () => {
    const calls = [];
    mount(SessionTreeOverlay, { sessionId: SID, onClose: () => {}, fetchTree: async () => fixture(), onSwitchLeaf: (id, intent, raw) => calls.push([id, intent, raw]) });
    await act(async () => {});
    click(document.querySelector('[data-segment-id="u2x"] [data-testid="branch-segment-end"]'));
    expect(calls[0]).toEqual(["u2x", "resume", true]);
    click(document.querySelector('[data-segment-id="u2x"] [data-testid="branch-segment-start"]'));
    expect(calls[1]).toEqual(["a1", "resume", true]);
    expect(document.querySelector('[data-segment-id="u1"] [data-testid="branch-segment-start"]')).toBeNull(); // 根段没有分叉点小钮
    click(document.querySelector('[data-segment-id="u1"] [data-testid="branch-segment-toggle"]'));
    click(document.querySelector('[data-segment-id="u1"] [data-node-id="u1"] button'));
    expect(calls[2]).toEqual(["u1", "select", undefined]);
    click(document.querySelector('[data-segment-id="u1"] [data-node-id="a1"] button'));
    expect(calls[3]).toEqual(["a1", "resume", true]);
  });

  test("键盘：↓ 把焦点移到第一行；Ctrl+O 循环筛选档；] 展开所在段、[ 收起", async () => {
    mount(SessionTreeOverlay, { sessionId: SID, onClose: () => {}, fetchTree: async () => fixture(), onSwitchLeaf: () => {} });
    await act(async () => {});
    expect(document.activeElement).toBe(document.querySelector("[data-testid=session-tree-search]"));
    key("ArrowDown");
    expect(document.activeElement).toBe(document.querySelector('[data-segment-id="u1"] [data-testid="branch-segment-end"]'));
    key("ArrowDown");
    expect(document.activeElement).toBe(document.querySelector('[data-segment-id="u2"] [data-testid="branch-segment-end"]'));
    key("o", { ctrlKey: true });
    expect(document.querySelector("[data-testid=session-tree-filter-noTools]").getAttribute("aria-selected")).toBe("true");
    key("o", { ctrlKey: true });
    expect(document.querySelector("[data-testid=session-tree-filter-user]").getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector('[data-segment-id="u2"] [data-testid="branch-segment-toggle"]').getAttribute("aria-expanded")).toBe("false");
    key("]");
    expect(document.querySelector('[data-segment-id="u2"] [data-testid="branch-segment-toggle"]').getAttribute("aria-expanded")).toBe("true");
    expect(useUiStore.getState().treeExpandedBySession[SID]).toEqual(["u2"]);
    key("[");
    expect(useUiStore.getState().treeExpandedBySession[SID]).toEqual([]);
  });
});
