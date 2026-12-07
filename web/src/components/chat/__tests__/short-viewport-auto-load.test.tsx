// 矮于视口续拉（2026-12-07 报错重试淹没首载尾窗）组件行为：
// - 内容超过可视高度：不自动续拉、无顶部按钮（滚动触顶照旧）；
// - 矮于视口且还有更早历史：每个最旧条目自动续拉一页，顶部按钮常驻，在途时按钮禁用；
//   没有更早历史即停、按钮消失；请求没有进展不重试，按钮留作手动入口；
// - 连续页数封顶后不再自动续拉，按钮仍可手动；空列表同样判矮续拉。
// 环境（session-open-locate 惯例）：@happy-dom 全局注册 + 被测模块动态 import +
// createRoot/act 渲染 MessageList。happy-dom 无布局，clientHeight 以原型 getter 桩控
// （滚动容器返回设定值，未设定为 0 = 未测量不判矮）；分页状态经 messages store 写入。
import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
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

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MessageList } = await import("@/components/chat/message-list");
const { useMessagesStore } = await import("@/stores/messages");
const { MAX_AUTO_LOADS } = await import("@/components/chat/reach-top");

const SID = "test-short-auto";
const item = { key: "st1", kind: "streaming" as const };

/** 滚动容器的可视高度桩：其余元素恒 0 */
let viewportHeight = 0;
Object.defineProperty(HTMLElement.prototype, "clientHeight", {
  configurable: true,
  get(this: HTMLElement) {
    return this.getAttribute("data-testid") === "chat-scroll" ? viewportHeight : 0;
  },
});

function setPaging(hasMore: boolean, oldestId: string | null): void {
  useMessagesStore.setState((s) => ({
    bySession: {
      ...s.bySession,
      [SID]: { ...(s.bySession[SID] ?? {}), hasMore, oldestId } as never,
    },
  }));
}

describe("矮于视口续拉（MessageList）", () => {
  let host: HTMLElement | null = null;
  let root: ReturnType<typeof createRoot> | null = null;
  let onReachTop: ReturnType<typeof vi.fn<() => void>> | null = null;

  async function flushFrame(): Promise<void> {
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(r));
    });
  }

  async function render(opts: { syncing?: boolean; items?: Array<{ key: string; kind: "streaming" }> } = {}): Promise<void> {
    await act(async () => {
      root!.render(
        createElement(MessageList, {
          items: opts.items ?? [item],
          sessionId: SID,
          syncing: opts.syncing ?? false,
          onReachTop: onReachTop!,
        }),
      );
    });
    await flushFrame();
  }

  const button = (): HTMLButtonElement | null => host!.querySelector<HTMLButtonElement>('[data-testid="load-earlier"]');

  beforeEach(async () => {
    onReachTop = vi.fn<() => void>();
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    useMessagesStore.setState({ bySession: {}, followAnchors: {} });
    setPaging(true, "old-1");
  });

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    host?.remove();
    viewportHeight = 0;
    useMessagesStore.setState({ bySession: {}, followAnchors: {} });
  });

  test("未测量可视高度（无布局环境默认值）：不判矮，不续拉、无按钮", async () => {
    viewportHeight = 0;
    await render();
    expect(onReachTop!).not.toHaveBeenCalled();
    expect(button()).toBeNull();
  });

  test("矮于视口且还有更早历史：每个最旧条目自动续拉一页，按钮常驻；在途禁用；拉完即停", async () => {
    viewportHeight = 800;
    await render();
    expect(onReachTop!).toHaveBeenCalledTimes(1);
    expect(button()).not.toBeNull();
    expect(button()!.textContent).toContain("加载更早的消息");

    // 在途：不重复触发，按钮禁用
    await render({ syncing: true });
    expect(onReachTop!).toHaveBeenCalledTimes(1);
    expect(button()!.disabled).toBe(true);

    // 新页到达（最旧条目前移）且仍矮：再触发
    await act(async () => {
      setPaging(true, "old-2");
    });
    await render({ syncing: false });
    expect(onReachTop!).toHaveBeenCalledTimes(2);

    // 没有更早历史：停，按钮消失
    await act(async () => {
      setPaging(false, null);
    });
    await render();
    expect(onReachTop!).toHaveBeenCalledTimes(2);
    expect(button()).toBeNull();
  });

  test("请求没有进展（最旧条目不变）：不重试，按钮留作手动入口", async () => {
    viewportHeight = 800;
    await render({ syncing: true });
    expect(onReachTop!).not.toHaveBeenCalled();
    await render({ syncing: false });
    expect(onReachTop!).toHaveBeenCalledTimes(1);
    await render({ syncing: true });
    await render({ syncing: false });
    expect(onReachTop!).toHaveBeenCalledTimes(1);
    await act(async () => {
      button()!.click();
    });
    expect(onReachTop!).toHaveBeenCalledTimes(2);
  });

  test("连续页数封顶：超过 MAX_AUTO_LOADS 后不再自动续拉，按钮仍在", async () => {
    viewportHeight = 800;
    await render();
    for (let i = 2; i <= MAX_AUTO_LOADS + 2; i++) {
      await act(async () => {
        setPaging(true, `old-${i}`);
      });
      await flushFrame();
    }
    expect(onReachTop!).toHaveBeenCalledTimes(MAX_AUTO_LOADS);
    expect(button()).not.toBeNull();
  });

  test("空列表（首载窗口没有可渲染条目）同样判矮续拉", async () => {
    viewportHeight = 800;
    await render({ items: [] });
    expect(onReachTop!).toHaveBeenCalledTimes(1);
    expect(button()).not.toBeNull();
  });
});
