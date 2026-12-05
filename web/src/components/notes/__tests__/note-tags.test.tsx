// @ts-nocheck
// 笔记标签 chips + 候选下拉（2026-12-03 空格分隔）：输入弹候选（含当前词的已有标签，排除已选与
// 相等项）、上下键/回车/Tab 选中、空格确认自定义词、退格删末 chip、Esc 关候选同文本不再弹、
// 未确认文本随保存一并解析、存量标签回显 chips、只有标签的草稿收起也创建。
// 正文框自增高同批：rows 属性与 resize-y 去掉，高度由 resizeComposerTextarea 写入 style。
// 环境说明同 note-attachments.test：@happy-dom 全局注册 + createRoot/act，被测模块动态 import。
import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { NoteInlineEditor } = await import("../note-inline-editor");
const notesApiMod = await import("../notes-api");
const { useUiStore } = await import("@/stores/ui");

const PROJECT = "/p1";
const KNOWN = ["工作", "工作-周报", "想法", "待办"];
const ORIGINAL = { create: notesApiMod.notesApi.create, update: notesApiMod.notesApi.update };

async function mount(component, props) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(component, props));
  });
  return { container, root };
}

function setupEditor(overrides = {}) {
  const calls = { create: [], update: [], cancel: 0 };
  notesApiMod.notesApi.create = async (body) => {
    calls.create.push(body);
    return { note: { id: "n-new", project: body.project, ...body, deletedAt: null, createdAt: null, updatedAt: null } };
  };
  notesApiMod.notesApi.update = async (id, patch) => {
    calls.update.push([id, patch]);
    return { note: { id, project: PROJECT, title: "t", content: "c", tags: patch.tags ?? [], attachments: [], deletedAt: null, createdAt: null, updatedAt: null } };
  };
  const props = {
    noteId: null,
    project: PROJECT,
    dirtyRef: { current: false },
    knownTags: KNOWN,
    onSaved: () => {},
    onCancel: () => {
      calls.cancel += 1;
    },
    onDeleted: () => {},
    ...overrides.props,
  };
  return { calls, props };
}

/** 受控 input 打字：走原型 value setter + input 事件（React 受控值同步） */
async function typeTag(input, text) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  await act(async () => {
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pressKey(el, key) {
  let prevented = false;
  await act(async () => {
    const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    prevented = ev.defaultPrevented;
  });
  return prevented;
}

/** 聚焦 / 失焦（React onFocus/onBlur 对应原生 focusin/focusout） */
async function setFocus(el, focused) {
  await act(async () => {
    el.dispatchEvent(new Event(focused ? "focusin" : "focusout", { bubbles: true }));
  });
}

const chips = (container) => [...container.querySelectorAll('[data-testid="note-tag-chip"]')].map((c) => c.textContent);
const q = (container, sel) => container.querySelector(sel);

beforeEach(() => {
  useUiStore.setState({ quickPreview: null });
});

afterEach(() => {
  notesApiMod.notesApi.create = ORIGINAL.create;
  notesApiMod.notesApi.update = ORIGINAL.update;
  document.body.innerHTML = "";
});

describe("行内编辑器标签 chips 与候选下拉", () => {
  test("输入弹候选（排除相等项）→ 回车选中成 chip → 空格确认自定义词 → 退格删末 chip → 保存带未确认文本", async () => {
    const { calls, props } = setupEditor();
    const { container } = await mount(NoteInlineEditor, props);
    const input = q(container, '[data-testid="note-tags-input"]');
    expect(input).not.toBeNull();
    expect(q(container, '[data-testid="note-tag-suggestions"]')).toBeNull();
    await typeTag(input, "工作");
    const options = [...container.querySelectorAll('[data-testid="note-tag-suggestions"] [role="option"]')];
    // 相等的「工作」不进候选（空格直接确认即可）；「工作-周报」含当前词
    expect(options.map((o) => o.textContent)).toEqual(["工作-周报"]);
    expect(input.getAttribute("aria-expanded")).toBe("true");
    // 回车选中候选：chip 入列、输入清空、候选关闭
    expect(await pressKey(input, "Enter")).toBe(true);
    expect(chips(container)).toEqual(["工作-周报"]);
    expect(input.value).toBe("");
    expect(q(container, '[data-testid="note-tag-suggestions"]')).toBeNull();
    // 空格确认自定义词（空格不进输入框）
    await typeTag(input, "新想法");
    expect(await pressKey(input, " ")).toBe(true);
    expect(chips(container)).toEqual(["工作-周报", "新想法"]);
    expect(input.value).toBe("");
    expect(props.dirtyRef.current).toBe(true);
    // 空输入退格：删末 chip
    expect(await pressKey(input, "Backspace")).toBe(true);
    expect(chips(container)).toEqual(["工作-周报"]);
    // 未确认文本随收起保存一并解析
    await typeTag(input, "待办");
    await act(async () => {
      q(container, '[data-testid="note-collapse-btn"]').click();
    });
    expect(calls.cancel).toBe(0);
    expect(calls.create).toHaveLength(1);
    expect(calls.create[0].tags).toEqual(["工作-周报", "待办"]);
  });

  test("上下键导航与 Tab 选中；点击候选项选中", async () => {
    const { props } = setupEditor({ props: { knownTags: ["ab-1", "ab-2", "ab-3", "zz"] } });
    const { container } = await mount(NoteInlineEditor, props);
    const input = q(container, '[data-testid="note-tags-input"]');
    await typeTag(input, "ab");
    const highlighted = () => container.querySelector('[data-testid="note-tag-suggestions"] [data-highlighted]')?.textContent;
    expect(highlighted()).toBe("ab-1");
    await pressKey(input, "ArrowDown");
    expect(highlighted()).toBe("ab-2");
    await pressKey(input, "ArrowDown");
    await pressKey(input, "ArrowDown");
    expect(highlighted()).toBe("ab-1"); // 环绕
    await pressKey(input, "ArrowUp");
    expect(highlighted()).toBe("ab-3");
    expect(await pressKey(input, "Tab")).toBe(true);
    expect(chips(container)).toEqual(["ab-3"]);
    // 点击选择：mousedown 不转移焦点，click 即选中
    await typeTag(input, "ab");
    const first = container.querySelector('[data-testid="note-tag-suggestion-ab-1"]');
    let focusKept = false;
    await act(async () => {
      const md = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      first.dispatchEvent(md);
      focusKept = md.defaultPrevented;
      first.click();
    });
    expect(focusKept).toBe(true);
    expect(chips(container)).toEqual(["ab-3", "ab-1"]);
  });

  test("Esc 关闭候选后同文本不再弹，继续输入重开；已选标签不进候选", async () => {
    const { props } = setupEditor();
    const { container } = await mount(NoteInlineEditor, props);
    const input = q(container, '[data-testid="note-tags-input"]');
    await typeTag(input, "工作");
    expect(q(container, '[data-testid="note-tag-suggestions"]')).not.toBeNull();
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(q(container, '[data-testid="note-tag-suggestions"]')).toBeNull();
    // 同一文本：失焦再聚焦也不弹
    await typeTag(input, "工作");
    expect(q(container, '[data-testid="note-tag-suggestions"]')).toBeNull();
    // 继续输入：重开
    await typeTag(input, "工作-");
    expect(q(container, '[data-testid="note-tag-suggestions"]')).not.toBeNull();
    // 已选中的「工作-周报」不再进候选
    expect(await pressKey(input, "Enter")).toBe(true);
    expect(chips(container)).toEqual(["工作-周报"]);
    await typeTag(input, "工作");
    expect(q(container, '[data-testid="note-tag-suggestions"]')).toBeNull();
  });

  test("空输入聚焦弹最近使用的标签（最多 8 个、排除已选）；未导航回车不选、Tab 不拦；方向键后回车选中；失焦关闭；Esc 后重新聚焦重开", async () => {
    const { props } = setupEditor({
      props: { knownTags: ["最近", "其次", "第三", "第四", "第五", "第六", "第七", "第八", "第九", "第十"] },
    });
    const { container } = await mount(NoteInlineEditor, props);
    const input = q(container, '[data-testid="note-tags-input"]');
    const options = () => [...container.querySelectorAll('[data-testid="note-tag-suggestions"] [role="option"]')].map((o) => o.textContent);
    const panel = () => q(container, '[data-testid="note-tag-suggestions"]');
    expect(panel()).toBeNull();
    await setFocus(input, true);
    expect(options()).toEqual(["最近", "其次", "第三", "第四", "第五", "第六", "第七", "第八"]);
    expect(input.getAttribute("aria-expanded")).toBe("true");
    // 未导航：回车不选（无事）、Tab 不拦（正常移焦）
    expect(await pressKey(input, "Enter")).toBe(true);
    expect(chips(container)).toEqual([]);
    expect(await pressKey(input, "Tab")).toBe(false);
    expect(chips(container)).toEqual([]);
    // 方向键导航后回车选中「其次」；列表按剩余重开（排除已选，仍最多 8 个）
    await pressKey(input, "ArrowDown");
    expect(await pressKey(input, "Enter")).toBe(true);
    expect(chips(container)).toEqual(["其次"]);
    expect(options()).toEqual(["最近", "第三", "第四", "第五", "第六", "第七", "第八", "第九"]);
    // 失焦关闭；重新聚焦重开
    await setFocus(input, false);
    expect(panel()).toBeNull();
    await setFocus(input, true);
    expect(options()).toHaveLength(8);
    // Esc 关闭（AnchoredPanel 捕获段截停）后同状态不重弹；重新聚焦重开
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(panel()).toBeNull();
    await setFocus(input, false);
    await setFocus(input, true);
    expect(options()).toEqual(["最近", "第三", "第四", "第五", "第六", "第七", "第八", "第九"]);
    // 已有的全部选中后空输入不再弹
    await setFocus(input, false);
    const { props: p2 } = setupEditor({ props: { knownTags: ["x"] } });
    document.body.innerHTML = "";
    const second = await mount(NoteInlineEditor, p2);
    const input2 = q(second.container, '[data-testid="note-tags-input"]');
    await setFocus(input2, true);
    expect(q(second.container, '[data-testid="note-tag-suggestion-x"]')).not.toBeNull();
    await act(async () => {
      q(second.container, '[data-testid="note-tag-suggestion-x"]').click();
    });
    expect(chips(second.container)).toEqual(["x"]);
    expect(q(second.container, '[data-testid="note-tag-suggestions"]')).toBeNull();
  });

  test("存量笔记：已有标签回显为 chips、输入框空；移除 chip 后保存 PUT 带新标签", async () => {
    const { calls, props } = setupEditor({
      props: {
        noteId: "n1",
        initial: { id: "n1", project: PROJECT, title: "t", content: "c", tags: ["a", "b"], attachments: [], deletedAt: null, createdAt: null, updatedAt: null },
      },
    });
    const { container } = await mount(NoteInlineEditor, props);
    expect(chips(container)).toEqual(["a", "b"]);
    expect(q(container, '[data-testid="note-tags-input"]').value).toBe("");
    expect(props.dirtyRef.current).toBe(false);
    await act(async () => {
      container.querySelectorAll('[data-testid="note-tag-chip-remove"]')[0].click();
    });
    expect(chips(container)).toEqual(["b"]);
    expect(props.dirtyRef.current).toBe(true);
    await act(async () => {
      q(container, '[data-testid="note-collapse-btn"]').click();
    });
    expect(calls.update).toHaveLength(1);
    expect(calls.update[0][1].tags).toEqual(["b"]);
  });

  test("无候选数据（knownTags 缺省）时只能自由输入：空格确认不弹下拉；失焦也确认", async () => {
    const { calls, props } = setupEditor();
    props.knownTags = undefined;
    const { container } = await mount(NoteInlineEditor, props);
    const input = q(container, '[data-testid="note-tags-input"]');
    await typeTag(input, "x");
    expect(q(container, '[data-testid="note-tag-suggestions"]')).toBeNull();
    // 失焦确认（React onBlur 对应原生 focusout）
    await act(async () => {
      input.dispatchEvent(new Event("focusout", { bubbles: true }));
    });
    expect(chips(container)).toEqual(["x"]);
    expect(input.value).toBe("");
    expect(calls.create).toHaveLength(0);
  });

  test("只有标签的草稿收起也创建（不算全空）", async () => {
    const { calls, props } = setupEditor();
    const { container } = await mount(NoteInlineEditor, props);
    const input = q(container, '[data-testid="note-tags-input"]');
    await typeTag(input, "想法");
    await act(async () => {
      q(container, '[data-testid="note-collapse-btn"]').click();
    });
    expect(calls.cancel).toBe(0);
    expect(calls.create).toHaveLength(1);
    expect(calls.create[0]).toMatchObject({ title: "", content: "", tags: ["想法"] });
  });
});

describe("正文框自增高", () => {
  test("去掉 rows 与 resize-y，高度由 resizeComposerTextarea 写入 style（击键后更新）", async () => {
    const { props } = setupEditor();
    const { container } = await mount(NoteInlineEditor, props);
    const textarea = q(container, '[data-testid="note-content-input"]');
    expect(textarea.hasAttribute("rows")).toBe(false);
    expect(textarea.className).toContain("resize-none");
    expect(textarea.className).toContain("max-h-[60vh]");
    expect(textarea.className).toContain("min-h-24");
    // happy-dom 无布局：scrollHeight=0，但 style.height 已被写入（函数已跑）
    expect(textarea.style.height).not.toBe("");
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    await act(async () => {
      setter.call(textarea, "第一行\n第二行\n第三行\n第四行\n第五行\n第六行");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(textarea.style.height).not.toBe("");
  });
});
