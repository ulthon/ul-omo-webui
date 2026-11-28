// 滚动跟随组件测试台架（scroll-follow-repin / scroll-follow-user-input 共用）：真实
// createRoot+act 渲染 MessageList，行为经 diag 埋点与回底钮 DOM 断言。滚动容器的
// clientHeight/scrollHeight/scrollTop 以可控属性注入——happy-dom 无布局，这些数值只是驱动
// atBottom/movedUp/来源分类的状态转移，不以它们断言布局（真几何归真浏览器 harness）。
// 假定时器仅 fake setTimeout/clearTimeout（首开定位 stage2 的 100ms 补滚），rAF 走 happy-dom
// setImmediate 通道，Date.now 保持真实。
// 由测试文件在 happy-dom 全局注册后动态 import（react-dom 需要 window）。
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { vi } from "vitest";
import { MessageList } from "@/components/chat/message-list";
import { useMessagesStore } from "@/stores/messages";
import { diag } from "@/lib/diag";

export const item = (key: string): { key: string; kind: "streaming" } => ({ key, kind: "streaming" });

/** 登记式 ResizeObserver：记录回调与 observe 目标，通知由测试显式触发 */
type RoCallback = (entries: unknown[], observer: ResizeObserver) => void;
export class CapturingResizeObserver {
  static instances: CapturingResizeObserver[] = [];
  readonly targets: Element[] = [];
  readonly cb: RoCallback;
  constructor(cb: RoCallback) {
    this.cb = cb;
    CapturingResizeObserver.instances.push(this);
  }
  observe(target: Element): void {
    this.targets.push(target);
  }
  unobserve(): void {}
  disconnect(): void {}
}

/** 越过旧实现的程序滚动护栏窗（600ms，Date.now 计时）：确定性地把时钟拨过护栏，无真实等待；
 *  新实现无时间窗，拨钟只是让旧实现在此也能走到判定分支（红测试的可复现条件） */
export async function withGuardExpired(fn: () => void): Promise<void> {
  const realNow = Date.now;
  const spy = vi.spyOn(Date, "now").mockReturnValue(realNow() + 700);
  try {
    await act(async () => fn());
  } finally {
    spy.mockRestore();
  }
}

let diagSpy: ReturnType<typeof vi.spyOn> | null = null;

/** 测试环境准备：假定时器 + ResizeObserver 登记式 stub + diag.info spy */
export function prepareScrollEnv(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  CapturingResizeObserver.instances = [];
  vi.stubGlobal("ResizeObserver", CapturingResizeObserver);
  diagSpy = vi.spyOn(diag, "info");
}

export async function teardownScrollEnv(): Promise<void> {
  diagSpy?.mockRestore();
  diagSpy = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  useMessagesStore.setState({ bySession: {}, followAnchors: {} });
}

export interface ScrollHarness {
  readonly scrollEl: HTMLElement;
  setScrollHeight(h: number): void;
  /** follow_flip 埋点字段 */
  flips(): Array<Record<string, unknown>>;
  toAnchorCount(): number;
  jumpButton(): Element | null;
  /** 等一帧 rAF（happy-dom 走 setImmediate 通道），让共享调度器的回底执行 */
  flushFrame(): Promise<void>;
  /** 一次滚动事件：写位置并派发 scroll；pastGuard 把时钟拨过旧护栏窗 */
  scrollEvent(top: number, pastGuard?: boolean): Promise<void>;
  /** 滚轮事件（deltaY<0 向上） */
  wheel(deltaY: number): Promise<void>;
  /** store 任意变化（输出增量路径）：订阅 → 共享 rAF → 滚锚 */
  storeTouch(): Promise<void>;
  /** 最近一次程序写入的 top（scrollTo 桩记录，即浏览器会落的位置） */
  lastScrollToTop(): number | undefined;
  /** 滚动条按住（pointerdown 落在滚动条槽）/ 松开 */
  holdScrollbar(): void;
  releaseScrollbar(): void;
  contentObserver(): CapturingResizeObserver | undefined;
  unmount(): Promise<void>;
}

/** 可控滚动几何：clientHeight 固定 500，scrollHeight 可改，scrollTop 可写；初态贴底 */
function instrument(el: HTMLElement): { setScrollHeight: (h: number) => void } {
  let scrollHeight = 1000;
  let scrollTop = 500;
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => 500 });
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => scrollHeight });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (v: number) => {
      scrollTop = v;
    },
  });
  return {
    setScrollHeight: (h) => {
      scrollHeight = h;
    },
  };
}

/** 挂载 MessageList（单条流式条目）并走完首开定位两段式（stage1 rAF + stage2 100ms 补滚） */
export async function mountScrollHarness(sessionId: string, items = [item("m1")]): Promise<ScrollHarness> {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(MessageList, { items, sessionId, syncing: false, onReachTop: () => {} }));
  });
  const scrollEl = host.querySelector<HTMLElement>('[data-testid="chat-scroll"]')!;
  let lastScrollToTop: number | undefined;
  scrollEl.scrollTo = ((arg: ScrollToOptions) => {
    lastScrollToTop = typeof arg === "number" ? arg : (arg.top ?? undefined);
  }) as typeof scrollEl.scrollTo;
  const geometry = instrument(scrollEl);
  let scrollbarHeld = false;

  const h: ScrollHarness = {
    scrollEl,
    setScrollHeight: geometry.setScrollHeight,
    flips: () => {
      const calls = (diagSpy?.mock.calls ?? []) as unknown as Array<Array<unknown>>;
      return calls
        .filter((c) => c[1] === "follow_flip")
        .map((c) => c[2] as Record<string, unknown>);
    },
    toAnchorCount: () => {
      const calls = (diagSpy?.mock.calls ?? []) as unknown as Array<Array<unknown>>;
      return calls.filter((c) => c[1] === "to_anchor").length;
    },
    jumpButton: () => host.querySelector('[data-testid="jump-bottom"]'),
    flushFrame: () =>
      act(async () => {
        await new Promise<void>((r) => requestAnimationFrame(() => r()));
      }),
    scrollEvent: async (top, pastGuard = true) => {
      const run = (): void => {
        scrollEl.scrollTop = top;
        scrollEl.dispatchEvent(new Event("scroll"));
      };
      if (pastGuard) await withGuardExpired(run);
      else await act(async () => run());
    },
    wheel: async (deltaY) => {
      await act(async () => {
        scrollEl.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }));
      });
    },
    storeTouch: async () => {
      await act(async () => {
        useMessagesStore.setState((s) => ({ bySession: { ...s.bySession } }));
      });
      await h.flushFrame();
    },
    lastScrollToTop: () => lastScrollToTop,
    holdScrollbar: () => {
      // 滚动条槽 = offsetWidth - clientWidth = 15px；按下点落在右缘槽内且目标是容器自身
      Object.defineProperty(scrollEl, "offsetWidth", { configurable: true, get: () => 515 });
      scrollEl.getBoundingClientRect = (() =>
        ({ right: 515, width: 515, height: 500, top: 0, left: 0, bottom: 500, x: 0, y: 0, toJSON() {} })) as typeof scrollEl.getBoundingClientRect;
      scrollbarHeld = true;
      scrollEl.dispatchEvent(new MouseEvent("pointerdown", { clientX: 510, clientY: 250, bubbles: true }));
    },
    releaseScrollbar: () => {
      scrollbarHeld = false;
      window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    },
    contentObserver: () => {
      const content = host.querySelector('[data-testid="chat-scroll-content"]')!;
      return CapturingResizeObserver.instances.find((o) => o.targets.includes(content));
    },
    unmount: async () => {
      if (scrollbarHeld) h.releaseScrollbar();
      await act(async () => root.unmount());
      host.remove();
    },
  };
  await h.flushFrame();
  vi.advanceTimersByTime(100);
  await h.flushFrame();
  return h;
}
