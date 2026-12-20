// 聊天路径成组切换的收集规则（2026-12-04 回归：目录混进切换组，切到它时预览层因 not_a_file 关闭；
// 同日加跨消息切换）：同一条回复里带图标的文件进本消息组，目录/无扩展名（无图标）不进组，点哪个从哪个起；
// 所属消息行带 data-entry-key 时另收集会话组（已加载的全部助手回复，按消息顺序），目录同样不进；
// 预览层里不在消息列表内的链接没有会话组。范围切换按当前条目对齐游标并记住选择。
import { afterEach, beforeEach, expect, test } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { createElement } = await import("react");
const { Markdown } = await import("@/components/chat/markdown");
const { useUiStore } = await import("@/stores/ui");
const { useMessagesStore } = await import("@/stores/messages");
const { useSessionsStore } = await import("@/stores/sessions");
const { loadQuickPreviewScope } = await import("@/lib/file-target");

const SID = "s-preview-group";
const M1_TEXT = "看 /root/media-samples/images/a.png 和 /root/media-samples/images/b.jpg";
const M2_TEXT = "见 /root/media-samples/docs/demo.md 和 /root/media-samples/images/b.jpg，目录 /root/media-samples/ 不算";

function entries() {
  return [
    { id: "u1", type: "message", message: { role: "user", content: [{ type: "text", text: "/root/media-samples/images/user-mentioned.png" }] } },
    { id: "m1", type: "message", message: { role: "assistant", content: [{ type: "text", text: M1_TEXT }] } },
    { id: "m2", type: "message", message: { role: "assistant", content: [{ type: "text", text: M2_TEXT }] } },
  ];
}

async function mount(text: string, entryKey: string | null) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const body = entryKey === null ? createElement("div", { className: "md-body" }, createElement(Markdown, { text })) : createElement("div", { "data-entry-key": entryKey }, createElement("div", { className: "md-body" }, createElement(Markdown, { text })));
  await act(async () => {
    root.render(body);
  });
  return { root, container };
}

beforeEach(() => {
  localStorage.clear();
  useUiStore.setState({ quickPreview: null });
  useSessionsStore.setState({ selectedId: SID } as never);
  useMessagesStore.getState().setEntries(SID, entries() as never, null, null);
});

afterEach(() => {
  document.body.innerHTML = "";
  useUiStore.setState({ quickPreview: null });
  useMessagesStore.getState().clearSession(SID);
});

test("点文件链接：同回复内带图标的文件成组，目录与无扩展名路径不入组，索引从被点的那个起", async () => {
  const { root, container } = await mount(
    ["/root/media-samples/images/a.png", "/root/media-samples/images/b.jpg", "/root/media-samples/", "/root/media-samples/images/", "/root/media-samples/README.md"].join("\n\n"),
    null,
  );
  try {
    const links = Array.from(container.querySelectorAll<HTMLAnchorElement>("[data-testid='file-path-link']"));
    expect(links.map((a) => a.getAttribute("data-file-path"))).toEqual([
      "/root/media-samples/images/a.png",
      "/root/media-samples/images/b.jpg",
      "/root/media-samples/",
      "/root/media-samples/images/",
      "/root/media-samples/README.md",
    ]);
    await act(async () => {
      links[4].click();
    });
    const req = useUiStore.getState().quickPreview;
    expect(req?.scope).toBe("message");
    expect(req?.message.items.map((it) => it.display)).toEqual(["/root/media-samples/images/a.png", "/root/media-samples/images/b.jpg", "/root/media-samples/README.md"]);
    expect(req?.index).toBe(2);
    expect(req?.items[2].preview).toBe("text");
    expect(req?.items[2].entryId).toBeUndefined();
    // 不在消息列表里（没有 data-entry-key 行）→ 没有会话组
    expect(req?.session).toBeNull();
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

test("同一路径出现两次：点第二次出现的那一个，游标落在第二项", async () => {
  const { root, container } = await mount(["/root/media-samples/images/a.png", "/root/media-samples/images/b.jpg", "/root/media-samples/images/a.png"].join("\n\n"), null);
  try {
    const links = Array.from(container.querySelectorAll<HTMLAnchorElement>("[data-testid='file-path-link']"));
    await act(async () => {
      links[2].click();
    });
    expect(useUiStore.getState().quickPreview?.index).toBe(2);
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

test("跨消息：会话组按消息顺序收全部助手回复的可预览路径（用户消息与目录不进），切范围按当前条目对齐并记住选择", async () => {
  const { root, container } = await mount(M2_TEXT, "m2");
  try {
    const link = container.querySelector<HTMLAnchorElement>("[data-testid='file-path-link'][data-file-path='/root/media-samples/docs/demo.md']");
    expect(link).not.toBeNull();
    await act(async () => {
      link!.click();
    });
    const opened = useUiStore.getState().quickPreview!;
    expect(opened.scope).toBe("message");
    expect(opened.message?.items.map((it) => it.display)).toEqual(["/root/media-samples/docs/demo.md", "/root/media-samples/images/b.jpg"]);
    expect(opened.message?.index).toBe(0);
    expect(opened.message?.items[0].entryId).toBe("m2");
    // 2026-12-20 起会话范围 = 按出现顺序不去重（b.jpg 在 m1、m2 各算一条）
    expect(opened.session?.items.map((it) => [it.display, it.entryId])).toEqual([
      ["/root/media-samples/images/a.png", "m1"],
      ["/root/media-samples/images/b.jpg", "m1"],
      ["/root/media-samples/docs/demo.md", "m2"],
      ["/root/media-samples/images/b.jpg", "m2"],
    ]);
    expect(opened.session?.index).toBe(2);
    expect(opened.items).toBe(opened.message.items);

    await act(async () => {
      useUiStore.getState().setQuickPreviewScope("session");
    });
    const widened = useUiStore.getState().quickPreview!;
    expect(widened.scope).toBe("session");
    expect(widened.items).toBe(widened.session?.items);
    expect(widened.index).toBe(2);
    expect(loadQuickPreviewScope()).toBe("session");

    await act(async () => {
      useUiStore.getState().shiftQuickPreview(-1);
    });
    const moved = useUiStore.getState().quickPreview!;
    expect(moved.index).toBe(1);
    expect(moved.items[1].display).toBe("/root/media-samples/images/b.jpg");
    expect(moved.session?.index).toBe(1);
    expect(moved.message.index).toBe(0);

    await act(async () => {
      useUiStore.getState().setQuickPreviewScope("message");
    });
    const narrowed = useUiStore.getState().quickPreview!;
    expect(narrowed.scope).toBe("message");
    // 当前条目是 m1 的 b.jpg（同路径在 m2 也出现过）：按 entryId+display 对号，回本消息组时落在 m2 自己的 b.jpg
    expect(narrowed.items).toBe(narrowed.message.items);
    expect(narrowed.index).toBe(1);
    expect(narrowed.items[1].display).toBe("/root/media-samples/images/b.jpg");
    expect(loadQuickPreviewScope()).toBe("message");
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

test("上次选了会话范围：再点链接直接按会话范围打开，游标落在被点的项", async () => {
  localStorage.setItem("ul_omo_quick_preview_scope", "session");
  const { root, container } = await mount(M1_TEXT, "m1");
  try {
    const link = container.querySelector<HTMLAnchorElement>("[data-testid='file-path-link'][data-file-path='/root/media-samples/images/b.jpg']");
    await act(async () => {
      link!.click();
    });
    const req = useUiStore.getState().quickPreview!;
    expect(req.scope).toBe("session");
    expect(req.items.map((it) => it.display)).toEqual(["/root/media-samples/images/a.png", "/root/media-samples/images/b.jpg", "/root/media-samples/docs/demo.md", "/root/media-samples/images/b.jpg"]);
    expect(req.index).toBe(1);
    expect(req.message.index).toBe(1);
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});

test("切到会话范围且还有更早的消息：不自动往回翻历史（2026-12-11 改口径）；消息列表自己翻到更早的一页后，会话组跟着变长、游标对齐当前项", async () => {
  const originalFetch = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    fetched.push(url);
    // 2026-12-18 起点击先 stat：告诉链接“是文件”，才走开预览
    if (url.includes("/api/fs/abs/stat")) return new Response(JSON.stringify({ kind: "file", size: 1 }), { status: 200 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
  try {
    useMessagesStore.getState().setEntries(SID, entries() as never, null, null, { hasMore: true, oldestId: "u1" });
    const { root, container } = await mount(M2_TEXT, "m2");
    try {
      const link = container.querySelector<HTMLAnchorElement>("[data-testid='file-path-link'][data-file-path='/root/media-samples/docs/demo.md']");
      await act(async () => {
        link!.click();
      });
      // stat 回来后才开预览：冲刷几轮宏任务
      for (let i = 0; i < 5; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
      expect(useUiStore.getState().quickPreview?.session?.items.length).toBe(4);
      await act(async () => {
        useUiStore.getState().setQuickPreviewScope("session");
      });
      // 原先这里会按 ?before= 自动翻页；现在不发任何取数请求，会话组就是已加载的那 3 条（去重）
      for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 0));
      expect(fetched.some((u) => u.includes("before="))).toBe(false);
      let req = useUiStore.getState().quickPreview!;
      expect(req.scope).toBe("session");
      expect(req.items.map((it) => it.display)).toEqual(["/root/media-samples/images/a.png", "/root/media-samples/images/b.jpg", "/root/media-samples/docs/demo.md", "/root/media-samples/images/b.jpg"]);
      expect(req.index).toBe(2);
      // 消息列表自己往回翻了一页（预览层发现已加载窗口变了就重收会话组，这里直接调）：更早的那条排到最前，当前项对齐不丢
      await act(async () => {
        useMessagesStore.getState().prependEntries(
          SID,
          [
            {
              id: "o1",
              type: "message",
              message: { role: "assistant", content: [{ type: "text", text: "更早的一张 /root/media-samples/images/old.png" }] },
            },
          ] as never,
          { hasMore: false, oldestId: "o1" },
        );
        useUiStore.getState().refreshQuickPreviewSession();
      });
      req = useUiStore.getState().quickPreview!;
      expect(req.items.map((it) => [it.display, it.entryId])).toEqual([
        ["/root/media-samples/images/old.png", "o1"],
        ["/root/media-samples/images/a.png", "m1"],
        ["/root/media-samples/images/b.jpg", "m1"],
        ["/root/media-samples/docs/demo.md", "m2"],
        ["/root/media-samples/images/b.jpg", "m2"],
      ]);
      expect(req.index).toBe(3);
      expect(useMessagesStore.getState().bySession[SID]?.hasMore).toBe(false);
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});
