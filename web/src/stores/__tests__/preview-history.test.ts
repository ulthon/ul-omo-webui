// @ts-nocheck
// 预览历史（2026-12-19）：按会话记最后看过的一条与看过集合，本地持久化；刷新后从 localStorage 回读；
// 集合最近在前、有上限；坏记录回读时丢掉不拖垮列表。
// 环境：@happy-dom 全局注册（localStorage 可用），断言走 store 状态与 localStorage 原文。
import { describe, expect, test, beforeEach } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}

const { usePreviewHistoryStore, useViewedPath } = await import("@/stores/preview-history");
const { renderToStaticMarkup } = await import("react-dom/server");
const { createElement } = await import("react");

const item = (path: string, display: string) => ({ target: { kind: "absolute", path }, display, preview: "text" });

beforeEach(() => {
  localStorage.clear();
  usePreviewHistoryStore.setState({ bySession: {} });
});

describe("预览历史按会话记录", () => {
  test("记一次：last 更新、看过集合最近在前、同一路径不重复；两个会话互不影响", () => {
    const { record } = usePreviewHistoryStore.getState();
    record("s1", item("/a.md", "/a.md"));
    record("s1", item("/b.md", "/b.md"));
    record("s1", item("/a.md", "/a.md"));
    const s1 = usePreviewHistoryStore.getState().bySession.s1;
    expect(s1.last.display).toBe("/a.md");
    expect(s1.viewed).toEqual(["a|/a.md", "a|/b.md"]);
    record("s2", item("/c.md", "/c.md"));
    expect(usePreviewHistoryStore.getState().bySession.s1.viewed).toEqual(["a|/a.md", "a|/b.md"]);
    expect(usePreviewHistoryStore.getState().bySession.s2.viewed).toEqual(["a|/c.md"]);
  });

  test("写进 localStorage；重建 store 时回读；坏 JSON / 坏形状丢弃", () => {
    usePreviewHistoryStore.getState().record("s1", item("/a.md", "/a.md"));
    const raw = localStorage.getItem("ul-omo-webui:preview-history:s1");
    expect(JSON.parse(raw).last.display).toBe("/a.md");
    localStorage.setItem("ul-omo-webui:preview-history:bad", "{not json");
    localStorage.setItem("ul-omo-webui:preview-history:bad2", JSON.stringify({ last: { display: 3 }, viewed: "x" }));
    // 重新执行模块初始化：动态 import 带 query 让模块重载
    return import(`@/stores/preview-history?reload=${Date.now()}`).then((mod) => {
      const bySession = mod.usePreviewHistoryStore.getState().bySession;
      expect(bySession.s1.last.display).toBe("/a.md");
      expect(bySession.bad).toBeUndefined();
      expect(bySession.bad2).toEqual({ last: null, viewed: [] });
    });
  });

  test("看过集合上限 200：超出后最旧的被挤掉", () => {
    const { record } = usePreviewHistoryStore.getState();
    for (let i = 0; i < 205; i += 1) record("s1", item(`/f${i}.md`, `/f${i}.md`));
    const { viewed } = usePreviewHistoryStore.getState().bySession.s1;
    expect(viewed).toHaveLength(200);
    expect(viewed[0]).toBe("a|/f204.md");
    expect(viewed).not.toContain("a|/f0.md");
    expect(viewed).toContain("a|/f5.md");
  });

  test("useViewedPath：目标身份匹配才算看过；没有会话或没有目标为 false", () => {
    usePreviewHistoryStore.getState().record("s1", { target: { kind: "project", project: "/p", path: "a/b.ts" }, display: "a/b.ts", preview: "text" });
    const read = (sessionId, target) => {
      let result = null;
      const Probe = () => {
        result = useViewedPath(sessionId, target);
        return null;
      };
      renderToStaticMarkup(createElement(Probe));
      return result;
    };
    expect(read("s1", { kind: "project", project: "/p", path: "a/b.ts" })).toBe(true);
    expect(read("s1", { kind: "absolute", path: "/p/a/b.ts" })).toBe(false);
    expect(read("s2", { kind: "project", project: "/p", path: "a/b.ts" })).toBe(false);
    expect(read(null, { kind: "project", project: "/p", path: "a/b.ts" })).toBe(false);
    expect(read("s1", null)).toBe(false);
  });
});
