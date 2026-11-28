// 跟随只认用户输入（2026-11-28）组件行为：真实虚拟列表 + 可控几何（台架见
// scroll-follow-harness），行为经 diag 埋点与回底钮 DOM 断言。
// - 输出期间拖滚动条上滚（旧实现的 600ms 程序护栏窗内，无 wheel/touch/key 信号）：解除跟随，
//   之后的增量不拽回（旧实现窗内一律不判、每个增量拽回底部，即「往上滚被锁在底部震动」）；
// - 虚拟列表补偿写入（上方行变矮，负向补偿）的回读：不解除（旧实现按位置上移解除，即
//   「没碰它却跑到上面」）；我们自己滚锚写入的回读同样不解除；
// - 触控板小幅上滚（贴底 <8px）：不翻回跟随（旧实现贴底一律恢复）；
// - 解除跟随时取消虚拟列表在途命令（cancel_command 埋点）；
// - 滚动条按住拖动：拖到贴底恢复跟随，来源记 user；
// - 记账只活到本帧末（没产生 scroll 事件的写入不留陈旧账目）。scrollToFn 包装本身在
//   scroll-follow-decision.test 里单测。
import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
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

const { withGuardExpired, prepareScrollEnv, teardownScrollEnv, mountScrollHarness } =
  await import("./scroll-follow-harness");
const { recordScrollWrite, classifyScrollSource } = await import("@/components/chat/scroll-follow");
const { diag } = await import("@/lib/diag");

const SID = "test-follow-user-input";

describe("跟随只认用户输入（2026-11-28）", () => {
  let h: ScrollHarness;

  beforeEach(async () => {
    prepareScrollEnv();
    h = await mountScrollHarness(SID);
    expect(h.toAnchorCount()).toBe(2);
  });

  afterEach(async () => {
    await h.unmount();
    await teardownScrollEnv();
  });

  test("输出期间拖滚动条上滚：解除跟随，之后的增量不拽回", async () => {
    await h.scrollEvent(500); // 贴底基线
    const before = h.toAnchorCount();
    await h.storeTouch(); // 输出增量：滚锚（旧实现在此续期护栏窗）
    expect(h.toAnchorCount()).toBe(before + 1);
    await h.scrollEvent(300, false); // 窗内：拖滚动条上滚，没有 wheel/touch/key 信号
    expect(h.flips().some((x) => x.to === false)).toBe(true);
    expect(h.jumpButton()).not.toBeNull();
    const after = h.toAnchorCount();
    await h.storeTouch(); // 下一个增量不得拽回底部
    expect(h.toAnchorCount()).toBe(after);
    expect(h.jumpButton()).not.toBeNull();
  });

  test("虚拟列表补偿写入（上方行变矮）的回读：不解除跟随", async () => {
    await h.scrollEvent(500);
    const before = h.toAnchorCount();
    await withGuardExpired(() => {
      recordScrollWrite(h.scrollEl, 470); // 补偿 -30 经 scrollToFn 写出
      h.scrollEl.scrollTop = 470; // 回读落在写入目标
      h.scrollEl.dispatchEvent(new Event("scroll"));
    });
    expect(h.flips().length).toBe(0);
    await h.storeTouch(); // 仍在跟随：增量回底
    expect(h.toAnchorCount()).toBe(before + 1);
  });

  test("记账只活到本帧末：没产生 scroll 事件的写入不把账目留到之后的用户滚动", async () => {
    await h.scrollEvent(500);
    await h.storeTouch();
    await h.flushFrame();
    await h.flushFrame();
    const target = h.lastScrollToTop();
    expect(target).toBeDefined();
    expect(classifyScrollSource(h.scrollEl, target!, 500, false)).toBe("external");
  });

  test("触控板小幅上滚（贴底 <8px）：不翻回跟随", async () => {
    await h.scrollEvent(500);
    await h.wheel(-5);
    expect(h.flips().some((x) => x.to === false && x.src === "user-wheel")).toBe(true);
    await h.scrollEvent(495);
    expect(h.flips().some((x) => x.to === true)).toBe(false);
    const after = h.toAnchorCount();
    await h.storeTouch();
    expect(h.toAnchorCount()).toBe(after);
    expect(h.jumpButton()).toBeNull(); // 贴底：回底钮按纯几何隐藏，但跟随态保持解除
  });

  test("解除跟随时取消虚拟列表在途命令（埋点 cancel_command）", async () => {
    await h.scrollEvent(500);
    await h.wheel(-120);
    expect(h.flips().some((x) => x.to === false)).toBe(true);
    const calls = (vi.mocked(diag.info).mock.calls as unknown as Array<Array<unknown>>);
    expect(calls.some((c) => c[1] === "cancel_command")).toBe(true);
  });

  test("滚动条按住拖动：拖到贴底恢复跟随，来源记 user", async () => {
    await h.scrollEvent(500);
    await h.wheel(-120);
    await h.scrollEvent(300);
    expect(h.jumpButton()).not.toBeNull();
    h.holdScrollbar();
    await h.scrollEvent(500);
    expect(h.flips().some((x) => x.to === true && x.source === "user")).toBe(true);
    expect(h.jumpButton()).toBeNull();
    h.releaseScrollbar();
  });
});
