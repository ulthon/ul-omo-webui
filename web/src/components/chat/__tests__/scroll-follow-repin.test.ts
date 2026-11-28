// 打开后视角跑上面修复（2026-11-25）组件行为：真实 createRoot+act 渲染 MessageList，行为经
// diag 埋点与回底钮 DOM 断言（台架见 scroll-follow-harness；几何数值只驱动判定，不断言布局）。
// - 内容变高（scrollTop 不动、scrollHeight 涨）引起的 scroll 事件：不解除跟随，回底一次
//   （旧实现在此记 follow_flip to=false，视角停在旧位置；回底钮几何归真浏览器验证）；
// - 位置真的往上走（外部来源，对不上任何程序写入）：解除跟随（src=scroll movedUp=true），
//   回底钮出现，之后内容再变高零回底；
// - 滚回底部：恢复跟随，回底钮消失；
// - 内容尺寸变化无 scroll 事件（ResizeObserver 通知）：跟随态回底，非跟随态零动作；observe
//   起始通知跳过（不与首开定位重复）。
import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ScrollHarness } from "./scroll-follow-harness";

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

const { prepareScrollEnv, teardownScrollEnv, mountScrollHarness } = await import("./scroll-follow-harness");

const SID = "test-follow-repin";

describe("scroll 事件下的跟随决策（2026-11-25 打开后视角跑上面修复）", () => {
  let h: ScrollHarness;

  beforeEach(async () => {
    prepareScrollEnv();
    h = await mountScrollHarness(SID);
    // 首开定位两段式（stage1 rAF + stage2 100ms 补滚）走完，之后的事件都在护栏窗外
    expect(h.toAnchorCount()).toBe(2);
  });

  afterEach(async () => {
    await h.unmount();
    await teardownScrollEnv();
  });

  test("内容变高引起的 scroll 事件：不解除跟随，回底一次", async () => {
    await h.scrollEvent(500); // 贴底事件：建立位置基线
    expect(h.flips().length).toBe(0);
    const before = h.toAnchorCount();
    h.setScrollHeight(1200); // 行高晚到：scrollHeight 涨、位置不动
    await h.scrollEvent(500);
    expect(h.flips().length).toBe(0); // 旧实现在此记 to=false
    await h.flushFrame();
    expect(h.toAnchorCount()).toBe(before + 1);
  });

  test("位置真的往上走才解除：回底钮出现，之后内容变高零回底", async () => {
    await h.scrollEvent(500);
    await h.scrollEvent(300); // 拖滚动条/滚轮：位置回退 200
    expect(h.flips().some((x) => x.to === false && x.src === "scroll" && x.movedUp === true)).toBe(true);
    expect(h.jumpButton()).not.toBeNull();
    const before = h.toAnchorCount();
    h.setScrollHeight(1400);
    await h.scrollEvent(300);
    await h.flushFrame();
    expect(h.toAnchorCount()).toBe(before);
    expect(h.jumpButton()).not.toBeNull();
  });

  test("滚回底部恢复跟随：回底钮消失", async () => {
    await h.scrollEvent(500);
    await h.scrollEvent(300);
    expect(h.jumpButton()).not.toBeNull();
    await h.scrollEvent(500);
    expect(h.flips().some((x) => x.to === true && x.src === "scroll")).toBe(true);
    expect(h.jumpButton()).toBeNull();
  });

  test("内容尺寸变化无 scroll 事件：起始通知跳过；跟随态回底，非跟随态零动作", async () => {
    const observer = h.contentObserver();
    expect(observer).toBeDefined();
    const notify = (): void => observer!.cb([], observer as unknown as ResizeObserver);
    const before = h.toAnchorCount();
    notify(); // observe 起始通知：不是尺寸变化
    await h.flushFrame();
    expect(h.toAnchorCount()).toBe(before);
    notify(); // 行高晚到
    await h.flushFrame();
    expect(h.toAnchorCount()).toBe(before + 1);
    await h.scrollEvent(500); // 贴底事件：建立位置基线
    await h.scrollEvent(300); // 用户回看：解除跟随
    const after = h.toAnchorCount();
    notify();
    await h.flushFrame();
    expect(h.toAnchorCount()).toBe(after);
  });
});
