// 输入框 chip 草稿（2026-12-03）：就绪 chip 同步服务端、挂载回填与对账。
// 纯函数面：内容等价判定（忽略 id）、回填合并（按路径 / data 去重 + 重新发号）。
// 组件面（@happy-dom + api 整模块 mock，挂真实 Composer）：回填后 chip 在 DOM 且不回写；
// 本地有、服务端无记录 → 挂载即整份写入；卸载 flush 只带就绪态（上传中的不入快照）。
import { describe, expect, test, vi, beforeEach } from "vitest";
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
const { mergeRestoredComposerChips, sameComposerChips } = await import("../use-composer-chips-draft");

const A = "sess-a";
const IMG = { id: "img-1", data: "AA==", mimeType: "image/png" };
const FILE = { id: "file-1", name: "a.txt", bytes: 5, path: "/p/upload-1.txt" };
const FILE2 = { id: "file-2", name: "b.txt", bytes: 7, path: "/p/upload-2.txt" };
const noId = ({ id: _id, ...rest }: { id: string }) => rest;

async function flushMicrotasks(times = 20) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

async function until(pred: () => boolean, label: string) {
  for (let i = 0; i < 200; i++) {
    if (pred()) return;
    await act(async () => {
      await flushMicrotasks(5);
    });
  }
  throw new Error(`等待超时：${label}`);
}

function mount(sessionId: string) {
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
  return async () => {
    await act(async () => {
      root.unmount();
      await flushMicrotasks();
    });
  };
}

function pasteFile(name: string) {
  const input = document.querySelector('[data-testid="composer-input"]') as HTMLElement;
  const ev = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "clipboardData", { value: { files: [new File(["hello"], name, { type: "text/plain" })], getData: () => "" } });
  act(() => {
    input.dispatchEvent(ev);
  });
}

const chipPaths = () => [...document.querySelectorAll('[data-testid="file-attachment-chip"] span')].map((s) => s.getAttribute("title"));
/** 快照里 id 只是前端列表 key（发号器跨用例递增），断言载荷时剔除 */
const withoutIds = (s: { images: Array<{ id: string }>; attachments: Array<{ id: string }>; fileChips: Array<{ id: string }> }) => ({
  images: s.images.map(({ id: _i, ...r }) => r),
  attachments: s.attachments.map(({ id: _i, ...r }) => r),
  fileChips: s.fileChips.map(({ id: _i, ...r }) => r),
});
const imageCount = () => document.querySelectorAll('[data-testid="image-thumb"]').length;
const put = () => apiFns.get("putComposerChips") as ReturnType<typeof vi.fn>;

beforeEach(() => {
  apiFns.clear();
  apiFns.set("getDraft", vi.fn(async (sid: string) => ({ sessionId: sid, draft: { content: "", updatedAt: "2026-12-03T00:00:00Z" } })));
  apiFns.set("removeAttachment", vi.fn(async () => ({ ok: true })));
  apiFns.set("getComposerChips", vi.fn(async (sid: string) => ({ sessionId: sid, chips: null })));
  apiFns.set("putComposerChips", vi.fn(async () => ({ ok: true })));
  useComposerChipsStore.setState({ bySession: {} });
  useSessionsStore.setState({ byProject: {}, runStates: {}, runStateAt: {}, selectedId: A });
  useMessagesStore.setState({ bySession: {} });
  useUiStore.setState({ toasts: [], modelsLoaded: false });
  localStorage.clear();
  document.body.innerHTML = "";
});

describe("纯函数", () => {
  test("sameComposerChips 忽略 id 与 updatedAt，按 data / 路径多重集比较", () => {
    const base = { images: [IMG], attachments: [], fileChips: [FILE] };
    expect(sameComposerChips(base, { images: [{ ...IMG, id: "img-99" }], attachments: [], fileChips: [{ ...FILE, id: "file-99" }], updatedAt: "x" })).toBe(true);
    expect(sameComposerChips(base, { images: [], attachments: [], fileChips: [FILE] })).toBe(false);
    expect(sameComposerChips(base, { images: [IMG, IMG], attachments: [], fileChips: [FILE] })).toBe(false);
    expect(sameComposerChips(base, { images: [IMG], attachments: [], fileChips: [FILE, FILE2] })).toBe(false);
  });

  test("mergeRestoredComposerChips：路径 / data 已在槽内的不重复入列，回填条目重新发号", () => {
    useComposerChipsStore.getState().patch(A, {
      images: [{ ...IMG, id: "img-existing" }],
      fileChips: [{ id: "file-existing", name: FILE.name, bytes: FILE.bytes, path: FILE.path, stage: "ready", error: "" }],
    });
    const merged = mergeRestoredComposerChips(A, { images: [IMG], attachments: [{ id: "att-1", name: "p.txt", path: "/p/paste-1.txt", content: "c", bytes: 1 }], fileChips: [FILE, FILE2] });
    expect(merged).toBe(true);
    const slot = useComposerChipsStore.getState().slot(A);
    expect(slot.images).toHaveLength(1);
    expect(slot.fileChips.map((f) => f.path)).toEqual([FILE.path, FILE2.path]);
    expect(slot.attachments).toHaveLength(1);
    expect(slot.attachments[0]).toMatchObject({ stage: "ready", path: "/p/paste-1.txt" });
    expect(slot.fileChips[1].id).not.toBe(slot.fileChips[0].id); // 回填条目经发号器，列表内 id 唯一
    expect(/^file-\d+$/.test(slot.fileChips[1].id)).toBe(true);
    expect(mergeRestoredComposerChips(A, { images: [IMG], attachments: [], fileChips: [FILE, FILE2] })).toBe(false); // 全部已存在
  });
});

describe("组件接线", () => {
  test("挂载回填：服务端快照里的图片与文件 chip 出现在输入框，内容一致不回写", async () => {
    apiFns.set("getComposerChips", vi.fn(async (sid: string) => ({ sessionId: sid, chips: { images: [IMG], attachments: [], fileChips: [FILE], updatedAt: "2026-12-03T00:00:00Z" } })));
    const un = mount(A);
    await until(() => chipPaths().includes(FILE.path) && imageCount() === 1, "回填渲染");
    await act(async () => {
      await flushMicrotasks(50);
    });
    expect(put()).not.toHaveBeenCalled();
    await un();
    expect(put()).not.toHaveBeenCalled();
  });

  test("挂载对账：本地槽有就绪 chip 而服务端无记录 → 立即整份写入", async () => {
    useComposerChipsStore.getState().patch(A, { fileChips: [{ ...FILE2, stage: "ready", error: "" }] });
    const un = mount(A);
    await until(() => put().mock.calls.length > 0, "写入");
    expect(put().mock.calls[0][0]).toBe(A);
    expect(withoutIds(put().mock.calls[0][1])).toEqual({ images: [], attachments: [], fileChips: [noId(FILE2)] });
    await un();
  });

  test("卸载 flush：只带就绪态，上传中的文件 chip 不入快照", async () => {
    apiFns.set(
      "postBinaryAttachment",
      vi.fn()
        .mockImplementationOnce(() => Promise.resolve({ path: FILE.path, name: FILE.name, bytes: 5 }))
        .mockImplementationOnce(() => new Promise(() => {})),
    );
    const un = mount(A);
    await until(() => document.querySelector('[data-testid="composer-input"]') !== null, "输入框");
    pasteFile("a.txt");
    pasteFile("b.txt");
    await until(() => chipPaths().includes(FILE.path), "第一个就绪");
    expect(put()).not.toHaveBeenCalled(); // 1s 防抖未到
    await un(); // 卸载 → 在途变更立即直发
    expect(put()).toHaveBeenCalledTimes(1);
    expect(put().mock.calls[0][0]).toBe(A);
    expect(withoutIds(put().mock.calls[0][1])).toEqual({ images: [], attachments: [], fileChips: [noId(FILE)] });
  });

  test("回填与去重：槽里已有的 chip（切回重挂）不被服务端快照翻倍", async () => {
    apiFns.set("getComposerChips", vi.fn(async (sid: string) => ({ sessionId: sid, chips: { images: [IMG], attachments: [], fileChips: [FILE] } })));
    useComposerChipsStore.getState().patch(A, { fileChips: [{ ...FILE, stage: "ready", error: "" }] });
    const un = mount(A);
    await until(() => imageCount() === 1, "图片回填");
    await act(async () => {
      await flushMicrotasks(20);
    });
    expect(chipPaths().filter((p) => p === FILE.path)).toHaveLength(1);
    expect(put()).not.toHaveBeenCalled(); // 合并后与服务端一致，不回写
    await un();
  });
});
