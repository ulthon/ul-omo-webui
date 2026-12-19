// @ts-nocheck
// 分支段列表（分支体验第二轮 R2 / V2–V4，2026-12-18）：段行字段（首轮/末轮预览、轮数、时间
// 范围、分叉徽标）、当前路径/当前位置标记、离径半透明、已压缩段不可点、段行点击给段末节点、
// 展开内嵌逐轮列表且限定段内节点、节点级点击回调、搜索命中自动展开/未命中淡出/无命中空态、
// 单节点段无展开钮、预览并排容器（flex-wrap，窄屏自然纵排）。
// 环境说明同 session-tree-overlay.test.tsx：@ts-nocheck + 动态 import + @happy-dom 全局注册
// + createRoot + dispatchEvent。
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
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT = true;
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { BranchSegmentsList } = await import("@/components/chat/branch-segments-list");
const { useUiStore } = await import("@/stores/ui");
const { t: tFn } = await import("@/i18n/i18n");

const SID = "s-segments";
function node(id, parentId, overrides = {}) {
  return {
    id,
    parentId,
    role: "user",
    preview: `preview-${id}`,
    timestamp: "2026-11-14T10:00:00.000Z",
    childCount: 0,
    ...overrides,
  };
}
/** 主干 u1→a1→u2→a2（a1 分叉）；旁支 u2b→a2b；叶在 a2 */
function forked() {
  return {
    sessionId: SID,
    source: "disk",
    nodes: [
      node("u1", null, { preview: "开发那一路", childCount: 1 }),
      node("a1", "u1", { role: "assistant", preview: "第一轮回复", childCount: 2 }),
      node("u2", "a1", { preview: "第二轮提问", timestamp: "2026-11-14T11:30:00.000Z" }),
      node("a2", "u2", { role: "assistant", preview: "第二轮回复", timestamp: "2026-11-14T11:31:00.000Z" }),
      node("u2b", "a1", { preview: "派子代理去查", timestamp: "2026-11-14T11:20:00.000Z" }),
      node("a2b", "u2b", { role: "assistant", preview: "子代理的结论", timestamp: "2026-11-14T11:25:00.000Z" }),
    ],
    activeLeafId: "a2",
  };
}
const mounted = [];
function mount(props) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(createElement(BranchSegmentsList, { sessionId: SID, onPickEnd: () => {}, onPickStart: () => {}, onPickNode: () => {}, ...props }));
  });
  mounted.push({ host, root });
  return { host, root };
}
function rerender(root, props) {
  act(() => {
    root.render(createElement(BranchSegmentsList, { sessionId: SID, onPickEnd: () => {}, onPickStart: () => {}, onPickNode: () => {}, ...props }));
  });
}
async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}
function click(el) {
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}
afterEach(() => {
  useUiStore.setState({ toasts: [], treeExpandedBySession: {} });
  while (mounted.length) {
    const { host, root } = mounted.pop();
    act(() => root.unmount());
    host.remove();
  }
});

const rows = (host) => [...host.querySelectorAll('[data-testid="branch-segment"]')];

describe("BranchSegmentsList", () => {
  test("一处分叉两行：主干段标当前分支、叶段标当前位置、离径段半透明；分叉徽标与轮数/时间范围", () => {
    const { host } = mount({ payload: forked(), state: "done" });
    const rs = rows(host);
    expect(rs.map((r) => r.getAttribute("data-segment-id"))).toEqual(["u1", "u2", "u2b"]);
    // 主干段 [u1,a1]：分出 2 支、1 轮、当前分支（叶不在段内）；预览首轮 → 末轮
    const main = rs[0];
    expect(main.querySelector('[data-testid="branch-segment-forks"]').textContent).toBe(tFn("chat.tree.segForks", { n: 2 }));
    expect(main.textContent).toContain(tFn("chat.tree.segTurns", { n: 1 }));
    expect(main.textContent).toContain(tFn("chat.tree.currentLeaf"));
    expect(main.querySelector('[data-testid="branch-segment-leaf"]')).toBeNull();
    expect(main.querySelector('[data-testid="branch-segment-end"]').textContent).toContain("开发那一路");
    expect(main.querySelector('[data-testid="branch-segment-end"]').textContent).toContain("第一轮回复");
    // 叶段 [u2,a2]：当前位置、1 轮、时间范围两段
    const leafSeg = rs[1];
    expect(leafSeg.querySelector('[data-testid="branch-segment-leaf"]').textContent).toBe(tFn("chat.tree.leafHere"));
    expect(leafSeg.querySelector('[data-testid="branch-segment-end"]').className).not.toContain("opacity-50");
    expect(leafSeg.textContent).toMatch(/11:30:00.*11:31/);
    // 离径段 [u2b,a2b]：半透明、无高亮、无当前位置
    const off = rs[2];
    expect(off.firstElementChild.className).toContain("opacity-50");
    expect(off.querySelector('[data-testid="branch-segment-leaf"]')).toBeNull();
    expect(off.textContent).not.toContain(tFn("chat.tree.currentLeaf"));
  });

  test("缩进封顶 3 级：depth 以 data-depth 暴露，marginLeft 最多 48px", () => {
    // 链 a0→a1→a2→a3 每级都分叉（u0 分出 u1；u1 分出 u2；u2 分出 u3；u3 分出 u4 与旁支），构造深度 4 的段
    const nodes = [
      node("r0", null, { childCount: 2 }),
      node("r1", "r0", { childCount: 2 }),
      node("r2", "r1", { childCount: 2 }),
      node("r3", "r2", { childCount: 2 }),
      node("r4", "r3", { role: "assistant" }),
      node("s4", "r3", { role: "assistant" }),
      node("s3", "r2", { role: "assistant" }),
      node("s2", "r1", { role: "assistant" }),
      node("s1", "r0", { role: "assistant" }),
    ];
    const { host } = mount({ payload: { sessionId: SID, source: "disk", nodes, activeLeafId: "r4" }, state: "done" });
    const deep = rows(host).find((r) => r.getAttribute("data-segment-id") === "s1");
    expect(deep.getAttribute("data-depth")).toBe("1");
    const deepest = rows(host).find((r) => r.getAttribute("data-segment-id") === "s4");
    expect(deepest.getAttribute("data-depth")).toBe("4");
    expect(deepest.style.marginLeft).toBe("48px");
  });

  test("段行点击给段末节点；已压缩段 aria-disabled、点击只出轻提示不回调", () => {
    const picked = [];
    const payload = forked();
    payload.unreachableIds = ["a2b"];
    const { host } = mount({ payload, state: "done", onPickEnd: (n) => picked.push(n.id), onPickStart: (n) => picked.push("fork:" + n.id) });
    const rs = rows(host);
    click(rs[0].querySelector('[data-testid="branch-segment-end"]'));
    click(rs[1].querySelector('[data-testid="branch-segment-end"]'));
    expect(picked).toEqual(["a1", "a2"]);
    // P2：「分叉点」小钮——根段没有；子段点了给首轮的父节点
    expect(rs[0].querySelector('[data-testid="branch-segment-start"]')).toBeNull();
    const start = rs[1].querySelector('[data-testid="branch-segment-start"]');
    expect(start.getAttribute("data-fork-id")).toBe("a1");
    expect(start.title).toContain("第一轮回复");
    click(start);
    expect(picked).toEqual(["a1", "a2", "fork:a1"]);
    const compacted = rs[2].querySelector('[data-testid="branch-segment-end"]');
    expect(compacted.getAttribute("aria-disabled")).toBe("true");
    expect(rs[2].textContent).toContain(tFn("chat.tree.compacted"));
    click(compacted);
    expect(picked).toEqual(["a1", "a2", "fork:a1"]);
    expect(useUiStore.getState().toasts.some((x) => x.text === tFn("chat.tree.compactedBlocked"))).toBe(true);
  });

  test("展开：内嵌逐轮列表只含段内节点，节点级点击走 onPickNode；再点收起；单节点段无展开钮", async () => {
    const picked = [];
    const { host } = mount({ payload: forked(), state: "done", onPickNode: (n) => picked.push(n.id) });
    const main = rows(host)[0];
    expect(main.querySelector('[data-testid="branch-segment-toggle"]').getAttribute("aria-expanded")).toBe("false");
    click(main.querySelector('[data-testid="branch-segment-toggle"]'));
    await flush();
    expect(main.querySelector('[data-testid="branch-segment-toggle"]').getAttribute("aria-expanded")).toBe("true");
    const embedded = main.querySelector('[data-testid="branch-segment-nodes"]');
    expect(embedded).not.toBeNull();
    expect(embedded.querySelector('[data-testid="session-tree-body"]').className).not.toContain("overflow-y-auto");
    expect([...embedded.querySelectorAll('[data-testid="session-tree-node"]')].map((li) => li.getAttribute("data-node-id"))).toEqual(["u1", "a1"]);
    click(embedded.querySelector('[data-node-id="u1"] button'));
    expect(picked).toEqual(["u1"]);
    click(main.querySelector('[data-testid="branch-segment-toggle"]'));
    expect(main.querySelector('[data-testid="branch-segment-nodes"]')).toBeNull();
    // 把旁支改成单节点（去掉 a2b）→ 该段无展开钮
    const single = forked();
    single.nodes = single.nodes.filter((n) => n.id !== "a2b");
    single.unreachableIds = [];
    const { host: host2 } = mount({ payload: single, state: "done" });
    const off = rows(host2).find((r) => r.getAttribute("data-segment-id") === "u2b");
    expect(off.textContent).toContain(tFn("chat.tree.segPending"));
    // 第三轮模式合一：单节点段也能展开成一行（逐轮行才是点自己消息撤回回填的落点）
    click(off.querySelector('[data-testid="branch-segment-toggle"]'));
    expect([...off.querySelectorAll('[data-testid="session-tree-node"]')].map((li) => li.getAttribute("data-node-id"))).toEqual(["u2b"]);
  });

  test("搜索：命中的段自动展开、其余淡出仍可见；无命中出空态；清空恢复", async () => {
    const { host, root } = mount({ payload: forked(), state: "done", query: "" });
    rerender(root, { payload: forked(), state: "done", query: "派子代理" });
    await flush();
    const rs = rows(host);
    expect(rs).toHaveLength(3);
    const hit = rs.find((r) => r.getAttribute("data-segment-id") === "u2b");
    expect(hit.querySelector('[data-testid="branch-segment-nodes"]')).not.toBeNull();
    for (const r of rs.filter((x) => x !== hit)) {
      expect(r.firstElementChild.className).toContain("opacity-40");
    }
    expect(hit.firstElementChild.className).not.toContain("opacity-40");
    rerender(root, { payload: forked(), state: "done", query: "不存在的词" });
    await flush();
    expect(host.querySelector('[data-testid="branch-segments-no-match"]').textContent).toBe(tFn("chat.tree.segNoMatch"));
    expect(rows(host)).toHaveLength(0);
    rerender(root, { payload: forked(), state: "done", query: "" });
    await flush();
    expect(rows(host)).toHaveLength(3);
    expect(rows(host).find((r) => r.getAttribute("data-segment-id") === "u2b").querySelector('[data-testid="branch-segment-nodes"]')).toBeNull();
  });

  test("三态：loading / error / 空树", () => {
    const a = mount({ payload: null, state: "loading" });
    expect(a.host.textContent).toContain(tFn("chat.tree.loading"));
    const b = mount({ payload: null, state: "error" });
    expect(b.host.textContent).toContain(tFn("chat.tree.loadFailed"));
    const c = mount({ payload: { sessionId: SID, source: "disk", nodes: [], activeLeafId: null }, state: "done" });
    expect(c.host.textContent).toContain(tFn("chat.tree.empty"));
  });

  test("无分叉会话：首次加载默认展开唯一那段；展开记忆在 ui store（按会话）", () => {
    const linear = {
      sessionId: SID,
      source: "disk",
      nodes: [node("u1", null, { childCount: 1 }), node("a1", "u1", { role: "assistant" }), node("u2", "a1"), node("a2", "u2", { role: "assistant" })],
      activeLeafId: "a2",
    };
    const { host } = mount({ payload: linear, state: "done" });
    expect(useUiStore.getState().treeExpandedBySession[SID]).toEqual(["u1"]);
    expect([...host.querySelectorAll('[data-testid="session-tree-node"]')].map((li) => li.getAttribute("data-node-id"))).toEqual(["u1", "a1", "u2", "a2"]);
    // 收起后记忆更新
    click(host.querySelector('[data-testid="branch-segment-toggle"]'));
    expect(useUiStore.getState().treeExpandedBySession[SID]).toEqual([]);
    expect(host.querySelector('[data-testid="session-tree-node"]')).toBeNull();
  });

  test("长段分段展开：先摊最近 40 条并给「展开更早的 N 条」，点开后全摊", () => {
    const nodes = [];
    for (let i = 1; i <= 46; i++) nodes.push(node("n" + i, i === 1 ? null : "n" + (i - 1), { role: i % 2 ? "user" : "assistant" }));
    const { host } = mount({ payload: { sessionId: SID, source: "disk", nodes, activeLeafId: "n46" }, state: "done" });
    expect(host.querySelectorAll('[data-testid="session-tree-node"]').length).toBe(40);
    expect([...host.querySelectorAll('[data-testid="session-tree-node"]')][0].getAttribute("data-node-id")).toBe("n7");
    const earlier = host.querySelector('[data-testid="branch-segment-show-earlier"]');
    expect(earlier.textContent).toContain("6");
    click(earlier);
    expect(host.querySelectorAll('[data-testid="session-tree-node"]').length).toBe(46);
    expect(host.querySelector('[data-testid="branch-segment-show-earlier"]')).toBeNull();
  });

  test("筛选档只作用于展开后的逐轮行：不含工具隐藏工具结果节点，段行不受影响", () => {
    const payload = forked();
    payload.nodes.push(node("t1", "a2", { role: "toolResult", preview: "工具结果" }));
    const { host } = mount({ payload, state: "done", mode: "noTools" });
    click(rows(host)[1].querySelector('[data-testid="branch-segment-toggle"]'));
    const ids = [...rows(host)[1].querySelectorAll('[data-testid="session-tree-node"]')].map((li) => li.getAttribute("data-node-id"));
    expect(ids).toEqual(["u2", "a2"]);
    expect(rows(host)).toHaveLength(3);
  });

  test("预览并排结构：首轮/末轮各占一份 min-w 14rem 的 flex 项，外层 flex-wrap（390px 自然纵排）", () => {
    const { host } = mount({ payload: forked(), state: "done" });
    const pick = rows(host)[0].querySelector('[data-testid="branch-segment-end"]');
    const wrap = pick.firstElementChild;
    expect(wrap.className).toContain("flex-wrap");
    const items = [...wrap.children];
    expect(items).toHaveLength(2);
    for (const it of items) {
      expect(it.className).toContain("min-w-[14rem]");
      expect(it.className).toContain("flex-1");
    }
  });
});
