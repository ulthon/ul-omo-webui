// 发送方式（2026-11-28）：meta_kv composer.sendMode 二档，缺省 ctrl-enter（回车不发）。
// 1) 纯逻辑：isSendKey 矩阵 / parseSendMode 回退 / 键位标签随档位 / 注册表静态视图 = 缺省档；
// 2) composer 真交互（composer-slash-enter 同款 harness，api 层 vi.spyOn 桩，无网络）：
//    dispatchEvent 返回 false = 按键已被 preventDefault（发送路径吃掉），true = 放行给浏览器换行；
//    缺省档回车放行、Ctrl/⌘+Enter 发送；enter 档回车发、Shift+Enter 放行；手机档（matchMedia 桩）
//    Ctrl+Enter 也放行、无下拉触发钮、占位不拼发送提示；桌面占位与发送钮提示随档位（与 zh 词条相等）；
// 3) 帮助面板：输入区分组发送/换行两条键位徽标随档位出。
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Composer } = await import("@/components/composer/composer");
const { ShortcutsDialog } = await import("@/components/layout/shortcuts-dialog");
const { useSessionsStore } = await import("@/stores/sessions");
const { useMessagesStore } = await import("@/stores/messages");
const { useUiStore, parseSendMode, SEND_MODE_KV } = await import("@/stores/ui");
const { isSendKey, sendKeyLabels, newlineKeyLabels, shortcutGroups, SHORTCUT_GROUPS } = await import("@/lib/shortcuts");
const { zh } = await import("@/i18n/zh");
const apiMod = await import("@/lib/api");

const PROJECT = "/p";
const SID = "qa-send-mode";
const SHEET_QUERY = "(max-width: 639.98px)";
const REAL_MATCH_MEDIA = window.matchMedia.bind(window);

function resolveMessage(catalog: Record<string, unknown>, key: string): string {
  let node: unknown = catalog;
  for (const part of key.split(".")) {
    if (node === null || typeof node !== "object") throw new Error(`词条键缺失：${key}`);
    node = (node as Record<string, unknown>)[part];
  }
  if (typeof node !== "string") throw new Error(`词条键非字符串：${key}`);
  return node;
}

function seedProject(): void {
  useSessionsStore.setState({
    byProject: {
      [PROJECT]: [
        {
          id: SID,
          path: `/store/sessions/${SID}.jsonl`,
          project: PROJECT,
          title: SID,
          name: null,
          renamedTitle: null,
          parentSessionPath: null,
          created: "2026-01-01T00:00:00.000Z",
          modified: "2026-01-01T00:00:00.000Z",
          messageCount: 0,
          firstMessage: "",
          pinned: false,
          archivedAt: null,
          unreadCount: 0,
          lastRead: null,
          active: false,
        },
      ],
    },
    selectedId: SID,
    allMode: false,
  });
}

function stubMatchMedia(compact: boolean): void {
  window.matchMedia = ((query: string) =>
    ({
      matches: compact && query === SHEET_QUERY,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
}

async function renderLive() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(Composer, {
        sessionId: SID,
        queueAvailable: false,
        permissionLocked: false,
        hydrationLocked: false,
        onSent: () => {},
        onAborted: () => {},
      }),
    );
  });
  return {
    container,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

async function typeText(textarea: HTMLTextAreaElement, value: string): Promise<void> {
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** 有界等待真实状态变化（50×0ms 上限，超时即失败不掩不测） */
async function until(cond: () => boolean): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 50 && !cond(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
  expect(cond()).toBe(true);
}

/** 负向断言前置：刷若干轮事件循环（正向路径已证明一轮内到达 api.prompt），再断言未调用 */
async function settle(ticks = 5): Promise<void> {
  await act(async () => {
    for (let i = 0; i < ticks; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  });
}

async function pressEnter(textarea: HTMLTextAreaElement, init: KeyboardEventInit = {}): Promise<boolean> {
  let notPrevented = true;
  await act(async () => {
    notPrevented = textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
    await Promise.resolve();
  });
  return notPrevented;
}

function mockPrompt() {
  return vi.spyOn(apiMod.api, "prompt").mockResolvedValue({
    disposition: "sent",
  } as unknown as Awaited<ReturnType<typeof apiMod.api.prompt>>);
}

function promptText(spy: ReturnType<typeof vi.spyOn>): string {
  return (spy.mock.calls[0]?.[1] as { text: string } | undefined)?.text ?? "";
}

function input(container: HTMLElement): HTMLTextAreaElement {
  const textarea = container.querySelector<HTMLTextAreaElement>('textarea[data-testid="composer-input"]');
  expect(textarea).not.toBeNull();
  return textarea!;
}

beforeEach(() => {
  useMessagesStore.setState({ bySession: {} });
  useUiStore.setState({ toast: null, sendMode: "ctrl-enter" });
  seedProject();
});

afterEach(() => {
  window.matchMedia = REAL_MATCH_MEDIA;
  useUiStore.setState({ sendMode: "ctrl-enter", toast: null });
  vi.restoreAllMocks();
});

describe("isSendKey 矩阵", () => {
  const ev = (init: Partial<KeyboardEventInit>) => ({ key: "Enter", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...init });

  test("缺省 ctrl-enter：仅 Ctrl/⌘+Enter 发；回车、Shift+Enter、带 Alt 的 Ctrl+Enter、非 Enter 键不发", () => {
    expect(isSendKey(ev({ ctrlKey: true }), "ctrl-enter")).toBe(true);
    expect(isSendKey(ev({ metaKey: true }), "ctrl-enter")).toBe(true);
    expect(isSendKey(ev({ ctrlKey: true, shiftKey: true }), "ctrl-enter")).toBe(true);
    expect(isSendKey(ev({}), "ctrl-enter")).toBe(false);
    expect(isSendKey(ev({ shiftKey: true }), "ctrl-enter")).toBe(false);
    expect(isSendKey(ev({ ctrlKey: true, altKey: true }), "ctrl-enter")).toBe(false);
    expect(isSendKey(ev({ ctrlKey: true, key: "a" }), "ctrl-enter")).toBe(false);
  });

  test("enter 档：回车发、Ctrl/⌘+Enter 也发、Shift+Enter 不发", () => {
    expect(isSendKey(ev({}), "enter")).toBe(true);
    expect(isSendKey(ev({ ctrlKey: true }), "enter")).toBe(true);
    expect(isSendKey(ev({ metaKey: true }), "enter")).toBe(true);
    expect(isSendKey(ev({ shiftKey: true }), "enter")).toBe(false);
  });
});

describe("kv 解析与键位标签", () => {
  test("parseSendMode：仅精确 \"enter\" 为回车发送，缺失/空串/其他值回退 ctrl-enter", () => {
    expect(SEND_MODE_KV).toBe("composer.sendMode");
    expect(parseSendMode("enter")).toBe("enter");
    expect(parseSendMode("ctrl-enter")).toBe("ctrl-enter");
    expect(parseSendMode(undefined)).toBe("ctrl-enter");
    expect(parseSendMode(null)).toBe("ctrl-enter");
    expect(parseSendMode("")).toBe("ctrl-enter");
    expect(parseSendMode("Enter")).toBe("ctrl-enter");
  });

  test("键位标签随档位；注册表静态视图 = 缺省档；enter 档只换输入区分组两条键位，其余分组不变", () => {
    expect(sendKeyLabels("ctrl-enter")).toEqual(["Ctrl+Enter", "⌘Enter"]);
    expect(newlineKeyLabels("ctrl-enter")).toEqual(["Enter", "Shift+Enter"]);
    expect(sendKeyLabels("enter")).toEqual(["Enter"]);
    expect(newlineKeyLabels("enter")).toEqual(["Shift+Enter"]);
    expect(SHORTCUT_GROUPS).toEqual(shortcutGroups("ctrl-enter"));
    const enter = shortcutGroups("enter");
    expect(enter.map((g) => g.id)).toEqual(SHORTCUT_GROUPS.map((g) => g.id));
    const composerEnter = enter.find((g) => g.id === "composer")!;
    expect(composerEnter.entries.find((e) => e.id === "send")!.keys).toEqual(["Enter"]);
    expect(composerEnter.entries.find((e) => e.id === "newline")!.keys).toEqual(["Shift+Enter"]);
    expect(enter.filter((g) => g.id !== "composer")).toEqual(SHORTCUT_GROUPS.filter((g) => g.id !== "composer"));
  });
});

describe("composer 发送判定随档位", () => {
  test("缺省 ctrl-enter：回车放行（不发送），Ctrl+Enter 与 ⌘+Enter 发送", async () => {
    const promptSpy = mockPrompt();
    const view = await renderLive();
    try {
      const textarea = input(view.container);
      await typeText(textarea, "你好");
      expect(await pressEnter(textarea)).toBe(true);
      await settle();
      expect(promptSpy).not.toHaveBeenCalled();
      expect(await pressEnter(textarea, { ctrlKey: true })).toBe(false);
      await until(() => promptSpy.mock.calls.length === 1);
      expect(promptText(promptSpy)).toBe("你好");
      // 首发后输入已清空（clearInputs）：⌘+Enter 发送前重新输入，否则走空文本早退
      await typeText(textarea, "再来");
      expect(await pressEnter(textarea, { metaKey: true })).toBe(false);
      await until(() => promptSpy.mock.calls.length === 2);
      expect((promptSpy.mock.calls[1]?.[1] as { text: string }).text).toBe("再来");
    } finally {
      await view.unmount();
    }
  });

  test("enter 档：回车发送，Shift+Enter 放行（不发送）", async () => {
    const promptSpy = mockPrompt();
    useUiStore.setState({ sendMode: "enter" });
    const view = await renderLive();
    try {
      const textarea = input(view.container);
      await typeText(textarea, "你好");
      expect(await pressEnter(textarea, { shiftKey: true })).toBe(true);
      await settle();
      expect(promptSpy).not.toHaveBeenCalled();
      expect(await pressEnter(textarea)).toBe(false);
      await until(() => promptSpy.mock.calls.length === 1);
      expect(promptText(promptSpy)).toBe("你好");
    } finally {
      await view.unmount();
    }
  });

  test("手机档（<640）：Ctrl+Enter 也放行不发送、无发送方式下拉触发钮、占位不拼发送提示", async () => {
    const promptSpy = mockPrompt();
    stubMatchMedia(true);
    const view = await renderLive();
    try {
      const textarea = input(view.container);
      await typeText(textarea, "你好");
      expect(await pressEnter(textarea, { ctrlKey: true })).toBe(true);
      await settle();
      expect(promptSpy).not.toHaveBeenCalled();
      expect(view.container.querySelector('[data-testid="send-mode-trigger"]')).toBeNull();
      expect(textarea.placeholder).toBe(resolveMessage(zh as unknown as Record<string, unknown>, "composer.placeholderTeachMobile"));
    } finally {
      await view.unmount();
    }
  });

  test("桌面占位提示与发送钮 title 随档位（与 zh 词条相等）", async () => {
    mockPrompt();
    const view = await renderLive();
    try {
      const textarea = input(view.container);
      const teach = resolveMessage(zh as unknown as Record<string, unknown>, "composer.placeholderTeach");
      const ctrlHint = resolveMessage(zh as unknown as Record<string, unknown>, "composer.sendHintCtrlEnter");
      const enterHint = resolveMessage(zh as unknown as Record<string, unknown>, "composer.sendHintEnter");
      const sendTitle = resolveMessage(zh as unknown as Record<string, unknown>, "composer.sendTitle");
      const sendBtn = view.container.querySelector<HTMLButtonElement>('button[data-testid="send-btn"]');
      expect(sendBtn).not.toBeNull();
      expect(textarea.placeholder).toBe(`${teach} · ${ctrlHint}`);
      expect(sendBtn!.title).toBe(sendTitle.replace("{keys}", "Ctrl+Enter / ⌘Enter"));
      expect(view.container.querySelector('[data-testid="send-mode-trigger"]')).not.toBeNull();
      await act(async () => {
        useUiStore.setState({ sendMode: "enter" });
      });
      expect(textarea.placeholder).toBe(`${teach} · ${enterHint}`);
      expect(sendBtn!.title).toBe(sendTitle.replace("{keys}", "Enter"));
    } finally {
      await view.unmount();
    }
  });
});

describe("帮助面板键位随档位", () => {
  function StoreBoundDialog() {
    const open = useUiStore((s) => s.shortcutsHelpOpen);
    return createElement(ShortcutsDialog, {
      open,
      onOpenChange: (next: boolean) => useUiStore.getState().setShortcutsHelpOpen(next),
    });
  }

  test("缺省档发送条目出 Ctrl+Enter/⌘Enter、换行条目出 Enter+Shift+Enter；切 enter 档后发送只剩 Enter、换行只剩 Shift+Enter", async () => {
    useUiStore.setState({ shortcutsHelpOpen: true, sendMode: "ctrl-enter" });
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(createElement(StoreBoundDialog));
    });
    try {
      const entryText = (id: string) =>
        document.querySelector(`[data-testid="shortcut-entry-${id}"]`)?.textContent ?? "";
      expect(entryText("send")).toContain("Ctrl+Enter");
      expect(entryText("send")).toContain("⌘Enter");
      expect(entryText("newline")).toContain("Enter");
      expect(entryText("newline")).toContain("Shift+Enter");
      await act(async () => {
        useUiStore.setState({ sendMode: "enter" });
      });
      expect(entryText("send")).not.toContain("Ctrl");
      expect(entryText("send")).toContain("Enter");
      expect(entryText("newline")).not.toContain("Ctrl");
      expect(entryText("newline")).toContain("Shift+Enter");
      expect(entryText("newline").endsWith("Shift+Enter")).toBe(true);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      useUiStore.setState({ shortcutsHelpOpen: false });
    }
  });
});
