// 聊天路径成组切换的收集规则（2026-12-04 回归：目录混进切换组，切到它时预览层因 not_a_file 关闭）：
// 同一条回复里带图标的文件进组，目录/无扩展名（无图标）不进组；点哪个从哪个起。
import { afterEach, expect, test } from "vitest";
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

afterEach(() => {
  document.body.innerHTML = "";
  useUiStore.setState({ quickPreview: null });
});

test("点文件链接：同回复内带图标的文件成组，目录与无扩展名路径不入组，索引从被点的那个起", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const text = [
    "/root/media-samples/images/a.png",
    "/root/media-samples/images/b.jpg",
    "/root/media-samples/",
    "/root/media-samples/images/",
    "/root/media-samples/README.md",
  ].join("\n\n");
  try {
    await act(async () => {
      root.render(createElement(Markdown, { text }));
    });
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
    expect(req?.items.map((it) => it.display)).toEqual(["/root/media-samples/images/a.png", "/root/media-samples/images/b.jpg", "/root/media-samples/README.md"]);
    expect(req?.index).toBe(2);
    expect(req?.items[2].preview).toBe("text");
  } finally {
    await act(async () => {
      root.unmount();
    });
  }
});
