// 滚动事件下的跟随决策纯函数（2026-11-25 打开后视角跑上面修复；2026-11-28 改只认用户输入）：
// - 程序回读（source=program）：永不翻开关、不回底（在途命令自己会对准）；
// - 贴底：用户/外部来源把位置带到贴底（没往上走）→ 恢复跟随；贴底微上滚 → 保持；
// - 非跟随且离底：保持非跟随，位置往哪走都不改、不回底；
// - 跟随且离底且位置真的往上走（用户回看：滚轮/触摸/回看键/拖滚动条/查找定位）→ 解除；
// - 跟随且离底且位置没往上走（内容变高把视角顶离底部）→ 保持跟随并回底。
// 旧实现「离底即解除」「位置上移即解除」都把程序回读当成用户上滚——本修复要消灭的行为。
// 决策与分类纯函数无 DOM 依赖；createRecordingScrollTo 需要真实 HTMLElement（happy-dom 注册）。
import { describe, expect, test, vi } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { elementScroll } from "@tanstack/react-virtual";
import { decideFollowOnScroll, classifyScrollSource, recordScrollWrite, createRecordingScrollTo, isUserDisengageKey } from "@/components/chat/scroll-follow";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}

describe("decideFollowOnScroll：scroll 事件下的跟随决策（按来源）", () => {
  test("贴底：用户/外部来源把位置带到贴底 → 恢复跟随；原非跟随时记翻转，不回底", () => {
    expect(decideFollowOnScroll({ follow: false, atBottom: true, movedUp: false, source: "external" })).toEqual({
      follow: true,
      changed: true,
      repin: false,
    });
    expect(decideFollowOnScroll({ follow: true, atBottom: true, movedUp: false, source: "user" })).toEqual({
      follow: true,
      changed: false,
      repin: false,
    });
  });

  test("贴底微上滚（触控板 <8px）：保持输入信号已定的状态，不翻回跟随", () => {
    expect(decideFollowOnScroll({ follow: false, atBottom: true, movedUp: true, source: "external" })).toEqual({
      follow: false,
      changed: false,
      repin: false,
    });
    expect(decideFollowOnScroll({ follow: true, atBottom: true, movedUp: true, source: "external" })).toEqual({
      follow: true,
      changed: false,
      repin: false,
    });
  });

  test("非跟随且离底：保持非跟随，位置往哪走都不改、不回底", () => {
    expect(decideFollowOnScroll({ follow: false, atBottom: false, movedUp: true, source: "external" })).toEqual({
      follow: false,
      changed: false,
      repin: false,
    });
    expect(decideFollowOnScroll({ follow: false, atBottom: false, movedUp: false, source: "user" })).toEqual({
      follow: false,
      changed: false,
      repin: false,
    });
  });

  test("跟随且离底且位置往上走（用户回看）→ 解除跟随；用户/外部来源同口径", () => {
    expect(decideFollowOnScroll({ follow: true, atBottom: false, movedUp: true, source: "external" })).toEqual({
      follow: false,
      changed: true,
      repin: false,
    });
    expect(decideFollowOnScroll({ follow: true, atBottom: false, movedUp: true, source: "user" })).toEqual({
      follow: false,
      changed: true,
      repin: false,
    });
  });

  test("跟随且离底且位置没往上走（内容变高顶离底部）→ 保持跟随并回底；旧实现在此解除", () => {
    expect(decideFollowOnScroll({ follow: true, atBottom: false, movedUp: false, source: "external" })).toEqual({
      follow: true,
      changed: false,
      repin: true,
    });
  });

  test("程序回读：位置怎么走都不翻开关、不回底（含上移与离底）", () => {
    expect(decideFollowOnScroll({ follow: true, atBottom: false, movedUp: true, source: "program" })).toEqual({
      follow: true,
      changed: false,
      repin: false,
    });
    expect(decideFollowOnScroll({ follow: true, atBottom: false, movedUp: false, source: "program" })).toEqual({
      follow: true,
      changed: false,
      repin: false,
    });
    expect(decideFollowOnScroll({ follow: false, atBottom: true, movedUp: false, source: "program" })).toEqual({
      follow: false,
      changed: false,
      repin: false,
    });
  });
});

describe("classifyScrollSource：scroll 事件来源分类", () => {
  // 记账按元素身份（WeakMap 键），无 DOM 环境用普通对象代元素
  const el = {} as HTMLElement;
  test("无未读写入 → external；有写入且位置对得上 → program，读完即清", () => {
    expect(classifyScrollSource(el, 470, 500, false)).toBe("external");
    recordScrollWrite(el, 470);
    expect(classifyScrollSource(el, 470, 500, false)).toBe("program");
    expect(classifyScrollSource(el, 470, 500, false)).toBe("external");
  });

  test("写入越界被浏览器钳到 maxScroll 的回读 → program；位置对不上 → external", () => {
    recordScrollWrite(el, 520);
    expect(classifyScrollSource(el, 500, 500, false)).toBe("program");
    recordScrollWrite(el, 470);
    expect(classifyScrollSource(el, 430, 500, false)).toBe("external");
  });

  test("按住滚动条期间一律 user", () => {
    recordScrollWrite(el, 470);
    expect(classifyScrollSource(el, 470, 500, true)).toBe("user");
  });
});

describe("createRecordingScrollTo：虚拟列表写入先记账再转写", () => {
  test("记账目标 = offset + adjustments，原样转给底层 scrollToFn；紧随的回读判 program", () => {
    const el = document.createElement("div");
    const base = vi.fn();
    const instance = { scrollElement: el } as unknown as Parameters<typeof elementScroll>[2];
    const scrollToFn = createRecordingScrollTo(base as unknown as typeof elementScroll);
    const options = { adjustments: -30, behavior: "auto" as ScrollBehavior };
    scrollToFn(500, options, instance);
    expect(base).toHaveBeenCalledWith(500, options, instance);
    expect(classifyScrollSource(el, 470, 1000, false)).toBe("program");
  });
});

describe("isUserDisengageKey：回看键", () => {
  test("PageUp/Home/ArrowUp 与 Shift+Space 解除；Space、PageDown、End 不解除", () => {
    expect(isUserDisengageKey({ key: "PageUp", shiftKey: false })).toBe(true);
    expect(isUserDisengageKey({ key: "Home", shiftKey: false })).toBe(true);
    expect(isUserDisengageKey({ key: "ArrowUp", shiftKey: false })).toBe(true);
    expect(isUserDisengageKey({ key: " ", shiftKey: true })).toBe(true);
    expect(isUserDisengageKey({ key: " ", shiftKey: false })).toBe(false);
    expect(isUserDisengageKey({ key: "PageDown", shiftKey: false })).toBe(false);
    expect(isUserDisengageKey({ key: "End", shiftKey: false })).toBe(false);
  });
});
