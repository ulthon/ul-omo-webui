// @ts-nocheck
// 右栏页签（分支体验第三批 T2，2026-12-18）：页签数 9（branches 插在 stats 后）、
// RAIL_TAB_KEY 记忆接受 branches、非法值回退 overview、手机抽屉页签条含 branches；
// 分支页签面板：经 store 树缓存取数渲染、点行走共享入口；取数失败出重试钮、重试重拉。
// 环境说明同 session-tree-overlay.test.tsx：@ts-nocheck + 动态 import + @happy-dom 全局注册
// + createRoot + dispatchEvent；网络经 fetch 桩拦截。
import { describe, expect, test, afterEach, vi } from "vitest";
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
const { RightRail } = await import("@/components/layout/right-rail");
const { useMessagesStore } = await import("@/stores/messages");
const { useUiStore } = await import("@/stores/ui");

const SID = "s-rail-branches";
const RAIL_TAB_KEY = "ul-omo-webui:right-rail-tab";
function node(id, parentId, overrides = {}) {
  return { id, parentId, role: "user", preview: `preview-${id}`, timestamp: "2026-11-14T10:00:00.000Z", childCount: 0, ...overrides };
}
function fixture() {
  return {
    sessionId: SID,
    source: "disk",
    nodes: [node("u1", null), node("a1", "u1", { role: "assistant" }), node("u2", "a1")],
    activeLeafId: "a1",
  };
}
const realFetch = globalThis.fetch;
const mounted = [];
function mount(props) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(createElement(RightRail, props));
  });
  mounted.push({ host, root });
  return { host, root };
}
afterEach(() => {
  for (const m of mounted.splice(0)) {
    act(() => m.root.unmount());
    m.host.remove();
  }
  globalThis.fetch = realFetch;
  window.localStorage.clear();
  useMessagesStore.setState({ bySession: {}, treeBySession: {} });
  useUiStore.setState({ branchReveal: null, treeExpandedBySession: {} });
});

describe("右栏页签", () => {
  test("页签数 9 且顺序含 branches（stats 后）；默认 overview", () => {
    const { host } = mount({ open: true, onToggle: () => {}, sessionId: SID });
    // 桌面栏与手机抽屉（lg:hidden 但仍在 DOM）各渲染一份页签条：取桌面栏那份
    const tabs = [...host.querySelector('[data-testid="right-rail"]').querySelectorAll('[role="tab"]')].map((e) => e.getAttribute("data-testid"));
    expect(tabs).toEqual([
      "right-rail-tab-overview",
      "right-rail-tab-todo",
      "right-rail-tab-changes",
      "right-rail-tab-notes",
      "right-rail-tab-files",
      "right-rail-tab-stats",
      "right-rail-tab-branches",
      "right-rail-tab-memory",
      "right-rail-tab-agents",
    ]);
    expect(host.querySelector('[data-testid="right-rail-tab-overview"]').getAttribute("aria-selected")).toBe("true");
  });

  test("RAIL_TAB_KEY 记忆：branches 被接受为初始页签；非法值回退 overview；抽屉页签条同样含 branches", () => {
    window.localStorage.setItem(RAIL_TAB_KEY, "branches");
    const { host } = mount({ open: true, onToggle: () => {}, sessionId: null });
    expect(host.querySelector('[data-testid="right-rail-tab-branches"]').getAttribute("aria-selected")).toBe("true");
    const drawer = host.ownerDocument.querySelector('[data-testid="right-rail-drawer"]');
    expect(drawer.querySelector('[data-testid="right-rail-tab-branches"]')).not.toBeNull();
    act(() => mounted[0].root.unmount());
    mounted.splice(0);
    window.localStorage.setItem(RAIL_TAB_KEY, "nope");
    const second = mount({ open: true, onToggle: () => {}, sessionId: null });
    expect(second.host.querySelector('[data-testid="right-rail-tab-overview"]').getAttribute("aria-selected")).toBe("true");
  });

  test("分支页签面板：经 store 树缓存取数（并发只出网一次）、点行走共享入口；切页签记忆写回", async () => {
    let net = 0;
    globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith(`/sessions/${SID}/tree`)) {
        net += 1;
        return new Response(JSON.stringify(fixture()), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/navigate")) {
        return new Response(JSON.stringify({ sessionId: SID, leafId: "a1" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/messages?")) {
        return new Response(
          JSON.stringify({ sessionId: SID, entries: [], leafId: "a1", cursor: "a1", hasMore: false, oldestId: null }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    };
    useMessagesStore.getState().setEntries(SID, [], "a1", "a1");
    const { host } = mount({ open: true, onToggle: () => {}, sessionId: SID });
    act(() => {
      host.querySelector('[data-testid="right-rail-tab-branches"]').dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {});
    expect(net).toBe(1);
    const body = host.querySelector('[data-testid="session-tree-body"]');
    expect([...body.querySelectorAll("[data-testid=session-tree-node]")].map((e) => e.getAttribute("data-node-id"))).toEqual(["u1", "a1", "u2"]);
    expect(window.localStorage.getItem(RAIL_TAB_KEY)).toBe("branches");
    // 缓存命中：再进页签不出网
    act(() => {
      host.querySelector('[data-testid="right-rail-tab-overview"]').dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    act(() => {
      host.querySelector('[data-testid="right-rail-tab-branches"]').dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {});
    expect(net).toBe(1);
  });

  test("branchReveal seq：右栏切到 branches 页签（记忆写回）；已处理 seq 不重复切回", async () => {
    const { host } = mount({ open: true, onToggle: () => {}, sessionId: null });
    act(() => {
      useUiStore.getState().requestBranchReveal();
    });
    expect(host.querySelector('[data-testid="right-rail-tab-branches"]').getAttribute("aria-selected")).toBe("true");
    expect(window.localStorage.getItem(RAIL_TAB_KEY)).toBe("branches");
    act(() => {
      host.querySelector('[data-testid="right-rail-tab-overview"]').dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    // 无新 seq：重渲染不把用户主动切走的页签切回
    expect(host.querySelector('[data-testid="right-rail-tab-overview"]').getAttribute("aria-selected")).toBe("true");
  });

  test("取数失败出重试钮；重试重拉成功", async () => {
    let net = 0;
    globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith(`/sessions/${SID}/tree`)) {
        net += 1;
        if (net === 1) return new Response("{}", { status: 500 });
        return new Response(JSON.stringify(fixture()), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    };
    window.localStorage.setItem(RAIL_TAB_KEY, "branches");
    const { host } = mount({ open: true, onToggle: () => {}, sessionId: SID });
    await act(async () => {});
    expect(host.textContent).toContain("分支树加载失败");
    act(() => {
      host.querySelector('[data-testid="rail-branches-retry"]').dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {});
    expect(net).toBe(2);
    expect(host.querySelector('[data-testid="session-tree-body"]').querySelectorAll("[data-testid=session-tree-node]").length).toBe(3);
  });
});

// 分支视图接入右栏页签（2026-12-18 第二轮 R2）：标题栏（模式切换 + 搜索）；有分叉缺省分支视图；
// 段行点击 = 段末原始 id 直达 resume（raw 旁路解析）；切到全部节点按会话记忆
describe("右栏分支页签的分支视图", () => {
  function forked() {
    return {
      sessionId: SID,
      source: "disk",
      nodes: [
        node("u1", null, { childCount: 1, preview: "开发那一路" }),
        node("a1", "u1", { role: "assistant", childCount: 2 }),
        node("u2", "a1"),
        node("a2", "u2", { role: "assistant" }),
        node("u2b", "a1", { preview: "派子代理去查" }),
        node("a2b", "u2b", { role: "assistant" }),
      ],
      activeLeafId: "a2",
    };
  }

  test("有分叉缺省分支视图：标题栏有模式切换与搜索；段行点击 navigate 直达段末 id（resume）；切全部节点后记忆", async () => {
    const nav = [];
    globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      if (url.endsWith(`/sessions/${SID}/tree`)) {
        return new Response(JSON.stringify(forked()), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/navigate")) {
        nav.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ sessionId: SID, leafId: nav.at(-1).entryId }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/messages?")) {
        return new Response(JSON.stringify({ sessionId: SID, entries: [], leafId: "a1", cursor: "a1", hasMore: false, oldestId: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    };
    useMessagesStore.getState().setEntries(SID, [], "a1", "a1");
    window.localStorage.setItem(RAIL_TAB_KEY, "branches");
    const { host } = mount({ open: true, onToggle: () => {}, sessionId: SID });
    await act(async () => {});
    expect(host.querySelector('[data-testid="rail-branches-search"]')).not.toBeNull();
    // 右栏在桌面栏与手机抽屉各渲染一份面板：断言只看第一份
    const panel = host.querySelector('[data-testid="rail-branches-panel"]');
    // 第三轮模式合一（2026-12-19）：没有模式切换，标题栏 = 搜索 + 四档筛选；内容 = 折叠树
    expect(panel.querySelector('[data-testid="session-tree-view-segments"]')).toBeNull();
    expect(panel.querySelector('[data-testid="rail-branches-filter-noTools"]').textContent).toBe("不含工具");
    expect([...panel.querySelectorAll("[data-testid=branch-segment]")].map((e) => e.getAttribute("data-segment-id"))).toEqual(["u1", "u2", "u2b"]);
    // 点旁支段 [u2b,a2b] 主体：目标 = 段末 a2b（resume + raw，未经 resolveBranchLeaf 也未经角色分流）
    act(() => {
      panel.querySelector('[data-segment-id="u2b"] [data-testid="branch-segment-end"]').dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {});
    expect(nav).toEqual([{ entryId: "a2b", intent: "resume", expectedLeafId: "a1" }]);
    // P2：「分叉点」小钮 → 切到这段首轮之前那条（a1），同样 raw 直达 resume（本桩的窗口回包叶恒为 a1，
    // 所以第二次的 CAS 仍是 a1）
    act(() => {
      panel.querySelector('[data-segment-id="u2b"] [data-testid="branch-segment-start"]').dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {});
    expect(nav[1]).toEqual({ entryId: "a1", intent: "resume", expectedLeafId: "a1" });
    // 展开段 → 逐轮行；点助手行 = CLI Enter：resume + raw 停在该条（不解析到分支终点）；点自己消息 = select
    act(() => {
      panel.querySelector('[data-segment-id="u2"] [data-testid="branch-segment-toggle"]').dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(useUiStore.getState().treeExpandedBySession[SID]).toEqual(["u2"]);
    const nodes = [...panel.querySelectorAll('[data-segment-id="u2"] [data-testid="session-tree-node"]')].map((e) => e.getAttribute("data-node-id"));
    expect(nodes).toEqual(["u2", "a2"]);
    act(() => {
      panel.querySelector('[data-segment-id="u2"] [data-node-id="a2"] button').dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {});
    expect(nav[2]).toEqual({ entryId: "a2", intent: "resume", expectedLeafId: "a1" });
    act(() => {
      panel.querySelector('[data-segment-id="u2"] [data-node-id="u2"] button').dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {});
    expect(nav[3]).toEqual({ entryId: "u2", intent: "select", expectedLeafId: "a1" });
  });
});
