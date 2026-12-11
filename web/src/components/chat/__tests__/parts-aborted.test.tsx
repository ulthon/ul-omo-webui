// @ts-nocheck
// 中断行渲染（2026-12 压缩界面）：正文为空且 stopReason=aborted 的 assistant 条目
// （引擎压缩前掐断在途消息的落盘形态：单个空 text part、用量全零）此前落入
// 「N 个未支持内容块」兜底行。口径：
// - 定格 PartsView 收到 aborted 且无可见内容块 → 渲染「已中断」行（testid=aborted-line），
//   文案复用气泡头部的 chat.messageBubble.interrupted；
// - 有可见内容块的 aborted 消息照常渲染正文，不加尾标；
// - 未被中止的空正文仍走「N 个未支持内容块」兜底，口径不变；
// - EntryBubble 层同屏只留一个：头部中断徽标在显示时不传正文行，徽标缺席时正文行承接。
// 环境同 parts-error-part.test.tsx：@happy-dom 全局注册 + 被测模块动态 import。
import { afterEach, describe, expect, test } from "vitest";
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

const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { PartsView } = await import("../parts");
const { EntryBubble } = await import("../message-bubble");
const { useMessagesStore } = await import("@/stores/messages");

const SID = "qa-parts-aborted";
const ABORTED_TEXT = "已中断";

function renderParts(parts: unknown[] | undefined, aborted?: boolean): string {
  return renderToStaticMarkup(createElement(PartsView, { parts, sessionId: SID, live: false, aborted }));
}

function countAbortedText(html: string): number {
  return (html.match(new RegExp(ABORTED_TEXT, "g")) ?? []).length;
}

describe("PartsView 中断行", () => {
  test("空正文 + aborted → 「已中断」行，不再是未支持内容块", () => {
    const html = renderParts([{ type: "text", text: "" }], true);
    expect(html).toContain('data-testid="aborted-line"');
    expect(html).toContain(ABORTED_TEXT);
    expect(html).not.toContain("unsupported-count");
  });

  test("无内容块 + aborted → 「已中断」行；未中止时仍渲染为空", () => {
    expect(renderParts(undefined, true)).toContain('data-testid="aborted-line"');
    expect(renderParts([], true)).toContain('data-testid="aborted-line"');
    expect(renderParts(undefined)).toBe("");
    expect(renderParts([])).toBe("");
  });

  test("空正文 + 未中止 → 仍是「N 个未支持内容块」兜底，口径不变", () => {
    const html = renderParts([{ type: "text", text: "" }]);
    expect(html).toContain('data-testid="unsupported-count"');
    expect(html).not.toContain("aborted-line");
  });

  test("带正文 + aborted → 正文照常，不加中断行", () => {
    const html = renderParts([{ type: "text", text: "已经写出来的内容" }], true);
    expect(html).toContain("已经写出来的内容");
    expect(html).not.toContain("aborted-line");
  });
});

describe("EntryBubble 中断呈现同屏只留一个", () => {
  afterEach(() => {
    useMessagesStore.getState().clearSession(SID);
  });

  function abortedEntry() {
    return {
      type: "message",
      id: "a1",
      timestamp: "2026-12-07T13:34:00.000Z",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "" }],
        stopReason: "aborted",
        errorMessage: "This operation was aborted",
      },
    };
  }

  function renderEntry(interrupted: boolean): string {
    return renderToStaticMarkup(<EntryBubble sessionId={SID} entryId="a1" interrupted={interrupted} />);
  }

  test("落盘的中止消息：头部徽标缺席时正文行承接，全页只有一处「已中断」", () => {
    useMessagesStore.getState().appendEntries(SID, [abortedEntry()]);
    const html = renderEntry(false);
    expect(html).toContain('data-testid="aborted-line"');
    expect(html).not.toContain("unsupported-count");
    expect(countAbortedText(html)).toBe(1);
  });

  test("头部徽标在显示时正文行不渲染，避免同屏两个「已中断」", () => {
    useMessagesStore.getState().appendEntries(SID, [abortedEntry()]);
    const html = renderEntry(true);
    expect(html).not.toContain("aborted-line");
    expect(countAbortedText(html)).toBe(1);
  });
});
