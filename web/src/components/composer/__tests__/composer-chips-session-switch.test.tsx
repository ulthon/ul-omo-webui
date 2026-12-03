// 切会话不丢文件 chip（2026-12-03）：ChatView 以 key={sessionId} 整体重挂 Composer，组件
// 自有的 chip 状态随卸载丢——在途上传完成后也只能写回已销毁的组件。chip 改走
// composer-chips store 按会话分槽后：卸载/重挂回到同一会话的槽、在途上传在卸载期间
// 落定也能写回该会话、别的会话看不到。
// 环境（composer-navigating-send-toast 同惯例）：@happy-dom + api 整模块 mock，
// createRoot 挂真实 Composer；等待一律按可观察状态轮询微任务，不用固定 sleep。
import { describe, expect, test, vi, beforeEach } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}
window.matchMedia = ((query: string) =>
  ({
    matches: false, // 桌面档
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;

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
  ApiError: class MockApiError extends Error {},
}));

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Composer } = await import("../composer");
const { useComposerChipsStore } = await import("@/stores/composer-chips");
const { useSessionsStore } = await import("@/stores/sessions");
const { useMessagesStore } = await import("@/stores/messages");
const { useUiStore } = await import("@/stores/ui");

const A = "sess-a";
const B = "sess-b";

async function flushMicrotasks(times = 20) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

/** 按可观察状态等待（微任务链有界轮询；超时即失败，不靠时间碰运气） */
async function until(pred: () => boolean, label: string) {
  for (let i = 0; i < 200; i++) {
    if (pred()) return;
    await act(async () => {
      await flushMicrotasks(5);
    });
  }
  throw new Error(`等待超时：${label}`);
}

function mount(sessionId: string): () => void {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => {
    root.render(
      createElement(Composer, {
        sessionId,
        queueAvailable: false,
        permissionLocked: false,
        hydrationLocked: false,
        onSent: () => {},
        onAborted: () => {},
      }),
    );
  });
  // 卸载走异步 act（React 19 的 root.unmount 在同步 act 内不清容器，切走场景要等 DOM 真正移除）
  return async () => {
    await act(async () => {
      root.unmount();
      await flushMicrotasks();
    });
  };
}

/** 粘贴一个非图片文件（happy-dom 的 ClipboardEvent 不带可写 clipboardData，手工定义属性） */
function pasteFile(name: string) {
  const input = document.querySelector('[data-testid="composer-input"]') as HTMLElement;
  const ev = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "clipboardData", { value: { files: [new File(["hello"], name, { type: "text/plain" })], getData: () => "" } });
  act(() => {
    input.dispatchEvent(ev);
  });
}

const chipCount = () => document.querySelectorAll('[data-testid="file-attachment-chip"]').length;
const chipStage = () => document.querySelector('[data-testid="file-attachment-chip"]')?.getAttribute("data-stage") ?? null;

beforeEach(() => {
  apiFns.clear();
  apiFns.set("getDraft", vi.fn(async (sid: string) => ({ sessionId: sid, draft: { content: "", updatedAt: "2026-12-03T00:00:00Z" } })));
  apiFns.set("removeAttachment", vi.fn(async () => ({ ok: true })));
  useComposerChipsStore.setState({ bySession: {} });
  useSessionsStore.setState({ byProject: {}, runStates: {}, runStateAt: {}, selectedId: A });
  useMessagesStore.setState({ bySession: {} });
  useUiStore.setState({ toasts: [], modelsLoaded: false });
  localStorage.clear();
  document.body.innerHTML = ""; // 跨用例隔离：上例残留的宿主节点不计入本例的 DOM 断言
});

describe("切会话不丢文件 chip", () => {
  test("就绪 chip：卸载（切走）→ 别的会话看不到 → 重挂（切回）仍在且就绪；移除走 DELETE 且槽清空", async () => {
    apiFns.set("postBinaryAttachment", vi.fn(async () => ({ path: "/data/attachments/p/upload-1.txt", name: "a.txt", bytes: 5 })));
    const unA = mount(A);
    await until(() => document.querySelector('[data-testid="composer-input"]') !== null, "输入框");
    pasteFile("a.txt");
    await until(() => chipStage() === "ready", "chip 就绪");
    await unA();
    expect(chipCount()).toBe(0);

    const unB = mount(B);
    await until(() => document.querySelector('[data-testid="composer-input"]') !== null, "B 输入框");
    expect(chipCount()).toBe(0);
    await unB();

    const unA2 = mount(A);
    await until(() => chipStage() === "ready", "切回后 chip 仍就绪");
    expect(chipCount()).toBe(1);
    expect(document.querySelector('[data-testid="file-attachment-chip"] span')?.getAttribute("title")).toBe("/data/attachments/p/upload-1.txt");
    act(() => {
      (document.querySelector('[data-testid="file-attachment-remove"]') as HTMLElement).click();
    });
    expect(apiFns.get("removeAttachment")).toHaveBeenCalledWith(A, "/data/attachments/p/upload-1.txt");
    expect(chipCount()).toBe(0);
    expect(useComposerChipsStore.getState().slot(A).fileChips).toEqual([]);
    await unA2();
  });

  test("在途上传：切走期间 POST 完成 → 落定写回原会话的槽 → 切回即就绪，无孤儿删除", async () => {
    let resolveUpload!: (v: { path: string; name: string; bytes: number }) => void;
    apiFns.set("postBinaryAttachment", vi.fn(() => new Promise((r) => (resolveUpload = r))));
    const unA = mount(A);
    await until(() => document.querySelector('[data-testid="composer-input"]') !== null, "输入框");
    pasteFile("a.txt");
    await until(() => chipStage() === "uploading", "chip 上传中");
    expect(apiFns.get("postBinaryAttachment")).toHaveBeenCalledTimes(1);
    await unA(); // 切走：组件卸载，POST 仍在途
    expect(chipCount()).toBe(0);
    expect(useComposerChipsStore.getState().slot(A).fileChips).toHaveLength(1);

    await act(async () => {
      resolveUpload({ path: "/data/attachments/p/upload-2.txt", name: "a.txt", bytes: 5 });
      await flushMicrotasks();
    });
    expect(useComposerChipsStore.getState().slot(A).fileChips[0]).toMatchObject({ stage: "ready", path: "/data/attachments/p/upload-2.txt" });
    expect(apiFns.get("removeAttachment")).not.toHaveBeenCalled();

    const unA2 = mount(A);
    await until(() => chipStage() === "ready", "切回后 chip 就绪");
    expect(chipCount()).toBe(1);
    await unA2();
  });

  test("在途上传：切回后先移除 chip，迟到的落定按孤儿 DELETE 服务端文件", async () => {
    let resolveUpload!: (v: { path: string; name: string; bytes: number }) => void;
    apiFns.set("postBinaryAttachment", vi.fn(() => new Promise((r) => (resolveUpload = r))));
    const unA = mount(A);
    await until(() => document.querySelector('[data-testid="composer-input"]') !== null, "输入框");
    pasteFile("a.txt");
    await until(() => chipStage() === "uploading", "chip 上传中");
    await unA();
    const unA2 = mount(A);
    await until(() => chipStage() === "uploading", "切回后仍上传中");
    act(() => {
      (document.querySelector('[data-testid="file-attachment-remove"]') as HTMLElement).click();
    });
    expect(chipCount()).toBe(0);
    await act(async () => {
      resolveUpload({ path: "/data/attachments/p/upload-3.txt", name: "a.txt", bytes: 5 });
      await flushMicrotasks();
    });
    expect(apiFns.get("removeAttachment")).toHaveBeenCalledWith(A, "/data/attachments/p/upload-3.txt");
    expect(useComposerChipsStore.getState().slot(A).fileChips).toEqual([]);
    await unA2();
  });
});
