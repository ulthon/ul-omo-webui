// @ts-nocheck
// 2026-11-28 手机档输入框右上角「笔记」胶囊：胶囊只在小屏档（<sm）渲染、与 textarea 同容器
// （右上角悬浮位）；点胶囊 = 底部笔记页挂到 body（portal）、默认新建档且正文聚焦；页内完成 =
// 页卸载、输入框草稿不动。桌面档不渲染胶囊。
// 环境（composer-navigating-send-toast 同惯例）：@happy-dom + api 整模块 mock + createRoot
// 真实点击链；matchMedia 按断点开关返回（用例挂载前设定）。
import { describe, expect, test, vi, beforeEach } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}
let compact = true;
window.matchMedia = ((query: string) =>
  ({
    matches: compact && query.includes("max-width"),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;

/** 真实 ApiError 形状镜像（status/code/message）：composer 分流按 instanceof + 双字段 */
class MockApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const apiFns = new Map();
vi.mock("@/lib/api", () => ({
  api: new Proxy(
    {},
    {
      get(_t, key) {
        if (!apiFns.has(key)) apiFns.set(key, vi.fn(() => Promise.resolve({})));
        return apiFns.get(key);
      },
    },
  ),
  ApiError: MockApiError,
}));

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Composer } = await import("../composer");
const { useUiStore } = await import("@/stores/ui");
const { useSessionsStore } = await import("@/stores/sessions");
const { useMessagesStore } = await import("@/stores/messages");

const SID = "d-notes";
const PROJECT = "/p1";

/** 微任务链 flush（草稿回填；固定 sleep 禁用纪律） */
async function flush(times = 20) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function mountComposer(): () => void {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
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
  return () => act(() => root.unmount());
}

const q = (sel) => document.querySelector(sel);

beforeEach(() => {
  apiFns.clear();
  apiFns.set("getDraft", vi.fn(async () => ({ sessionId: SID, draft: { content: "待发草稿", updatedAt: "2026-11-15T00:00:00Z" } })));
  useSessionsStore.setState({
    byProject: { [PROJECT]: [{ id: SID, title: "会话", project: PROJECT, updatedAt: "2026-11-15T00:00:00Z", createdAt: "2026-11-15T00:00:00Z" }] },
    runStates: {},
    runStateAt: {},
    selectedId: SID,
  });
  useMessagesStore.setState({ bySession: {} });
  useUiStore.setState({ toasts: [], modelsLoaded: false });
  localStorage.clear();
});

describe("手机档输入框笔记胶囊", () => {
  test("小屏档：胶囊与 textarea 同容器；点开挂底部笔记页、正文聚焦；完成卸载页、输入框草稿不动", async () => {
    compact = true;
    const unmount = mountComposer();
    await act(async () => {
      await flush();
    });
    const capsuleWrap = q('[data-testid="composer-capsule"]');
    const btn = q('[data-testid="composer-notes-btn"]');
    expect(btn).not.toBeNull();
    expect(capsuleWrap.contains(btn)).toBe(true);
    expect(capsuleWrap.querySelector("textarea")).toBe(q('[data-testid="composer-input"]'));
    expect(q('[data-testid="composer-input"]').value).toBe("待发草稿");
    expect(q('[data-testid="notes-sheet"]')).toBeNull();

    await act(async () => {
      btn.click();
    });
    const sheet = q('[data-testid="notes-sheet"]');
    expect(sheet).not.toBeNull();
    expect(sheet.getAttribute("data-tab")).toBe("new");
    expect(q('[data-testid="note-content-input"]')).toBe(document.activeElement);

    await act(async () => {
      q('[data-testid="notes-sheet-done"]').click();
    });
    expect(q('[data-testid="notes-sheet"]')).toBeNull();
    expect(q('[data-testid="composer-input"]').value).toBe("待发草稿");
    unmount();
  });

  test("桌面档：不渲染胶囊", async () => {
    compact = false;
    const unmount = mountComposer();
    await act(async () => {
      await flush();
    });
    expect(q('[data-testid="composer-notes-btn"]')).toBeNull();
    unmount();
  });
});
