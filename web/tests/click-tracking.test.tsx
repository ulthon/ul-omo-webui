// @ts-nocheck
// 点击埋点（2026-11-29）：data-track 约定命中判定、全局监听记 diag、卸载；诊断页「点击统计」渲染。
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  diagnosticsClickStats: vi.fn(),
  diagnosticsFlags: vi.fn(),
  setDiagnosticsFlags: vi.fn(),
  diagnosticsLogs: vi.fn(),
  diagnosticsSummary: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
  api: {
    diagnosticsClickStats: mocks.diagnosticsClickStats,
    diagnosticsFlags: mocks.diagnosticsFlags,
    setDiagnosticsFlags: mocks.setDiagnosticsFlags,
    diagnosticsLogs: mocks.diagnosticsLogs,
    diagnosticsSummary: mocks.diagnosticsSummary,
  },
  ApiError: class ApiError extends Error {},
}));

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { diag } = await import("@/lib/diag");
const { installClickTracking, trackTarget } = await import("@/lib/track");
const { DiagnosticsSection } = await import("@/components/settings/diagnostics-section");

let uninstall: (() => void) | null = null;
let container: HTMLElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;
beforeEach(() => {
  mocks.diagnosticsClickStats.mockReset();
  mocks.diagnosticsFlags.mockResolvedValue({ perf: false, sse: false });
  mocks.diagnosticsLogs.mockResolvedValue({ entries: [], matched: 0, truncated: false, log: {} });
  mocks.diagnosticsSummary.mockResolvedValue({});
});
afterEach(async () => {
  uninstall?.();
  uninstall = null;
  if (root) await act(async () => root.unmount());
  root = null;
  container?.remove();
  container = null;
});
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const clickLogs = () => diag.entries().filter((e) => e.mod === "ui" && e.ev === "click");

describe("trackTarget（data-track 命中判定）", () => {
  test("元素自身 / 最近带标记的祖先 / 分支字段；空白名字与非元素不算", () => {
    const el = document.createElement("button");
    el.setAttribute("data-track", "group.new-session");
    expect(trackTarget(el)).toEqual({ track: "group.new-session" });
    el.setAttribute("data-track-detail", "mobile");
    expect(trackTarget(el)).toEqual({ track: "group.new-session", detail: "mobile" });
    const child = document.createElement("span");
    el.appendChild(child);
    expect(trackTarget(child)).toEqual({ track: "group.new-session", detail: "mobile" });
    const blank = document.createElement("button");
    blank.setAttribute("data-track", "   ");
    expect(trackTarget(blank)).toBeNull();
    expect(trackTarget(document.createTextNode("x"))).toBeNull();
    expect(trackTarget(null)).toBeNull();
  });
});

describe("installClickTracking（全局监听记 diag）", () => {
  test("点到带标记的元素（或其子节点）记一条 ui/click；未标记不记；卸载后不记", () => {
    document.body.innerHTML = '<div><button data-track="add-project.submit" data-track-detail="add"><span> inner </span></button><button id="plain">plain</button></div>';
    uninstall = installClickTracking();
    const before = clickLogs().length;
    document.getElementById("plain").click();
    expect(clickLogs().length).toBe(before);
    const tracked = document.querySelector("[data-track]");
    tracked.click();
    tracked.querySelector("span").click();
    const logs = clickLogs();
    expect(logs.length).toBe(before + 2);
    expect(logs[logs.length - 2].f).toMatchObject({ track: "add-project.submit", detail: "add" });
    expect(logs[logs.length - 1].f).toMatchObject({ track: "add-project.submit", detail: "add" });
    expect(["m", "d"]).toContain(logs[logs.length - 1].f.vw);
    // 无分支的标记不带 detail 键（日志行不出现 detail=undefined）
    const plainTracked = document.createElement("button");
    plainTracked.setAttribute("data-track", "panel.open");
    document.body.appendChild(plainTracked);
    plainTracked.click();
    const last = clickLogs().at(-1).f;
    expect(last.track).toBe("panel.open");
    expect("detail" in last).toBe(false);
    // 幂等：重复安装返回同一卸载函数
    expect(installClickTracking()).toBe(uninstall);
    uninstall();
    const after = clickLogs().length;
    tracked.click();
    expect(clickLogs().length).toBe(after);
    document.body.innerHTML = "";
  });
});

describe("诊断页「点击统计」", () => {
  async function mount(): Promise<HTMLElement> {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(createElement(DiagnosticsSection));
      await flush();
      await flush();
    });
    return container;
  }

  test("按名字渲染今天/昨天/合计，分支括号显示；接口空行显示空态", async () => {
    mocks.diagnosticsClickStats.mockResolvedValue({
      dates: ["2026-11-29", "2026-11-28"],
      rows: [
        { track: "group.new-session", counts: { "2026-11-29": 7, "2026-11-28": 2 }, total: 9 },
        { track: "add-project.submit", detail: "create", counts: { "2026-11-28": 1 }, total: 1 },
      ],
    });
    const c = await mount();
    const stats = c.querySelector('[data-testid="diag-click-stats"]');
    expect(stats).toBeTruthy();
    const text = stats.textContent;
    expect(text).toContain("点击统计");
    expect(text).toContain("group.new-session");
    expect(text).toContain("add-project.submit（create）");
    const cells = [...stats.querySelectorAll("tbody tr")].map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent.trim()));
    expect(cells).toEqual([
      ["group.new-session", "7", "2", "9"],
      ["add-project.submit（create）", "0", "1", "1"],
    ]);
    expect(stats.querySelectorAll("thead th")[1].textContent).toContain("2026-11-29");
  });

  test("空行 → 空态；接口失败 → 失败提示", async () => {
    mocks.diagnosticsClickStats.mockResolvedValue({ dates: ["2026-11-29", "2026-11-28"], rows: [] });
    let c = await mount();
    expect(c.querySelector('[data-testid="diag-click-stats"]').textContent).toContain("近两天没有点击记录");
    await act(async () => root.unmount());
    c.remove();
    mocks.diagnosticsClickStats.mockRejectedValue(new Error("down"));
    c = await mount();
    expect(c.querySelector('[data-testid="diag-click-stats"]').textContent).toContain("点击统计读取失败");
  });
});
