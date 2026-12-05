// @ts-nocheck
// 笔记附件前端测试（2026-11-26）：文本组装（复制/导出带附件路径行）、行内编辑器粘贴文件
// → 上传 → 入草稿 → 收起保存带清单、上传中点收起则挂起到落定、空文件/超限跳过、
// 卡片附件条目（链接按项目定位、复制路径、点击不冒泡进编辑）。
// 环境说明同 overview-notes-actions.test：@happy-dom 全局注册 + createRoot/act，
// 被测模块动态 import，断言走 DOM 查询与模块桩。
import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { NoteInlineEditor } = await import("../note-inline-editor");
const { NoteFlatCard, noteToMarkdown } = await import("../note-flat-card");
const { appendNoteAttachmentLines } = await import("../notes-logic");
const notesApiMod = await import("../notes-api");
const { useUiStore } = await import("@/stores/ui");

const PROJECT = "/p1";
const ENTRY = { path: "/data/note-attachments/ab12/note-1-0123456789-a.txt", name: "a.txt", bytes: 5 };
const ORIGINAL = {
  uploadAttachment: notesApiMod.notesApi.uploadAttachment,
  create: notesApiMod.notesApi.create,
  update: notesApiMod.notesApi.update,
};

/** 剪贴板桩：记录最近一次写入文本 */
let clipboardText = null;
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
Object.defineProperty(navigator, "clipboard", {
  configurable: true,
  value: {
    writeText: async (text) => {
      clipboardText = text;
    },
  },
});

function file(name, content = "hello", type = "text/plain") {
  return new File([content], name, { type });
}

/** 构造带文件的 paste 事件（happy-dom 的 ClipboardEvent 不带可写 clipboardData，手工定义属性） */
function pasteEvent(files) {
  const ev = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "clipboardData", { value: { files, getData: () => "" } });
  return ev;
}

/** 等一个确定事件，带上限（到点拒绝，不靠定时等待） */
function withTimeout(promise, ms) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))]);
}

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
  const calls = { upload: [], create: [], update: [], cancel: 0, saved: [] };
  notesApiMod.notesApi.uploadAttachment = async (...args) => {
    calls.upload.push(args);
    return overrides.upload ? overrides.upload(...args) : ENTRY;
  };
  notesApiMod.notesApi.create = async (body) => {
    calls.create.push(body);
    return { note: { id: "n-new", project: body.project, ...body, deletedAt: null, createdAt: null, updatedAt: null } };
  };
  notesApiMod.notesApi.update = async (id, patch) => {
    calls.update.push([id, patch]);
    return { note: { id, project: PROJECT, title: "t", content: "c", tags: [], attachments: patch.attachments ?? [], deletedAt: null, createdAt: null, updatedAt: null } };
  };
  const props = {
    noteId: null,
    project: PROJECT,
    dirtyRef: { current: false },
    onSaved: (id, created) => calls.saved.push([id, created]),
    onCancel: () => {
      calls.cancel += 1;
    },
    onDeleted: () => {},
    ...overrides.props,
  };
  return { calls, props };
}

beforeEach(() => {
  clipboardText = null;
  useUiStore.setState({ fileAttachmentMaxMb: 10 });
});

afterEach(() => {
  notesApiMod.notesApi.uploadAttachment = ORIGINAL.uploadAttachment;
  notesApiMod.notesApi.create = ORIGINAL.create;
  notesApiMod.notesApi.update = ORIGINAL.update;
  document.body.innerHTML = "";
});

describe("文本组装", () => {
  test("appendNoteAttachmentLines：正文后追加路径行；空正文只有路径行；无附件原样", () => {
    expect(appendNoteAttachmentLines("正文", [ENTRY])).toBe(`正文\n\n[附件：a.txt ${ENTRY.path}]`);
    expect(appendNoteAttachmentLines("", [ENTRY])).toBe(`[附件：a.txt ${ENTRY.path}]`);
    expect(appendNoteAttachmentLines("正文", [])).toBe("正文");
  });

  test("noteToMarkdown：标题 + 正文 + 附件路径行", () => {
    const md = noteToMarkdown({ id: "n1", title: "标题", content: "正文", preview: "", tags: [], attachments: [ENTRY], updatedAt: null, deletedAt: null });
    expect(md).toBe(`# 标题\n\n正文\n\n[附件：a.txt ${ENTRY.path}]`);
  });
});

describe("行内编辑器附件", () => {
  test("正文框粘贴文件：拦截默认行为 → 上传 → 入草稿；只有附件的草稿收起即保存（不算全空）", async () => {
    const { calls, props } = setupEditor();
    const { container } = await mount(NoteInlineEditor, props);
    const textarea = container.querySelector('[data-testid="note-content-input"]');
    expect(textarea).not.toBeNull();
    let defaultPrevented = false;
    await act(async () => {
      const ev = pasteEvent([file("a.txt")]);
      textarea.dispatchEvent(ev);
      defaultPrevented = ev.defaultPrevented;
    });
    expect(defaultPrevented).toBe(true);
    expect(calls.upload).toHaveLength(1);
    expect(calls.upload[0][0]).toBe(PROJECT);
    expect(calls.upload[0][1].name).toBe("a.txt");
    expect(calls.upload[0][2]).toBe("a.txt");
    // 上传落定：条目入草稿（链接按项目定位），在途 chip 清空
    const item = container.querySelector('[data-testid="note-editor-attachment"]');
    expect(item).not.toBeNull();
    expect(item.querySelector("a").getAttribute("href")).toBe(`/api/notes/attachments?project=%2Fp1&path=${encodeURIComponent(ENTRY.path)}`);
    expect(container.querySelector('[data-testid="note-editor-attachment-chip"]')).toBeNull();
    expect(props.dirtyRef.current).toBe(true);
    // 收起 = 自动保存：只有附件、无标题正文的草稿走创建（不是无痕取消）
    await act(async () => {
      container.querySelector('[data-testid="note-collapse-btn"]').click();
    });
    expect(calls.cancel).toBe(0);
    expect(calls.create).toHaveLength(1);
    expect(calls.create[0].attachments).toEqual([ENTRY]);
    expect(calls.create[0].title).toBe("");
    expect(props.dirtyRef.current).toBe(false);
  });

  test("纯文本粘贴不拦截（走浏览器默认行为，不发上传）", async () => {
    const { calls, props } = setupEditor();
    const { container } = await mount(NoteInlineEditor, props);
    const textarea = container.querySelector('[data-testid="note-content-input"]');
    let defaultPrevented = false;
    await act(async () => {
      const ev = pasteEvent([]);
      textarea.dispatchEvent(ev);
      defaultPrevented = ev.defaultPrevented;
    });
    expect(defaultPrevented).toBe(false);
    expect(calls.upload).toHaveLength(0);
  });

  test("空文件与超限文件跳过（不发上传），不留下 chip", async () => {
    useUiStore.setState({ fileAttachmentMaxMb: 1 });
    const { calls, props } = setupEditor();
    const { container } = await mount(NoteInlineEditor, props);
    const textarea = container.querySelector('[data-testid="note-content-input"]');
    await act(async () => {
      textarea.dispatchEvent(pasteEvent([file("empty.txt", ""), file("big.txt", "x".repeat(1024 * 1024 + 1))]));
    });
    expect(calls.upload).toHaveLength(0);
    expect(container.querySelector('[data-testid="note-editor-attachments"]')).toBeNull();
  });

  test("上传中点收起：挂起不保存；上传落定后自动保存且清单带附件", async () => {
    let resolveUpload;
    const pending = new Promise((r) => {
      resolveUpload = r;
    });
    const { calls, props } = setupEditor({ upload: () => pending });
    // 落定后的收起保存经 setTimeout(0) 兑现，不保证落在同一个 act 窗口内（Node 事件循环里 act 的
    // 收尾检查与 timer 先后不定）：订阅 create 被调用这一确定事件再断言，不靠时序运气
    let signalCreate;
    const createCalled = new Promise((r) => {
      signalCreate = r;
    });
    const createImpl = notesApiMod.notesApi.create;
    notesApiMod.notesApi.create = async (body) => {
      const res = await createImpl(body);
      signalCreate();
      return res;
    };
    const { container } = await mount(NoteInlineEditor, props);
    const textarea = container.querySelector('[data-testid="note-content-input"]');
    await act(async () => {
      textarea.dispatchEvent(pasteEvent([file("slow.txt")]));
    });
    const chip = container.querySelector('[data-testid="note-editor-attachment-chip"]');
    expect(chip).not.toBeNull();
    expect(chip.getAttribute("data-stage")).toBe("uploading");
    // 上传中收起：被挂起，既不保存也不取消
    await act(async () => {
      container.querySelector('[data-testid="note-collapse-btn"]').click();
    });
    expect(calls.create).toHaveLength(0);
    expect(calls.cancel).toBe(0);
    // 落定：chip 出列 → 上传态结束 → 兑现挂起的收起 → 保存
    await act(async () => {
      resolveUpload({ ...ENTRY, name: "slow.txt" });
      await pending;
    });
    expect(container.querySelector('[data-testid="note-editor-attachment-chip"]')).toBeNull();
    await withTimeout(createCalled, 2000);
    await act(async () => {});
    expect(calls.create).toHaveLength(1);
    expect(calls.create[0].attachments).toEqual([{ ...ENTRY, name: "slow.txt" }]);
  });

  test("上传失败：chip 失败态带错误与重试；移除后可继续保存不带该附件", async () => {
    let attempts = 0;
    const { calls, props } = setupEditor({
      upload: async () => {
        attempts += 1;
        const err = new Error("网络断了");
        err.code = "network";
        throw err;
      },
    });
    const { container } = await mount(NoteInlineEditor, props);
    const textarea = container.querySelector('[data-testid="note-content-input"]');
    await act(async () => {
      textarea.dispatchEvent(pasteEvent([file("bad.txt")]));
    });
    const chip = container.querySelector('[data-testid="note-editor-attachment-chip"]');
    expect(chip.getAttribute("data-stage")).toBe("failed");
    expect(chip.textContent).toContain("bad.txt");
    expect(chip.textContent).toContain("网络断了");
    expect(container.querySelector('[data-testid="note-editor-attachment-retry"]')).not.toBeNull();
    // 重试仍失败
    await act(async () => {
      container.querySelector('[data-testid="note-editor-attachment-retry"]').click();
    });
    expect(attempts).toBe(2);
    // 移除失败 chip
    await act(async () => {
      container.querySelector('[data-testid="note-editor-attachment-chip-remove"]').click();
    });
    expect(container.querySelector('[data-testid="note-editor-attachment-chip"]')).toBeNull();
    // 只有失败 chip、无其他内容：草稿视为全空 → 无痕取消
    expect(props.dirtyRef.current).toBe(false);
  });

  test("存量笔记：移除附件只改草稿清单，收起保存 PUT 带新清单", async () => {
    const { calls, props } = setupEditor({
      props: {
        noteId: "n1",
        initial: { id: "n1", project: PROJECT, title: "t", content: "c", tags: [], attachments: [ENTRY], deletedAt: null, createdAt: null, updatedAt: null },
      },
    });
    const { container } = await mount(NoteInlineEditor, props);
    expect(container.querySelector('[data-testid="note-editor-attachment"]')).not.toBeNull();
    expect(props.dirtyRef.current).toBe(false);
    await act(async () => {
      container.querySelector('[data-testid="note-editor-attachment-remove"]').click();
    });
    expect(container.querySelector('[data-testid="note-editor-attachment"]')).toBeNull();
    expect(props.dirtyRef.current).toBe(true);
    await act(async () => {
      container.querySelector('[data-testid="note-collapse-btn"]').click();
    });
    expect(calls.update).toHaveLength(1);
    expect(calls.update[0][0]).toBe("n1");
    expect(calls.update[0][1].attachments).toEqual([]);
    expect(calls.create).toHaveLength(0);
  });
});

describe("平铺卡片附件条目", () => {
  test("链接按项目定位、target=_blank；复制路径写入剪贴板；点条目不冒泡进编辑", async () => {
    let cardClicks = 0;
    const note = { id: "n1", title: "t", content: "c", preview: "c", tags: [], attachments: [ENTRY], updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null };
    const { container } = await mount(NoteFlatCard, { note, project: PROJECT, onClick: () => (cardClicks += 1) });
    const row = container.querySelector('[data-testid="note-attachments"]');
    expect(row).not.toBeNull();
    const link = row.querySelector('[data-testid="note-attachment-item-link"]');
    expect(link.getAttribute("href")).toBe(`/api/notes/attachments?project=%2Fp1&path=${encodeURIComponent(ENTRY.path)}`);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.textContent).toBe("a.txt");
    expect(row.textContent).toContain("5 B");
    await act(async () => {
      row.querySelector('[data-testid="note-attachment-item-copy-path"]').click();
    });
    expect(clipboardText).toBe(ENTRY.path);
    expect(cardClicks).toBe(0);
    // 无附件的卡片不渲染条目行
    document.body.innerHTML = "";
    const plain = await mount(NoteFlatCard, { note: { ...note, attachments: [] }, project: PROJECT, onClick: () => {} });
    expect(plain.container.querySelector('[data-testid="note-attachments"]')).toBeNull();
  });

  test("点文件名（2026-12-03）：有可预览档位走快速预览（absolute 目标、按扩展名分档、不冒泡），无扩展名不拦默认下载；下载图标恒在", async () => {
    let cardClicks = 0;
    const png = { path: "/data/note-attachments/ab12/note-2-0123456789-截图.png", name: "截图.png", bytes: 2048 };
    const noext = { path: "/data/note-attachments/ab12/note-3-0123456789-file", name: "file", bytes: 5 };
    const note = { id: "n1", title: "t", content: "c", preview: "c", tags: [], attachments: [png, ENTRY, noext], updatedAt: "2026-01-01T00:00:00.000Z", deletedAt: null };
    useUiStore.setState({ quickPreview: null });
    const { container } = await mount(NoteFlatCard, { note, project: PROJECT, onClick: () => (cardClicks += 1) });
    const items = [...container.querySelectorAll('[data-testid="note-attachment-item"]')];
    expect(items.map((el) => el.getAttribute("data-preview-kind"))).toEqual(["image", "text", null]);
    // 图片：拦默认导航，开快速预览（附件 path 是服务器绝对路径 → absolute 目标，与聊天路径预览同层）
    let prevented = false;
    await act(async () => {
      const ev = new MouseEvent("click", { bubbles: true, cancelable: true });
      items[0].querySelector('[data-testid="note-attachment-item-link"]').dispatchEvent(ev);
      prevented = ev.defaultPrevented;
    });
    expect(prevented).toBe(true);
    expect(useUiStore.getState().quickPreview).toMatchObject({
      index: 0,
      // 同卡片的附件成组（2026-12-03 左右切换）：可预览的两项，无扩展名的不入组
      items: [
        { target: { kind: "absolute", path: png.path }, display: png.path, preview: "image" },
        { target: { kind: "absolute", path: ENTRY.path }, display: ENTRY.path, preview: "text" },
      ],
    });
    expect(cardClicks).toBe(0);
    // 下载图标：按项目定位、带 download 属性
    const dl = items[0].querySelector('[data-testid="note-attachment-item-download"]');
    expect(dl).not.toBeNull();
    expect(dl.getAttribute("href")).toBe(`/api/notes/attachments?project=%2Fp1&path=${encodeURIComponent(png.path)}`);
    expect(dl.hasAttribute("download")).toBe(true);
    // 无扩展名：不可预览 → 不拦默认（新标签页下载），不开预览；链接 title 为下载文案
    useUiStore.setState({ quickPreview: null });
    expect(items[2].querySelector('[data-testid="note-attachment-item-link"]').getAttribute("title")).toBe("下载附件");
    expect(items[0].querySelector('[data-testid="note-attachment-item-link"]').getAttribute("title")).toBe("预览");
  });
});
