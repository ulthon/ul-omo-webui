// @ts-nocheck
// 预览历史（2026-12-19；2026-12-20 减法版只记“最后看过的一条”）：按会话记最后看过的一条，本地持久化；
// 刷新后从 localStorage 回读；坏记录回读时丢掉不拖垮列表；去重 / 只看正文 / 预览框只看正文三个偏好本地记忆。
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
  usePreviewHistoryStore.setState({ bySession: {}, dedupe: true, textOnly: false, previewTextOnly: false });
});

describe("预览历史按会话记录最后看过的一条", () => {
  test("记一次：last 更新为最新那条；两个会话互不影响", () => {
    const { record } = usePreviewHistoryStore.getState();
    record("s1", item("/a.md", "/a.md"));
    record("s1", item("/b.md", "/b.md"));
    expect(usePreviewHistoryStore.getState().bySession.s1.last.display).toBe("/b.md");
    record("s2", item("/c.md", "/c.md"));
    expect(usePreviewHistoryStore.getState().bySession.s1.last.display).toBe("/b.md");
    expect(usePreviewHistoryStore.getState().bySession.s2.last.display).toBe("/c.md");
  });

  test("写进 localStorage；重新执行模块时回读；坏 JSON / 坏形状丢弃", () => {
    usePreviewHistoryStore.getState().record("s1", item("/a.md", "/a.md"));
    const raw = localStorage.getItem("ul-omo-webui:preview-history:s1");
    expect(JSON.parse(raw).last.display).toBe("/a.md");
    localStorage.setItem("ul-omo-webui:preview-history:bad", "{not json");
    localStorage.setItem("ul-omo-webui:preview-history:bad2", JSON.stringify({ last: { display: 3 } }));
    return import(`@/stores/preview-history?reload=${Date.now()}`).then((mod) => {
      const bySession = mod.usePreviewHistoryStore.getState().bySession;
      expect(bySession.s1.last.display).toBe("/a.md");
      expect(bySession.bad).toBeUndefined();
      expect(bySession.bad2).toEqual({ last: null });
    });
  });

  test("三个偏好各自写进本地并互不影响", () => {
    const s = usePreviewHistoryStore.getState();
    s.setDedupe(false);
    s.setTextOnly(true);
    s.setPreviewTextOnly(true);
    expect(usePreviewHistoryStore.getState()).toMatchObject({ dedupe: false, textOnly: true, previewTextOnly: true });
    expect(localStorage.getItem("ul-omo-webui:session-paths-dedupe")).toBe("0");
    expect(localStorage.getItem("ul-omo-webui:session-paths-text-only")).toBe("1");
    expect(localStorage.getItem("ul-omo-webui:quick-preview-text-only")).toBe("1");
  });

  test("useViewedPath：只有最后看过的那一个为 true（同文件不同写法也算同一个）；没有会话或没有目标为 false", () => {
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
    expect(read("s1", { kind: "project", project: "/p", path: "c.ts" })).toBe(false);
    expect(read("s2", { kind: "project", project: "/p", path: "a/b.ts" })).toBe(false);
    expect(read(null, { kind: "project", project: "/p", path: "a/b.ts" })).toBe(false);
    expect(read("s1", null)).toBe(false);
    // 换了最后看的那条：高亮跟着挪
    usePreviewHistoryStore.getState().record("s1", { target: { kind: "project", project: "/p", path: "c.ts" }, display: "c.ts", preview: "text" });
    expect(read("s1", { kind: "project", project: "/p", path: "a/b.ts" })).toBe(false);
    expect(read("s1", { kind: "project", project: "/p", path: "c.ts" })).toBe(true);
  });
});
