// 发送方式两个入口（2026-11-28）：设置页「发送方式」分区（radio）与桌面发送钮旁下拉共用
// lib/send-mode 持久化——PUT /api/settings 落 kv composer.sendMode 成功后才同步 ui store；
// PUT 失败不半更新并推全局错误 toast。radix DropdownMenu 原语透传化（schedule-ui 同款）：
// Content 内联展开、Item 将 onSelect 映射为 onClick。组件级集成（happy-dom），api 层
// vi.spyOn 桩，无网络。
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/components/ui/dropdown-menu", () => {
  const Passthrough = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  const Trigger = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  const Item = ({
    onSelect,
    children,
    ...rest
  }: {
    onSelect?: () => void;
    children?: React.ReactNode;
  } & Record<string, unknown>) => (
    <div role="menuitem" onClick={onSelect} {...rest}>
      {children}
    </div>
  );
  return {
    DropdownMenu: Passthrough,
    DropdownMenuTrigger: Trigger,
    DropdownMenuContent: Passthrough,
    DropdownMenuItem: Item,
    DropdownMenuLabel: Passthrough,
    DropdownMenuSeparator: Passthrough,
  };
});

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Composer } = await import("@/components/composer/composer");
const { SendModeSection } = await import("@/components/settings/send-mode-section");
const { useSessionsStore } = await import("@/stores/sessions");
const { useUiStore } = await import("@/stores/ui");
const apiMod = await import("@/lib/api");

const PROJECT = "/p";
const SID = "qa-send-mode-entry";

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

async function mount(node: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(node);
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

async function click(el: Element): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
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

function putCalls(spy: ReturnType<typeof vi.spyOn>): Array<Record<string, string>> {
  return spy.mock.calls.map((c) => c[0] as Record<string, string>);
}

beforeEach(() => {
  seedProject();
  useUiStore.setState({ toast: null, globalNotifs: [], sendMode: "ctrl-enter" });
});

afterEach(() => {
  useUiStore.setState({ sendMode: "ctrl-enter", toast: null, globalNotifs: [] });
  vi.restoreAllMocks();
});

describe("设置页「发送方式」分区", () => {
  test("缺省勾选 ctrl-enter；点 enter 选项 PUT kv composer.sendMode=enter 并同步 store", async () => {
    const putSpy = vi.spyOn(apiMod.api, "putSettings").mockResolvedValue({ ok: true, settings: {} });
    const view = await mount(createElement(SendModeSection));
    try {
      const ctrl = view.container.querySelector<HTMLInputElement>('[data-testid="send-mode-radio-ctrl-enter"] input');
      const enter = view.container.querySelector<HTMLInputElement>('[data-testid="send-mode-radio-enter"] input');
      expect(ctrl?.checked).toBe(true);
      expect(enter?.checked).toBe(false);
      await click(enter!);
      await until(() => useUiStore.getState().sendMode === "enter");
      expect(putCalls(putSpy)).toEqual([{ "composer.sendMode": "enter" }]);
      expect(enter?.checked).toBe(true);
      expect(ctrl?.checked).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  test("PUT 失败：store 不半更新（仍 ctrl-enter）、勾选回弹、推全局错误 toast", async () => {
    vi.spyOn(apiMod.api, "putSettings").mockRejectedValue(new Error("network"));
    const view = await mount(createElement(SendModeSection));
    try {
      const enter = view.container.querySelector<HTMLInputElement>('[data-testid="send-mode-radio-enter"] input');
      await click(enter!);
      await until(() => useUiStore.getState().globalNotifs.length > 0);
      expect(useUiStore.getState().sendMode).toBe("ctrl-enter");
      expect(enter?.checked).toBe(false);
    } finally {
      await view.unmount();
    }
  });
});

describe("桌面发送钮旁下拉", () => {
  test("点选项 PUT kv 并同步 store；当前档位项带勾选标记随切换移动", async () => {
    const putSpy = vi.spyOn(apiMod.api, "putSettings").mockResolvedValue({ ok: true, settings: {} });
    const view = await mount(
      createElement(Composer, {
        sessionId: SID,
        queueAvailable: false,
        permissionLocked: false,
        hydrationLocked: false,
        onSent: () => {},
        onAborted: () => {},
      }),
    );
    try {
      const ctrlItem = view.container.querySelector('[data-testid="send-mode-option-ctrl-enter"]');
      const enterItem = view.container.querySelector('[data-testid="send-mode-option-enter"]');
      expect(ctrlItem).not.toBeNull();
      expect(enterItem).not.toBeNull();
      expect(ctrlItem!.querySelector("svg")).not.toBeNull();
      expect(enterItem!.querySelector("svg")).toBeNull();
      await click(enterItem!);
      await until(() => useUiStore.getState().sendMode === "enter");
      expect(putCalls(putSpy)).toEqual([{ "composer.sendMode": "enter" }]);
      expect(enterItem!.querySelector("svg")).not.toBeNull();
      expect(ctrlItem!.querySelector("svg")).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  test("PUT 失败：store 不变、勾选标记不动、推全局错误 toast", async () => {
    vi.spyOn(apiMod.api, "putSettings").mockRejectedValue(new Error("network"));
    const view = await mount(
      createElement(Composer, {
        sessionId: SID,
        queueAvailable: false,
        permissionLocked: false,
        hydrationLocked: false,
        onSent: () => {},
        onAborted: () => {},
      }),
    );
    try {
      const enterItem = view.container.querySelector('[data-testid="send-mode-option-enter"]')!;
      await click(enterItem);
      await until(() => useUiStore.getState().globalNotifs.length > 0);
      expect(useUiStore.getState().sendMode).toBe("ctrl-enter");
      expect(enterItem.querySelector("svg")).toBeNull();
    } finally {
      await view.unmount();
    }
  });
});
