// 矮于视口续拉决策（2026-12-07 报错重试淹没首载尾窗）：纯函数口径。
// - isShortOfViewport：还有更早历史、内容连内边距不超过可视高度才判矮；未测量（0）不判矮；
// - shouldAutoLoadEarlier：每个最旧条目只自动触发一次、在途不触发、连续页数封顶、
//   没有翻页锚不触发。
import { describe, expect, test } from "vitest";
import {
  MAX_AUTO_LOADS,
  SHORT_OF_VIEWPORT_TOLERANCE_PX,
  isShortOfViewport,
  shouldAutoLoadEarlier,
} from "@/components/chat/reach-top";

describe("isShortOfViewport：矮于视口判定", () => {
  test("还有更早历史且内容不超过可视高度（含容差）才判矮", () => {
    // 复现现场：一张折叠卡 96px + 内边距 32px，视口 817px
    expect(isShortOfViewport(96 + 32, 817, true)).toBe(true);
    expect(isShortOfViewport(817, 817, true)).toBe(true);
    expect(isShortOfViewport(817 + SHORT_OF_VIEWPORT_TOLERANCE_PX, 817, true)).toBe(true);
    expect(isShortOfViewport(817 + SHORT_OF_VIEWPORT_TOLERANCE_PX + 1, 817, true)).toBe(false);
  });

  test("没有更早历史或未测量可视高度（无布局环境）不判矮", () => {
    expect(isShortOfViewport(0, 817, false)).toBe(false);
    expect(isShortOfViewport(0, 0, true)).toBe(false);
  });
});

describe("shouldAutoLoadEarlier：自动续拉决策", () => {
  const base = { short: true, syncing: false, oldestId: "old-1", triedOldestId: undefined, autoLoads: 0 };

  test("首次触发；同一最旧条目（请求失败或没有进展）不重试；新页到达后仍矮再触发", () => {
    expect(shouldAutoLoadEarlier(base)).toBe(true);
    expect(shouldAutoLoadEarlier({ ...base, triedOldestId: "old-1" })).toBe(false);
    expect(shouldAutoLoadEarlier({ ...base, oldestId: "old-2", triedOldestId: "old-1" })).toBe(true);
  });

  test("在途请求、不矮、没有翻页锚都不触发", () => {
    expect(shouldAutoLoadEarlier({ ...base, syncing: true })).toBe(false);
    expect(shouldAutoLoadEarlier({ ...base, short: false })).toBe(false);
    expect(shouldAutoLoadEarlier({ ...base, oldestId: null, triedOldestId: undefined })).toBe(false);
  });

  test("连续页数封顶：达到 MAX_AUTO_LOADS 后不再自动续拉", () => {
    expect(shouldAutoLoadEarlier({ ...base, oldestId: "old-4", triedOldestId: "old-3", autoLoads: MAX_AUTO_LOADS - 1 })).toBe(true);
    expect(shouldAutoLoadEarlier({ ...base, oldestId: "old-5", triedOldestId: "old-4", autoLoads: MAX_AUTO_LOADS })).toBe(false);
  });
});
