// @ts-nocheck
// 2026-11-28 手机档底部笔记页（输入框右上角胶囊入口）：
// ① 开页默认新建档、正文已聚焦（"点了立刻就能记"的承重断言）；
// ② 打字后切列表 = 先落稿（create 一次，带项目与正文）→ 列表挂载并拉取；
// ③ 空稿切列表零请求无痕取消；完成钮关闭；
// ④ 打字后点完成同样先落稿再关闭；
// ⑤ 无项目：新建档走「请先添加项目」提示，不挂编辑器。
// 环境同 note-attachments.test：@happy-dom 全局注册 + createRoot/act，notesApi 打桩记录调用；
// NotesSheet 经 portal 挂到 body，查询走 document。切列表的 lazy 解析靠预热同一模块
// （顶层 await import），断言前 flush 微任务链，不用定时等待。受控 textarea 打字走原型
// setter 绕过 React value tracker（message-actions.test 同惯例）。
import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { NotesSheet } = await import("../notes-sheet");
const notesApiMod = await import("../notes-api");
const { useUiStore } = await import("@/stores/ui");
const { useSessionsStore } = await import("@/stores/sessions");
await import("../notes-view");

const ORIGINAL = { list: notesApiMod.notesApi.list, create: notesApiMod.notesApi.create };
const PROJECT = "/p1";
const calls = { list: [], create: [] };

function seed(project) {
  useUiStore.setState({ toasts: [] });
  useSessionsStore.setState({
    selectedId: project ? "s0" : null,
    byProject: project
      ? { [project]: [{ id: "s0", title: "会话", project, updatedAt: "2026-11-01T00:00:00.000Z", createdAt: "2026-11-01T00:00:00.000Z" }] }
      : {},
  });
}

/** 微任务链 flush（create/list 桩与 lazy 解析；固定 sleep 禁用纪律） */
async function flush(times = 10) {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

async function mountSheet(onClose = () => {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(NotesSheet, { onClose }));
  });
  return { root };
}

const q = (sel) => document.querySelector(sel);

async function typeContent(text) {
  const ta = q('[data-testid="note-content-input"]');
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
  await act(async () => {
    setter.call(ta, text);
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  calls.list.length = 0;
  calls.create.length = 0;
  seed(PROJECT);
  notesApiMod.notesApi.list = async (project) => {
    calls.list.push(project);
    return { notes: [] };
  };
  notesApiMod.notesApi.create = async (body) => {
    calls.create.push(body);
    return { note: { id: "n-new", project: body.project, ...body, deletedAt: null, createdAt: null, updatedAt: null } };
  };
});

afterEach(() => {
  notesApiMod.notesApi.list = ORIGINAL.list;
  notesApiMod.notesApi.create = ORIGINAL.create;
  document.body.innerHTML = "";
});

describe("底部笔记页", () => {
  test("开页默认新建档：编辑器挂载、正文聚焦、列表未挂载", async () => {
    const { root } = await mountSheet();
    const sheet = q('[data-testid="notes-sheet"]');
    expect(sheet).not.toBeNull();
    expect(sheet.getAttribute("data-tab")).toBe("new");
    expect(q('[data-testid="note-inline-editor"]').getAttribute("data-note-id")).toBe("draft");
    expect(q('[data-testid="note-content-input"]')).toBe(document.activeElement);
    expect(q('[data-testid="notes-view"]')).toBeNull();
    expect(calls.list).toHaveLength(0);
    await act(async () => root.unmount());
  });

  test("打字后切列表：先落稿（create 一次带项目与正文）再挂载列表并拉取", async () => {
    const { root } = await mountSheet();
    await typeContent("随手记一条");
    await act(async () => {
      q('[data-testid="notes-sheet-tab-list"]').click();
      await flush();
    });
    expect(calls.create).toHaveLength(1);
    expect(calls.create[0]).toMatchObject({ project: PROJECT, title: "", content: "随手记一条" });
    const sheet = q('[data-testid="notes-sheet"]');
    expect(sheet.getAttribute("data-tab")).toBe("list");
    expect(q('[data-testid="notes-view"]')).not.toBeNull();
    expect(calls.list).toEqual([PROJECT]);
    expect(q('[data-testid="note-content-input"]')).toBeNull();
    await act(async () => root.unmount());
  });

  test("空稿切列表：零请求无痕取消；完成钮关闭", async () => {
    let closed = 0;
    const { root } = await mountSheet(() => {
      closed += 1;
    });
    await act(async () => {
      q('[data-testid="notes-sheet-tab-list"]').click();
      await flush();
    });
    expect(calls.create).toHaveLength(0);
    expect(q('[data-testid="notes-view"]')).not.toBeNull();
    await act(async () => {
      q('[data-testid="notes-sheet-done"]').click();
    });
    expect(closed).toBe(1);
    await act(async () => root.unmount());
  });

  test("打字后点完成：同样先落稿再关闭", async () => {
    let closed = 0;
    const { root } = await mountSheet(() => {
      closed += 1;
    });
    await typeContent("关前落稿");
    await act(async () => {
      q('[data-testid="notes-sheet-done"]').click();
      await flush();
    });
    expect(calls.create).toHaveLength(1);
    expect(calls.create[0]).toMatchObject({ project: PROJECT, content: "关前落稿" });
    expect(closed).toBe(1);
    await act(async () => root.unmount());
  });

  test("无项目：新建档显示先添加项目提示，不挂编辑器", async () => {
    seed(null);
    const { root } = await mountSheet();
    expect(q('[data-testid="note-inline-editor"]')).toBeNull();
    expect(q('[data-testid="notes-sheet"]').textContent).toContain("请先添加项目");
    await act(async () => root.unmount());
  });
});
