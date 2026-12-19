// @ts-nocheck
// 会话分支树全屏层单测（session-branching todo 7）：fixture 树渲染/当前路径高亮/
// 离径半透明/不可达不导航且点击出轻提示（task-10 缺陷 E-2）/点击可达叶调
// switchLeaf（resume 意图，缺陷 E-1）并关闭/Esc 关闭/压缩事件失效
// 重拉/空树与缺 activeLeafId malformed 防护/i18n 键存在。
// task-10 缺陷 G 补充：缩进改 paddingLeft（扁平行，按钮撑满 li 命中盒）+
// 卡内非按钮点击不关浮层（卡片层 stopPropagation）回归。
// 环境说明同 branch-pager.test.tsx：@ts-nocheck + 动态 import + @happy-dom 全局注册
// + createRoot + dispatchEvent；portal 渲染进 document.body，断言查全文档。
// fetchTree/onSwitchLeaf 注入（switchLeaf deps 同款先例），免 mock api 模块；
// 压缩失效经 store compacting 位真实订阅驱动，零定时器（flaky_tests 防护），
// 异步拉取以 act(async) 微任务冲刷收口（无真实等待）。
import { describe, expect, test, vi, afterEach } from "vitest";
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
const { SessionTreeOverlay } = await import("@/components/chat/session-tree-overlay");
const { useMessagesStore } = await import("@/stores/messages");
const { useUiStore } = await import("@/stores/ui");
const { t: tSnap } = await import("@/i18n/i18n");

const SID = "s-tree-1";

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

/** 分支 fixture：u1 → a1 → {u2, u2x}；u2 为当前叶路径（u1←a1←u2），u2x 离径；
 *  u1 有 2 子（分支点徽标）；u9 被压缩（parentId=a1，unreachable） */
function fixture() {
  return {
    sessionId: SID,
    source: "disk",
    nodes: [
      node("u1", null, { childCount: 2 }),
      node("a1", "u1", { role: "assistant", childCount: 2 }),
      node("u2", "a1"),
      node("u2x", "a1"),
      node("u9", "a1"),
    ],
    activeLeafId: "u2",
    unreachableIds: ["u9"],
  };
}

const mounted = [];

function mount(props) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  // 第三轮模式合一（2026-12-19）：浮层 = 一棵可折叠的树；本文件多数用例断言展开后的逐轮行，
  // 挂载前清掉展开记忆，flush 里自动把全部段展开
  act(() => {
    useUiStore.setState({ treeExpandedBySession: {} });
  });
  act(() => {
    root.render(createElement(SessionTreeOverlay, props));
  });
  mounted.push({ host, root });
  return { host, root };
}

afterEach(() => {
  // 全文档查询隔离：逐测试卸载 portal 浮层，防先前用例残留在 body 中被 querySelector 误命中
  for (const { host, root } of mounted.splice(0)) {
    act(() => root.unmount());
    host.remove();
  }
});

/** 微任务冲刷：挂载/置位后的异步 fetch 落定进 act（无真实定时器）；随后把全部折叠段展开
 *  （循环到没有折叠的段行为止，段行展开是 store 状态更新，再冲刷一次） */
async function flush() {
  await act(async () => {});
  for (let i = 0; i < 10; i++) {
    const toggles = [...document.querySelectorAll('[data-testid="branch-segment-toggle"][aria-expanded="false"]')];
    if (toggles.length === 0) break;
    act(() => {
      for (const b of toggles) b.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await act(async () => {});
  }
}

function clickNode(id) {
  act(() => {
    document
      .querySelector(`[data-testid="session-tree-node"][data-node-id="${id}"] button`)
      .dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function q(selector) {
  return document.querySelector(selector);
}

function setCompacting(value) {
  act(() => {
    useMessagesStore.setState((s) => ({
      bySession: {
        ...s.bySession,
        [SID]: { ...(s.bySession[SID] ?? {}), compacting: value },
      },
    }));
  });
}

describe("SessionTreeOverlay（todo 7）", () => {
  test("(1) fixture 树渲染：缩进（paddingLeft，缺陷 G 扁平行；分叉处才降级）/role 徽标/预览/时间戳/分支点子数徽标", async () => {
    const fetchTree = vi.fn(async () => fixture());
    mount({ sessionId: SID, fetchTree, onClose: () => {} });
    await flush();
    expect(q('[data-testid="session-tree-overlay"]')).not.toBeNull();
    expect(document.querySelectorAll('[data-testid="session-tree-node"]').length).toBe(5);
    const u1 = q('[data-node-id="u1"] button');
    // 分支点徽标（childCount>1）
    const badge = u1.querySelector('[data-testid="session-tree-branch-count"]');
    expect(badge.textContent).toBe(tSnap("chat.tree.branchCount", { n: 2 }).replace("{n}", "2"));
    // 缩进（缺陷 G：marginLeft→paddingLeft；2026-11-18 单链不缩进）：u1→a1 单子链
    // 同级，a1 下三分叉子代降一级——缩进只承载真分叉信息
    const a1 = q('[data-node-id="a1"] button');
    expect(parseInt(u1.style.paddingLeft)).toBe(8); // 根行与 px-2 等宽（视觉不变）
    expect(parseInt(a1.style.paddingLeft)).toBe(parseInt(u1.style.paddingLeft)); // 单链同级
    const u2 = q('[data-node-id="u2"] button');
    expect(parseInt(u2.style.paddingLeft)).toBeGreaterThan(parseInt(a1.style.paddingLeft)); // 分叉子代更深
    // role 徽标与预览文本（misleading_success_output 防护：断言渲染结构非日志）
    expect(a1.textContent).toContain("assistant");
    expect(a1.textContent).toContain("preview-a1");
    expect(a1.textContent).toContain("2026");
  });

  test("(2) 当前路径高亮：路径节点带高亮类 + 「当前分支」标注；当前叶行实线边框 + 「当前位置」（2026-12-01）", async () => {
    mount({ sessionId: SID, fetchTree: async () => fixture(), onClose: () => {} });
    await flush();
    const u1 = q('[data-node-id="u1"] button');
    expect(u1.className).toContain("bg-muted/60");
    expect(u1.textContent).toContain(tSnap("chat.tree.currentLeaf"));
    expect(u1.textContent).not.toContain(tSnap("chat.tree.leafHere"));
    const u2 = q('[data-node-id="u2"] button');
    expect(u2.className).toContain("border-primary bg-muted");
    expect(u2.textContent).toContain(tSnap("chat.tree.leafHere"));
    expect(u2.textContent).not.toContain(tSnap("chat.tree.currentLeaf"));
  });

  test("(3) 离径分支半透明：opacity-50 且无高亮类、仍可点击", async () => {
    mount({ sessionId: SID, fetchTree: async () => fixture(), onClose: () => {} });
    await flush();
    const u2x = q('[data-node-id="u2x"] button');
    expect(u2x.className).toContain("opacity-50");
    expect(u2x.className).not.toContain("bg-muted/60");
    expect(u2x.disabled).toBe(false);
  });

  test("(4) 不可达节点不导航 + 「已压缩」提示；点击出轻提示不关浮层（task-10 缺陷 E-2：禁用态事件穿透静默吞改可反馈）", async () => {
    const onClose = vi.fn();
    const onSwitchLeaf = vi.fn();
    mount({ sessionId: SID, fetchTree: async () => fixture(), onClose, onSwitchLeaf });
    await flush();
    const u9 = q('[data-node-id="u9"] button');
    expect(u9.disabled).toBe(false); // 不再 disabled：禁用按钮点击事件穿透只关浮层零反馈
    expect(u9.getAttribute("aria-disabled")).toBe("true");
    expect(u9.textContent).toContain(tSnap("chat.tree.compacted"));
    clickNode("u9");
    expect(onSwitchLeaf).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    // 每次用户发起的切换尝试必须出网或出反馈：不可达点击出轻提示
    expect(
      useUiStore.getState().toasts.some((x) => x.text === tSnap("chat.tree.compactedBlocked")),
    ).toBe(true);
  });

  test("(5) 点击可达叶：switchLeaf 带正确 entryId 调用，浮层关闭回消息流", async () => {
    const onClose = vi.fn();
    const onSwitchLeaf = vi.fn();
    const { useState } = await import("react");
    // 真实父组件契约：onClose 后浮层卸载（open 态 harness）
    function Harness(props) {
      const [open, setOpen] = useState(true);
      return open
        ? createElement(SessionTreeOverlay, {
            ...props,
            onClose: () => {
              props.onClose();
              setOpen(false);
            },
          })
        : null;
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    mounted.push({ host, root });
    act(() => {
      root.render(createElement(Harness, { sessionId: SID, fetchTree: async () => fixture(), onClose, onSwitchLeaf }));
    });
    await flush();
    clickNode("u2x");
    expect(onSwitchLeaf).toHaveBeenCalledTimes(1);
    // R1（2026-12-18）：u2x 是 user 节点 → 意图 select（撤回回填，命令行版 /tree 回车语义）
    expect(onSwitchLeaf).toHaveBeenCalledWith("u2x", "select");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(q('[data-testid="session-tree-overlay"]')).toBeNull();
  });

  test("(6) Esc 关闭浮层", async () => {
    const onClose = vi.fn();
    mount({ sessionId: SID, fetchTree: async () => fixture(), onClose });
    await flush();
    expect(q('[data-testid="session-tree-overlay"]')).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test("(7) 压缩事件失效重拉：store compacting 置位/结束后 fetch 再调用", async () => {
    const fetchTree = vi.fn(async () => fixture());
    mount({ sessionId: SID, fetchTree, onClose: () => {} });
    await flush();
    expect(fetchTree).toHaveBeenCalledTimes(1);
    setCompacting(true);
    expect(fetchTree).toHaveBeenCalledTimes(2);
    setCompacting(false);
    expect(fetchTree).toHaveBeenCalledTimes(3);
  });

  test("(8) i18n 键存在（快照取词非键名回退）", () => {
    const keys = [
      "chat.tree.open",
      "chat.tree.title",
      "chat.tree.close",
      "chat.tree.compacted",
      "chat.tree.compactedBlocked",
      "chat.tree.currentLeaf",
      "chat.tree.leafHere",
      "chat.tree.branchCount",
      "chat.tree.empty",
      "chat.tree.loadFailed",
    ];
    for (const key of keys) {
      expect(tSnap(key)).not.toBe(key);
    }
  });

  test("(9) malformed：空树渲染空态不白屏；缺 activeLeafId 无高亮无崩溃", async () => {
    mount({
      sessionId: SID,
      fetchTree: async () => ({ sessionId: SID, source: "disk", nodes: [], activeLeafId: null }),
      onClose: () => {},
    });
    await flush();
    expect(document.body.textContent).toContain(tSnap("chat.tree.empty"));
    const fetchTree = async () => ({
      sessionId: SID,
      source: "disk",
      nodes: fixture().nodes,
      activeLeafId: null,
    });
    mount({ sessionId: SID, fetchTree, onClose: () => {} });
    await flush();
    expect(q('[data-node-id="u2"] button').className).not.toContain("bg-muted/60");
  });

  // ── task-10 缺陷 E 回归（attempt-3）──

  test("(10) 缺陷 E-2 回归：编辑位空视图态下点可达叶仍出切换（带 leaf id，浮层关闭）", async () => {
    // E-1 残留态复刻：activeLeafId 落在零消息路径的算记嫁接位（消息流空、无 pager）
    const editPos = {
      sessionId: SID,
      source: "disk",
      nodes: [
        node("bk-seed", null, { role: "custom" }),
        node("graft", "bk-seed", { role: "custom" }),
        node("u1", "graft"),
        node("asst1", "u1", { role: "assistant" }),
      ],
      activeLeafId: "graft",
    };
    const onClose = vi.fn();
    const onSwitchLeaf = vi.fn();
    const { useState } = await import("react");
    function Harness(props) {
      const [open, setOpen] = useState(true);
      return open
        ? createElement(SessionTreeOverlay, {
            ...props,
            onClose: () => {
              props.onClose();
              setOpen(false);
            },
          })
        : null;
    }
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    mounted.push({ host, root });
    act(() => {
      root.render(createElement(Harness, { sessionId: SID, fetchTree: async () => editPos, onClose, onSwitchLeaf }));
    });
    await flush();
    // 当前叶标记落在嫁接位（零消息路径），点可达叶 asst1 → 切换出网路径在场
    // （2026-12-19 对齐 CLI Enter：非用户条目 raw 直达，叶停该条）
    expect(q('[data-node-id="graft"] button').textContent).toContain(tSnap("chat.tree.leafHere"));
    clickNode("asst1");
    expect(onSwitchLeaf).toHaveBeenCalledTimes(1);
    expect(onSwitchLeaf).toHaveBeenCalledWith("asst1", "resume", true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(q('[data-testid="session-tree-overlay"]')).toBeNull();
  });

  test("(11) 缺省包装器意图（R1 口径，2026-12-18）：user 节点走 select（撤回回填），assistant 节点走 resume（切视图）", async () => {
    const real = useMessagesStore.getState().switchLeaf;
    const spy = vi.fn(async () => ({ ok: true, leafId: "x" }));
    act(() => {
      useMessagesStore.setState({ switchLeaf: spy });
    });
    try {
      mount({ sessionId: SID, fetchTree: async () => fixture(), onClose: () => {} });
      await flush();
      clickNode("u2x"); // user 节点：select，叶=点击条目本身（引擎移到父位并回传原文）
      expect(spy).toHaveBeenCalledTimes(1);
      const [sid, entryId, deps, intent] = spy.mock.calls[0];
      expect(sid).toBe(SID);
      expect(entryId).toBe("u2x");
      expect(typeof deps.navigate).toBe("function");
      expect(typeof deps.fetchWindow).toBe("function");
      expect(intent).toBe("select");
      clickNode("a1"); // assistant 节点：resume 切视图
      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy.mock.calls[1][1]).toBe("a1");
      expect(spy.mock.calls[1][3]).toBe("resume");
    } finally {
      act(() => {
        useMessagesStore.setState({ switchLeaf: real });
      });
    }
  });

  // ── task-10 缺陷 G 回归（attempt-5）──

  test("(12) 缺陷 G 回归：卡内非按钮点击（死区）不关浮层不丢动作——卡片层 stopPropagation + 扁平行命中盒", async () => {
    const onClose = vi.fn();
    const onSwitchLeaf = vi.fn();
    mount({ sessionId: SID, fetchTree: async () => fixture(), onClose, onSwitchLeaf });
    await flush();
    // 旧行为复现锚：点卡体（头部/行间隙同属卡内非按钮区）冒泡到遮罩根 onClick=onClose
    // 静默关浮层——修复后卡片层 stopPropagation，点卡体不再关闭
    act(() => {
      q('[data-testid="session-tree-body"]').dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(q('[data-testid="session-tree-overlay"]')).not.toBeNull();
    // 扁平行结构锁（happy-dom 无命中测试，结构等价断言）：行 li 只含自身按钮一个
    // 元素子节点（无子树 ul），按钮 w-full 撑满 li 命中盒（行中心点击必落按钮）
    const li = q('[data-node-id="a1"]');
    const elementChildren = Array.from(li.children).filter((c) => c.tagName === "UL");
    expect(elementChildren.length).toBe(0); // 无嵌套子树：li 盒=按钮盒
    expect(li.querySelector("button")).not.toBeNull();
    expect(li.querySelector("button").className).toContain("w-full");
    // 点遮罩本身仍关闭（遮罩根 onClick 保留，仅卡内被拦截）
    act(() => {
      q('[data-testid="session-tree-overlay"]').dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // ── 2026-11-18 手机端分支树收口回归 ──

  test("(13) 单链不缩进：线性主干各级同缩进（旧逐级 +16px 窄屏塌缩）；「当前分支」整项不拆字", async () => {
    // 线性链 m1→m2→m3→m4（每级单子）：旧逻辑深度 0..3 逐级缩进，手机端深链内容区
    // 被挤塌（截图实证：「当前分支」一字一行竖排）；新逻辑单链同级零缩进
    const fetchTree = vi.fn(async () => ({
      sessionId: SID,
      source: "disk",
      nodes: [node("m1", null), node("m2", "m1"), node("m3", "m2"), node("m4", "m3")],
      activeLeafId: "m4",
    }));
    mount({ sessionId: SID, fetchTree, onClose: () => {} });
    await flush();
    const pads = ["m1", "m2", "m3", "m4"].map((id) =>
      parseInt(q(`[data-node-id="${id}"] button`).style.paddingLeft),
    );
    expect(pads[0]).toBe(8);
    expect(new Set(pads).size).toBe(1); // 全员同级：单链零缩进
    // 防挤压：路径徽标整项 nowrap + shrink-0（宽度不足时整项换行，永不拆字竖排）
    // ——「当前分支」（非叶路径行）与「当前位置」（叶行，2026-12-01）两枚同口径
    const badgeOf = (id, text) =>
      Array.from(q(`[data-node-id="${id}"] button`).querySelectorAll("span")).find(
        (s) => s.textContent === text,
      );
    for (const [id, key] of [
      ["m1", "chat.tree.currentLeaf"],
      ["m4", "chat.tree.leafHere"],
    ]) {
      const badge = badgeOf(id, tSnap(key));
      expect(badge).toBeDefined();
      expect(badge.className).toContain("whitespace-nowrap");
      expect(badge.className).toContain("shrink-0");
      expect(badge.parentElement.className).toContain("flex-wrap"); // meta 行整项换行容器
    }
  });

  // ── 2026-12-01 长会话三件 ──

  test("(14) 分叉点排序：含当前叶的兄弟排前（CLI 同款），离径分支紧随；缩进口径不变", async () => {
    // 输入序故意把离径兄弟放在前：a1 子序 [u2x, u2]，当前叶 u2 → 渲染序 u2 在前
    const ordered = {
      sessionId: SID,
      source: "disk",
      nodes: [
        node("u1", null, { childCount: 1 }),
        node("a1", "u1", { role: "assistant", childCount: 2 }),
        node("u2x", "a1"),
        node("u2", "a1"),
      ],
      activeLeafId: "u2",
    };
    mount({ sessionId: SID, fetchTree: async () => ordered, onClose: () => {} });
    await flush();
    const order = Array.from(document.querySelectorAll('[data-testid="session-tree-node"]')).map(
      (li) => li.getAttribute("data-node-id"),
    );
    expect(order).toEqual(["u1", "a1", "u2", "u2x"]);
    // 缩进仍按深度（分叉子代同级）：u2/u2x 同缩进且深于 a1
    const pad = (id) => parseInt(q(`[data-node-id="${id}"] button`).style.paddingLeft);
    expect(pad("u2")).toBe(pad("u2x"));
    expect(pad("u2")).toBeGreaterThan(pad("a1"));
  });

  test("(15) 小树直铺（不足虚拟门槛）：全部扁平行都在 DOM 里，按数据序逐行", async () => {
    mount({ sessionId: SID, fetchTree: async () => fixture(), onClose: () => {} });
    await flush();
    const lis = document.querySelectorAll('[data-testid="session-tree-node"]');
    expect(lis.length).toBe(5);
    // 直铺 li 不带虚拟定位（无 absolute/translate），按钮仍在 li 内且撑满
    expect(lis[0].className).not.toContain("absolute");
    expect(lis[0].querySelector("button").className).toContain("w-full");
  });
});
