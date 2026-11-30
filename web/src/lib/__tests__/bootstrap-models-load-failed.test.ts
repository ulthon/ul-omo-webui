// 模型列表加载失败留痕单测（2026-11-30）：loadProjectModels 失败分支（非 401）记
// diag warn models/load_failed（project/st/code）并 resetModels 清列表不标 loaded——对应
// 远端"下拉无匹配模型 + 按钮仍可点"（= 本分支静默清空）的排障缺口。只断言 ring 缓冲
// 里的机器消费字段，console 镜像由 spy 静默。
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, ApiError } from "@/lib/api";
import { diag, resetDiagForTest } from "@/lib/diag";
import { loadProjectModels } from "@/lib/bootstrap";
import { useUiStore } from "@/stores/ui";

let consoleWarn: ReturnType<typeof vi.spyOn> | null = null;

beforeEach(() => {
  resetDiagForTest();
  consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  resetDiagForTest();
  consoleWarn?.mockRestore();
  consoleWarn = null;
  vi.restoreAllMocks();
});

function loadFailed() {
  return diag.entries().filter((e) => e.mod === "models" && e.ev === "load_failed");
}

describe("loadProjectModels 失败留痕", () => {
  test("HTTP 错误：记 st/code，列表清空且 modelsLoaded 回落", async () => {
    useUiStore.setState({ models: [], modelsLoaded: true, favoriteModels: ["p/m"] });
    vi.spyOn(api, "listModels").mockRejectedValue(new ApiError(504, "timeout", "engine timeout"));
    await loadProjectModels("/proj/a");
    expect(loadFailed()).toHaveLength(1);
    expect(loadFailed()[0]?.lvl).toBe("warn");
    expect(loadFailed()[0]?.f).toMatchObject({ project: "/proj/a", st: 504, code: "timeout" });
    const ui = useUiStore.getState();
    expect(ui.modelsLoaded).toBe(false);
    expect(ui.favoriteModels).toEqual([]);
  });

  test("网络错误：st=0 code=network", async () => {
    vi.spyOn(api, "listModels").mockRejectedValue(new ApiError(0, "network", "fetch failed"));
    await loadProjectModels("/proj/b");
    expect(loadFailed()[0]?.f).toMatchObject({ project: "/proj/b", st: 0, code: "network" });
  });

  test("401 不记（跳登录由请求层处理，列表不动）", async () => {
    useUiStore.setState({ modelsLoaded: true });
    vi.spyOn(api, "listModels").mockRejectedValue(new ApiError(401, "unauthorized", "x"));
    await loadProjectModels("/proj/c");
    expect(loadFailed()).toHaveLength(0);
    expect(useUiStore.getState().modelsLoaded).toBe(true);
  });
});
