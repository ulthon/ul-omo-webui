// @ts-nocheck
// 右栏「定位到消息」后的路径着色（2026-12-20）：跳到的条目里只点亮目标键一致的那条路径链接
// （相对/绝对写法按 resolveFileTarget 对号），同一条消息里其他路径不动；到时自动摘掉；连点先清上一次。
import { describe, expect, test, beforeEach, afterEach, vi } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}

const { flashPathInEntry, clearPathFlash, PATH_FLASH_MS } = await import("../path-flash");

const PROJECT = "/p1";

function link(raw: string): HTMLElement {
  const a = document.createElement("a");
  a.setAttribute("data-file-path", raw);
  a.href = "#";
  a.textContent = raw;
  return a;
}

function entry(key: string, raws: string[]): HTMLElement {
  const div = document.createElement("div");
  div.setAttribute("data-entry-key", key);
  for (const raw of raws) div.appendChild(link(raw));
  return div;
}

describe("定位后路径着色", () => {
  let root: HTMLElement;
  beforeEach(() => {
    root = document.createElement("div");
    document.body.appendChild(root);
    clearPathFlash();
  });
  afterEach(() => {
    clearPathFlash();
    root.remove();
    vi.useRealTimers();
  });

  test("只点亮目标键一致的那条（相对写法对上项目目标），另一条不动；到时摘掉", () => {
    vi.useFakeTimers();
    root.appendChild(entry("e1", ["package.json", "/p1/other.txt"]));
    const [pkg, other] = Array.from(root.querySelectorAll("a"));
    flashPathInEntry(root, "e1", { kind: "project", project: PROJECT, path: "package.json" }, "package.json", PROJECT);
    expect(pkg.hasAttribute("data-path-flash")).toBe(true);
    expect(other.hasAttribute("data-path-flash")).toBe(false);
    vi.advanceTimersByTime(PATH_FLASH_MS - 1);
    expect(pkg.hasAttribute("data-path-flash")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(pkg.hasAttribute("data-path-flash")).toBe(false);
  });

  test("工具卡片里的绝对路径与右栏条目的项目内目标是同一条：按目标键命中", () => {
    root.appendChild(entry("e2", ["/p1/docs/README.md", "/p1/docs/x.md"]));
    const [readme, x] = Array.from(root.querySelectorAll("a"));
    flashPathInEntry(root, "e2", { kind: "project", project: PROJECT, path: "docs/README.md" }, "/p1/docs/README.md", PROJECT);
    expect(readme.hasAttribute("data-path-flash")).toBe(true);
    expect(x.hasAttribute("data-path-flash")).toBe(false);
  });

  test("条目不在 DOM：等它出现再点亮（虚拟行异步重挂）；连点先清上一次", async () => {
    root.appendChild(entry("e3", ["a.txt"]));
    const [a] = Array.from(root.querySelectorAll("a"));
    flashPathInEntry(root, "e3", { kind: "project", project: PROJECT, path: "a.txt" }, "a.txt", PROJECT);
    expect(a.hasAttribute("data-path-flash")).toBe(true);
    // 第二次定位到尚未挂载的条目 e4：第一次的着色立即清掉，e4 出现后点亮
    flashPathInEntry(root, "e4", { kind: "project", project: PROJECT, path: "b.txt" }, "b.txt", PROJECT);
    expect(a.hasAttribute("data-path-flash")).toBe(false);
    root.appendChild(entry("e4", ["b.txt"]));
    const [b] = Array.from(root.querySelectorAll('[data-entry-key="e4"] a'));
    // rAF 轮询：等最多 MAX_TRIES 帧
    for (let i = 0; i < 50 && !b.hasAttribute("data-path-flash"); i++) {
      await new Promise((r) => requestAnimationFrame(() => r()));
    }
    expect(b.hasAttribute("data-path-flash")).toBe(true);
  });
});
