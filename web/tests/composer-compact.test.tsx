// 手动 /compact 的输入框交互（2026-12-14）：命令一经发出即离开输入框；压完前输入框与
// 发送钮一直锁着（请求在途，或本会话手动压缩进行中——刷新后由名单恢复同样锁）；压完出
// 完成提示。被明确拒绝才把命令退回输入框并出错误行；接口 10 秒到期不算失败。
// 环境同 composer-navigating-send-toast：@happy-dom + api 整模块 mock（ApiError 按真实
// (status, code, message) 形状镜像），createRoot 挂载真实点击链。压缩帧经
// noteCompactionFrame 直接登记，无真定时器参与。
import { describe, expect, test, vi, beforeEach, afterEach } from "vitest";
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

class MockApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const apiFns = new Map<string, ReturnType<typeof vi.fn>>();
vi.mock("@/lib/api", () => ({
  api: new Proxy(
    {},
    {
      get(_t, key: string) {
        if (!apiFns.has(key)) apiFns.set(key, vi.fn(() => Promise.resolve({})));
        return apiFns.get(key);
      },
    },
  ),
  ApiError: MockApiError,
}));

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Composer } = await import("@/components/composer/composer");
const { useUiStore } = await import("@/stores/ui");
const { useSessionsStore } = await import("@/stores/sessions");
const { useMessagesStore } = await import("@/stores/messages");
const { noteCompactionFrame } = await import("@/components/chat/compact-run");

const SID = "d-compact";
const EMPTY_PAGE = { sessionId: SID, entries: [], leafId: null, cursor: null, hasMore: false, oldestId: null };
const RECEIPT = { sessionId: SID, summary: "摘要", firstKeptEntryId: "entry-9", tokensBefore: 293620, tokensAfter: 44203, usage: {} };

async function flush(times = 40) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function q(testid: string): HTMLElement {
  const el = document.querySelector(`[data-testid="${testid}"]`);
  if (!el) throw new Error(`缺节点 ${testid}`);
  return el as HTMLElement;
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
  const unmount = () => act(() => root.unmount());
  mounted.push(unmount);
  return unmount;
}

async function clickSend(): Promise<void> {
  await act(async () => {
    q("send-btn").click();
    await flush();
  });
}

function input(): HTMLInputElement {
  return q("composer-input") as unknown as HTMLInputElement;
}

function toastTexts(): string[] {
  return useUiStore.getState().toasts.map((toast) => toast.text);
}

function slot(overrides: Record<string, unknown>) {
  return {
    entries: [],
    cursor: null,
    leafId: null,
    loaded: true,
    hasMore: false,
    oldestId: null,
    streaming: false,
    streamingMessage: null,
    streamingEntryId: null,
    toolRuns: {},
    compacting: false,
    compactionReason: null,
    compactionProgress: "",
    sessionEvents: [],
    ...overrides,
  };
}

const mounted: Array<() => void> = [];

beforeEach(() => {
  apiFns.clear();
  apiFns.set("getDraft", vi.fn(async () => ({ sessionId: SID, draft: { content: "/compact", updatedAt: "2026-12-14T00:00:00Z" } })));
  apiFns.set("listMessages", vi.fn(async () => EMPTY_PAGE));
  apiFns.set(
    "getUsage",
    vi.fn(async () => ({ sessionId: SID, usage: { contextUsage: { tokens: 44203, contextWindow: 200000, percent: 22 } } })),
  );
  useSessionsStore.setState({ byProject: {}, runStates: {}, runStateAt: {}, selectedId: SID });
  useMessagesStore.setState({ bySession: {} });
  useUiStore.setState({ toasts: [], modelsLoaded: false });
  localStorage.clear();
});

// 用例失败时不留残留：上一条挂载的输入框若还挂在文档里，后续用例按 testid 查到的就是它
afterEach(() => {
  for (const unmount of mounted.splice(0).reverse()) unmount();
  document.body.innerHTML = "";
});

describe("手动 /compact：发出即清空，压完前锁着", () => {
  test("压完前输入框与发送钮锁着、无任何错误；压完解锁并出带前后水位的完成提示", async () => {
    let finish!: (value: typeof RECEIPT) => void;
    apiFns.set("compactSession", vi.fn(() => new Promise<typeof RECEIPT>((resolve) => (finish = resolve))));
    const unmount = mountComposer();
    await act(async () => {
      await flush();
    });
    expect(input().value).toBe("/compact");

    await clickSend();

    expect(apiFns.get("compactSession")).toHaveBeenCalledTimes(1);
    // 绝不落入普通发送：api.prompt 从未被访问过（mock 代理按需才建桩）
    expect(apiFns.get("prompt")?.mock.calls.length ?? 0).toBe(0);
    expect(input().value).toBe(""); // 命令已离开输入框
    expect(input().disabled).toBe(true);
    expect(q("send-btn").disabled).toBe(true);
    expect(document.querySelector('[data-testid="composer-error"]')).toBeNull();
    expect(toastTexts()).toEqual([]);

    await act(async () => {
      finish(RECEIPT);
      await flush();
    });
    expect(input().disabled).toBe(false);
    expect(input().value).toBe(""); // 压完不回填命令
    expect(toastTexts()).toHaveLength(1);
    expect(toastTexts()[0]).toMatch(/^上下文已压缩：.*293.*620.*44.*203/);
    unmount();
  });

  test("接口 10 秒到期不算失败：不出错误行、继续锁到结束帧，压完才弹完成提示", async () => {
    apiFns.set(
      "compactSession",
      vi.fn(async () => {
        throw new MockApiError(504, "compact_timeout", "压缩仍在后台进行，完成后水位自动刷新");
      }),
    );
    const unmount = mountComposer();
    await act(async () => {
      await flush();
    });

    await clickSend();

    expect(input().value).toBe("");
    expect(input().disabled).toBe(true);
    expect(q("send-btn").disabled).toBe(true);
    expect(document.querySelector('[data-testid="composer-error"]')).toBeNull(); // 旧版在这里出红字
    expect(toastTexts()).toEqual([]);

    await act(async () => {
      noteCompactionFrame(SID, "start", { reason: "manual" });
      noteCompactionFrame(SID, "end", { status: "completed", entryId: "cp-2" });
      await flush();
    });
    expect(input().disabled).toBe(false);
    expect(document.querySelector('[data-testid="composer-error"]')).toBeNull();
    expect(toastTexts()).toEqual(["上下文已压缩"]); // 压缩记录条目未到，只报结果
    unmount();
  });

  test("被明确拒绝：命令退回输入框、错误行内展示、解锁、不弹完成提示", async () => {
    apiFns.set(
      "compactSession",
      vi.fn(async () => {
        throw new MockApiError(409, "already_processing", "该会话回合进行中");
      }),
    );
    const unmount = mountComposer();
    await act(async () => {
      await flush();
    });

    await clickSend();

    expect(input().value).toBe("/compact");
    expect(input().disabled).toBe(false);
    expect(q("composer-error").textContent).toContain("该会话回合进行中");
    expect(document.querySelector('[data-testid="slash-hints"]')).toBeNull(); // 原样退回的命令不重弹候选下拉
    expect(toastTexts()).toEqual([]);
    unmount();
  });

  test("压缩中途失败的结束帧同样按拒绝处理：命令退回并出错误行", async () => {
    apiFns.set(
      "compactSession",
      vi.fn(async () => {
        throw new MockApiError(504, "compact_timeout", "timeout");
      }),
    );
    const unmount = mountComposer();
    await act(async () => {
      await flush();
    });
    await clickSend();

    await act(async () => {
      noteCompactionFrame(SID, "start", { reason: "manual" });
      noteCompactionFrame(SID, "end", { status: "failed", error: "summarizer down" });
      await flush();
    });
    expect(input().value).toBe("/compact");
    expect(input().disabled).toBe(false);
    expect(q("composer-error").textContent).toContain("压缩未完成：summarizer down");
    expect(toastTexts()).toEqual([]);
    unmount();
  });
});

describe("本会话手动压缩进行中的锁（刷新后由名单恢复）", () => {
  test("手动压缩进行中：输入框与发送钮锁着；自动压缩不锁", async () => {
    useMessagesStore.setState({ bySession: { [SID]: slot({ compacting: true, compactionReason: "manual" }) } });
    const unmount = mountComposer();
    await act(async () => {
      await flush();
    });
    expect(input().value).toBe("/compact");
    expect(input().disabled).toBe(true);
    expect(q("send-btn").disabled).toBe(true);
    unmount();

    document.body.innerHTML = "";
    useMessagesStore.setState({ bySession: { [SID]: slot({ compacting: true, compactionReason: "overflow" }) } });
    const unmount2 = mountComposer();
    await act(async () => {
      await flush();
    });
    expect(input().disabled).toBe(false);
    expect(q("send-btn").disabled).toBe(false);
    unmount2();
  });
});
