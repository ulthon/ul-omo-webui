// @ts-nocheck
// 压缩进行行在消息列表中的呈现（2026-12 压缩界面，替代消息流顶部悬浮胶囊）：
// - 列表侧：压缩中时进行行是合并结果的最后一项（跟随锚点键为 __compacting、锚点下标
//   即末项），不压缩时末项仍是原条目，压缩结束后锚点离开进行行。happy-dom 无布局，
//   虚拟列表一行都不画（既有测试环境约束），故列表侧经跟随锚点与 to_anchor 埋点断言，
//   不断言行 DOM；
// - 组件侧（CompactingRow 单独渲染）：文案按触发原因区分；进度文字默认折叠三行，
//   点「展开进度」展开、再点收起；没有进度文字时不渲染进度区与展开钮；顶部胶囊
//   （testid=compacting-banner）在源码中已不存在。
// 环境（short-viewport-auto-load 惯例）：@happy-dom 全局注册 + 被测模块动态 import +
// createRoot/act 渲染。
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { readFileSync } from "node:fs";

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
const { MessageList, CompactingRow } = await import("@/components/chat/message-list");
const { COMPACTING_ROW_KEY } = await import("@/components/chat/message-items");
const { useMessagesStore } = await import("@/stores/messages");
const { diag } = await import("@/lib/diag");

const SID = "test-compacting-row";
const items = [{ key: "st1", kind: "streaming" as const }];
const SOURCE = readFileSync(new URL("../message-list.tsx", import.meta.url), "utf8");

let host: HTMLElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;
let infoSpy: ReturnType<typeof vi.spyOn> | null = null;

function setCompaction(compacting: boolean, reason: string | null, progress: string) {
  useMessagesStore.setState((s) => ({
    bySession: {
      ...s.bySession,
      [SID]: { ...(s.bySession[SID] ?? {}), compacting, compactionReason: reason, compactionProgress: progress },
    },
  }));
}

async function flushFrame(): Promise<void> {
  await act(async () => {
    await new Promise((r) => requestAnimationFrame(r));
  });
}

async function mount(element: unknown): Promise<void> {
  await act(async () => {
    root.render(element);
  });
  await flushFrame();
}

async function mountList(): Promise<void> {
  await mount(createElement(MessageList, { items, sessionId: SID, syncing: false, onReachTop: () => {} }));
}

function anchorKey(): string | null {
  return useMessagesStore.getState().followAnchors[SID] ?? null;
}

function toAnchorItems(): number | null {
  for (const call of infoSpy.mock.calls) {
    const [domain, name, fields] = call;
    if (domain === "scroll" && name === "to_anchor" && typeof fields?.items === "number") return fields.items;
  }
  return null;
}

beforeEach(async () => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  useMessagesStore.setState({ bySession: {}, followAnchors: {} });
  infoSpy = vi.spyOn(diag, "info").mockImplementation(() => {});
});

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  host?.remove();
  infoSpy.mockRestore();
  useMessagesStore.setState({ bySession: {}, followAnchors: {} });
});

describe("压缩进行行（列表侧）", () => {
  test("压缩中：进行行是列表最后一项（锚点键为 __compacting）", async () => {
    setCompaction(true, "overflow", "");
    await mountList();
    expect(anchorKey()).toBe(COMPACTING_ROW_KEY);
    expect(toAnchorItems()).toBe(items.length + 1);
  });

  test("不压缩：末项仍是原条目", async () => {
    setCompaction(false, null, "");
    await mountList();
    expect(anchorKey()).toBe("st1");
    expect(toAnchorItems()).toBe(items.length);
  });

  test("压缩结束后进行行离开列表：锚点回到原条目", async () => {
    setCompaction(true, "overflow", "");
    await mountList();
    expect(anchorKey()).toBe(COMPACTING_ROW_KEY);
    await act(async () => {
      setCompaction(false, null, "");
    });
    expect(anchorKey()).toBe("st1");
  });
});

describe("压缩进行行（CompactingRow）", () => {
  const row = (): HTMLElement | null => host.querySelector<HTMLElement>('[data-testid="compacting-row"]');
  const progressBox = (): HTMLElement | null => row()?.querySelector("[data-progress]") ?? null;
  const toggle = (): HTMLButtonElement | null => row()?.querySelector("button[aria-expanded]") ?? null;

  test("文案按原因区分；缺席与未知原因走通用文案", async () => {
    const cases: Array<[string | null, string]> = [
      ["overflow", "上下文已超出上限，正在压缩…"],
      ["threshold", "上下文接近上限，自动压缩中…"],
      ["pre_prompt", "下一条消息前先压缩上下文…"],
      ["manual", "正在压缩上下文…"],
      ["extension", "正在压缩上下文…"],
      [null, "正在压缩上下文…"],
      ["something-new", "正在压缩上下文…"],
    ];
    for (const [reason, text] of cases) {
      await mount(createElement(CompactingRow, { reason, progress: "" }));
      expect(row().textContent).toContain(text);
    }
  });

  test("没有进度文字时不渲染进度区与展开钮", async () => {
    await mount(createElement(CompactingRow, { reason: "overflow", progress: "" }));
    expect(progressBox()).toBeNull();
    expect(toggle()).toBeNull();
  });

  test("进度文字：默认折叠三行，点开展开、再点收起", async () => {
    const long = "第一行\n第二行\n第三行\n第四行\n第五行";
    await mount(createElement(CompactingRow, { reason: "extension", progress: long }));
    expect(progressBox().textContent).toBe(long);
    expect(progressBox().className).toContain("line-clamp-3");
    expect(toggle().textContent).toContain("展开进度");

    await act(async () => {
      toggle().click();
    });
    expect(progressBox().className).not.toContain("line-clamp-3");
    expect(toggle().textContent).toContain("收起进度");

    await act(async () => {
      toggle().click();
    });
    expect(progressBox().className).toContain("line-clamp-3");
    expect(toggle().textContent).toContain("展开进度");
  });

  test("顶部悬浮胶囊已从消息列表移除", () => {
    expect(SOURCE).not.toContain('data-testid="compacting-banner"');
  });
});
