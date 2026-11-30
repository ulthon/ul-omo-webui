// @ts-nocheck
// 建会话锁（2026-11-29，store 按项目）：侧栏分组 "+" 与工具条"新建会话"、添加项目后的自动
// 开启共用一把锁——正在建的项目按钮禁用转圈、分组置顶"正在创建会话…"占位行（空分组取代
// 空态），再点不触发第二次创建；成功或最终失败释放。happy-dom + react-dom/client 真实点击。
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const apiFns = new Map();
vi.mock("@/lib/api", () => ({
  api: new Proxy(
    {},
    {
      get(_t, key) {
        if (!apiFns.has(key)) apiFns.set(key, vi.fn(() => Promise.resolve({ global: [], project: [], projects: [], sessions: [], items: [], list: [] })));
        return apiFns.get(key);
      },
    },
  ),
  ApiError: class ApiError extends Error {},
}));
vi.mock("@/lib/bootstrap", () => ({ loadProjectModels: vi.fn(() => Promise.resolve({})) }));

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("@/lib/api");
const { SessionList } = await import("@/components/session-list/session-list");
const { createSessionInProject } = await import("@/components/session-list/create-session");
const { useUiStore } = await import("@/stores/ui");
const { useSessionsStore } = await import("@/stores/sessions");

const ROW = {
  id: "s0",
  path: "/tmp/p/s0.jsonl",
  project: "/tmp/p",
  title: "s0",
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
};

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const receipt = (id: string) => ({ session: { id, sessionPath: `/tmp/p/${id}.jsonl`, durable: false } });

beforeEach(() => {
  apiFns.clear();
  useUiStore.setState({ projects: [{ projectPath: "/tmp/p", preferredModel: null }], drawerOpen: true });
  useSessionsStore.setState({
    byProject: { "/tmp/p": [] },
    selectedId: null,
    archived: "false",
    loading: false,
    creatingSessions: {},
    aliasIds: {},
    pendingIds: {},
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

async function mount(): Promise<void> {
  await act(async () => {
    root.render(createElement(SessionList));
    await flush();
    await flush();
  });
}
const q = (sel: string) => container.querySelector(sel);
const PLACEHOLDER = '[data-testid="group-creating-/tmp/p"]';
const lock = () => useSessionsStore.getState().creatingSessions["/tmp/p"];

describe("建会话锁（store 按项目）", () => {
  test("分组 \"+\"：点击后禁用转圈 + 占位行取代空态；再点不重复创建；建完占位行消失、新会话选中", async () => {
    const d = deferred();
    api.createSession.mockImplementation(() => d.promise);
    await mount();
    const plus = q('[data-testid="group-new"]');
    expect(plus).toBeTruthy();
    expect(plus.disabled).toBe(false);
    expect(q(PLACEHOLDER)).toBeNull();
    await act(async () => {
      plus.click();
      await flush();
    });
    expect(api.createSession).toHaveBeenCalledTimes(1);
    expect(lock()).toBe(true);
    expect(plus.disabled).toBe(true);
    expect(plus.querySelector(".animate-spin")).toBeTruthy();
    const ph = q(PLACEHOLDER);
    expect(ph).toBeTruthy();
    expect(ph.textContent).toContain("正在创建会话");
    // 空分组的"暂无会话"空态被占位行取代
    expect(q('[data-testid="session-scroll"]').textContent).not.toContain("暂无会话");
    // 再点：disabled，不触发第二次
    await act(async () => {
      plus.click();
      await flush();
    });
    expect(api.createSession).toHaveBeenCalledTimes(1);
    // 完成：锁释放、占位行消失、按钮恢复、新会话选中
    await act(async () => {
      d.resolve(receipt("n1"));
      await flush();
      await flush();
    });
    expect(lock()).toBeUndefined();
    expect(q(PLACEHOLDER)).toBeNull();
    expect(plus.disabled).toBe(false);
    expect(useSessionsStore.getState().selectedId).toBe("n1");
  });

  test("共用函数：已在锁中直接返回，不重复发请求；成功后释放", async () => {
    const d = deferred();
    api.createSession.mockImplementation(() => d.promise);
    const first = createSessionInProject("/tmp/p");
    await flush();
    await flush();
    expect(api.createSession).toHaveBeenCalledTimes(1);
    expect(lock()).toBe(true);
    await createSessionInProject("/tmp/p");
    expect(api.createSession).toHaveBeenCalledTimes(1);
    d.resolve(receipt("n2"));
    await first;
    expect(lock()).toBeUndefined();
  });

  test("失败释放锁：非引擎错误 toast 后锁立即清除，可再次创建", async () => {
    api.createSession.mockRejectedValueOnce(new Error("boom"));
    await createSessionInProject("/tmp/p");
    expect(lock()).toBeUndefined();
    api.createSession.mockResolvedValue(receipt("n3"));
    await createSessionInProject("/tmp/p");
    expect(api.createSession).toHaveBeenCalledTimes(2);
    expect(useSessionsStore.getState().selectedId).toBe("n3");
  });

  test("工具条钮：无活动项目禁用；当前项目正在建时禁用转圈并显示占位行", async () => {
    const d = deferred();
    api.createSession.mockImplementation(() => d.promise);
    api.listSessions.mockResolvedValue({ project: null, archived: "false", sessions: [ROW] });
    await mount();
    const btn = q('[data-testid="new-session-btn"]');
    expect(btn.disabled).toBe(true);
    useSessionsStore.setState({ byProject: { "/tmp/p": [ROW] }, selectedId: "s0" });
    await act(async () => {
      await flush();
    });
    expect(btn.disabled).toBe(false);
    await act(async () => {
      btn.click();
      await flush();
    });
    expect(api.createSession).toHaveBeenCalledTimes(1);
    expect(btn.disabled).toBe(true);
    expect(btn.querySelector(".animate-spin")).toBeTruthy();
    expect(q(PLACEHOLDER)).toBeTruthy();
    await act(async () => {
      d.resolve(receipt("n4"));
      await flush();
      await flush();
    });
    expect(btn.disabled).toBe(false);
    expect(useSessionsStore.getState().selectedId).toBe("n4");
  });
});
