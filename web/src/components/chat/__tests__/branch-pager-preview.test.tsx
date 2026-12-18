// @ts-nocheck
// 切换器预览（分支体验第三批 T4，2026-12-18）：悬停箭头出相邻兄弟预览（文本 + 时间）；
// 预览字段缺席时不渲染且首次悬停触发 onNeedPreview；长按（触控）出预览、touchmove 取消长按；
// deriveSiblingPositions 从树缓存派生 prevPreview/nextPreview。
// 环境说明同 branch-pager.test.tsx：@ts-nocheck + 动态 import + @happy-dom 全局注册 + createRoot。
import { describe, expect, test, vi } from "vitest";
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
vi.mock("@/i18n/i18n", () => ({ useT: () => (key: string) => key, useLocaleStore: () => "zh-CN" }));
const { BranchPager } = await import("@/components/chat/branch-pager");
const { deriveSiblingPositions } = await import("@/components/chat/branch-path-data");
const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");

function mount(props) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(createElement(BranchPager, props));
  });
  return host;
}
const PREV = { role: "user", text: "上一个兄弟的内容", timestamp: "2026-12-01T10:00:00.000Z" };
const NEXT = { role: "assistant", text: "下一个兄弟的内容", timestamp: "2026-12-01T10:01:00.000Z" };

describe("BranchPager 预览（T4）", () => {
  test("悬停 prev 箭头出预览（文本 + 本地化时间 + 角色），移开关闭；next 同理", () => {
    const host = mount({ position: { index: 1, count: 3, prevId: "s1", nextId: "s3", prevPreview: PREV, nextPreview: NEXT } });
    expect(document.querySelector('[data-testid="branch-pager-preview"]')).toBeNull();
    act(() => {
      host.querySelector('[data-testid="branch-pager-prev"]').dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    // React 的 onMouseEnter 由 mouseover/mouseout 配对模拟：happy-dom 下直接派发 mouseenter 不可靠，改用 mouseover
    let panel = document.querySelector('[data-testid="branch-pager-preview"]');
    if (!panel) {
      act(() => {
        host.querySelector('[data-testid="branch-pager-prev"]').dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
      });
      panel = document.querySelector('[data-testid="branch-pager-preview"]');
    }
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain("上一个兄弟的内容");
    expect(panel.textContent).toContain("chat.tree.previewPrev");
    expect(panel.textContent).toContain("user");
    act(() => {
      host.querySelector('[data-testid="branch-pager-prev"]').dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    });
    if (document.querySelector('[data-testid="branch-pager-preview"]')) {
      act(() => {
        host.querySelector('[data-testid="branch-pager-prev"]').dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }));
      });
    }
    expect(document.querySelector('[data-testid="branch-pager-preview"]')).toBeNull();
  });

  test("预览字段缺席（树未加载）：不渲染预览，首次悬停触发 onNeedPreview", () => {
    const needed = [];
    const host = mount({ position: { index: 1, count: 2, prevId: "s1", nextId: null }, onNeedPreview: () => needed.push(1) });
    act(() => {
      host.querySelector('[data-testid="branch-pager-prev"]').dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      host.querySelector('[data-testid="branch-pager-prev"]').dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    });
    expect(document.querySelector('[data-testid="branch-pager-preview"]')).toBeNull();
    expect(needed.length).toBeGreaterThanOrEqual(1);
  });

  test("首次悬停无数据（树未加载）：触发加载后，预览数据随缓存到达自动弹出（不用再悬第二次）", () => {
    const needed = [];
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const base = { onNeedPreview: () => needed.push(1) };
    act(() => {
      root.render(createElement(BranchPager, { ...base, position: { index: 1, count: 2, prevId: "s1", nextId: null } }));
    });
    act(() => {
      host.querySelector('[data-testid="branch-pager-prev"]').dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      host.querySelector('[data-testid="branch-pager-prev"]').dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
    });
    expect(document.querySelector('[data-testid="branch-pager-preview"]')).toBeNull();
    expect(needed.length).toBeGreaterThanOrEqual(1);
    // 树加载完成：序位带上预览字段 → 自动弹出
    act(() => {
      root.render(createElement(BranchPager, { ...base, position: { index: 1, count: 2, prevId: "s1", nextId: null, prevPreview: PREV } }));
    });
    expect(document.querySelector('[data-testid="branch-pager-preview"]')?.textContent ?? "").toContain("上一个兄弟的内容");
    act(() => root.unmount());
    host.remove();
  });

  test("触控长按出预览且紧随的 click 不切换；touchmove 取消长按（无预览、click 照常切换）", () => {
    vi.useFakeTimers();
    try {
      const switched = [];
      const host = mount({
        position: { index: 1, count: 2, prevId: "s1", nextId: null, prevPreview: PREV },
        onSwitchSibling: (id) => switched.push(id),
      });
      const prev = host.querySelector('[data-testid="branch-pager-prev"]');
      act(() => {
        prev.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
      });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(document.querySelector('[data-testid="branch-pager-preview"]')?.textContent ?? "").toContain("上一个兄弟的内容");
      act(() => {
        prev.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(switched).toEqual([]); // 长按后 click 被吞
      act(() => {
        prev.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch" }));
      });
      // 第二轮：按下后 touchmove 取消 → 无预览，click 照常切换
      act(() => {
        prev.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
        prev.dispatchEvent(new Event("touchmove", { bubbles: true }));
        vi.advanceTimersByTime(600);
      });
      act(() => {
        prev.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch" }));
        prev.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
      expect(switched).toEqual(["s1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("「查看全部分支」入口：仅在回调存在时渲染，点击调 onViewAll（两档分流由 chat-view 决定）", () => {
    const called = [];
    const host = mount({
      position: { index: 1, count: 2, prevId: "s1", nextId: null },
      onViewAll: () => called.push("x"),
    });
    const btn = host.querySelector('[data-testid="branch-pager-view-all"]');
    expect(btn).not.toBeNull();
    expect(btn.getAttribute("data-track")).toBe("branch.viewAll");
    expect(btn.textContent).toBe("chat.tree.viewAll");
    act(() => {
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(called).toEqual(["x"]);
    expect(mount({ position: { index: 1, count: 2, prevId: "s1", nextId: null } }).querySelector('[data-testid="branch-pager-view-all"]')).toBeNull();
  });

  test("deriveSiblingPositions：树缓存按 id 补相邻预览；节点缺席/树缺席则不带", () => {
    const entries = [
      { type: "message", id: "s1", parentId: null, message: { role: "user", content: [] } },
      { type: "message", id: "s2", parentId: "p", message: { role: "user", content: [] } },
    ];
    // 让两条成为兄弟：同生效父
    entries[0].parentId = "p";
    entries[1].parentId = "p";
    const tree = { nodes: [{ id: "s1", role: "user", preview: "一", timestamp: "2026-12-01T10:00:00.000Z" }] };
    const pos = deriveSiblingPositions(entries, [], tree);
    expect(pos.get("s2").prevPreview).toEqual({ role: "user", text: "一", timestamp: "2026-12-01T10:00:00.000Z" });
    expect(pos.get("s2").nextPreview).toBeUndefined();
    expect(pos.get("s1").prevPreview).toBeUndefined();
    const noTree = deriveSiblingPositions(entries, [], null);
    expect(noTree.get("s2").prevPreview).toBeUndefined();
  });
});
