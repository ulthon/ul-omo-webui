// @ts-nocheck
// 添加项目弹框交互测试（2026-11-29 改版，OpenChamber 式联动）：happy-dom + react-dom/client
// 真实点击/键入；api 层 vi.mock（fsBrowse 按目录返回条目，addProject/listProjects/listSessions/
// createSession 可断言调用参数）。纯逻辑（输入解析/过滤/目标推导）走 add-project-logic.test.ts。
// 覆盖：起始目录 = 最近活跃项目上级目录；上一级行；符号链接行（链条图标、链接到已添加项目
// 标"已添加"）；输入过滤 + 新建提示；单击选中/再点进入；键盘（↑↓/空格/回车/Ctrl+回车）；
// 添加后：注册 → 刷新项目 → 关弹框 → 拉该项目会话 → 打开最近一个，没有就新建；
// 404 目录 → 创建并添加；EACCES → 权限提示 + 按钮禁用；添加失败回显。
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (!(globalThis as { window?: unknown }).window) {
  GlobalRegistrator.register();
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
  fsBrowse: vi.fn(),
  addProject: vi.fn(),
  listProjects: vi.fn(),
  listSessions: vi.fn(),
  createSession: vi.fn(),
}));

class MockApiError extends Error {
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

vi.mock("@/lib/api", () => ({ api: mocks, ApiError: MockApiError }));
vi.mock("@/lib/bootstrap", () => ({ loadProjectModels: vi.fn(() => Promise.resolve({})) }));

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { AddProjectDialog } = await import("@/components/layout/add-project-dialog");
const { useUiStore } = await import("@/stores/ui");
const { useSessionsStore } = await import("@/stores/sessions");

// ---------- 模拟目录 ----------
function dir(name: string, parent: string, opts = {}) {
  const path = `${parent}${name}`;
  return { name, path, hidden: name.startsWith("."), symlink: false, realPath: path, ...opts };
}
const DIRS = {
  "/": [dir("data", "/")],
  "/data/": [dir("projects", "/data/")],
  "/data/projects/": [
    dir("archive", "/data/projects/"),
    dir("glm-monitor", "/data/projects/"),
    dir("pool-link", "/data/projects/", { symlink: true, realPath: "/data/pool" }),
    dir("webui", "/data/projects/"),
  ],
  "/data/projects/webui/": [dir("server", "/data/projects/webui/"), dir("web", "/data/projects/webui/")],
  "/data/projects/archive/": [],
};
const SESSIONS = {
  "/data/projects/webui": [
    { id: "w1", project: "/data/projects/webui", title: "t", modified: "2026-11-20T00:00:00Z", archivedAt: null },
  ],
  "/data/pool": [
    { id: "s-old", project: "/data/pool", title: "旧的", modified: "2026-11-01T00:00:00Z", archivedAt: null },
    { id: "s-new", project: "/data/pool", title: "新的", modified: "2026-11-28T00:00:00Z", archivedAt: null },
    { id: "s-arch", project: "/data/pool", title: "归档的", modified: "2026-11-29T00:00:00Z", archivedAt: "2026-11-29T00:00:00Z" },
  ],
  "/data/projects/archive": [],
};

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
const onOpenChange = vi.fn();

beforeEach(() => {
  mocks.fsBrowse.mockReset();
  mocks.addProject.mockReset();
  mocks.listProjects.mockReset();
  mocks.listSessions.mockReset();
  mocks.createSession.mockReset();
  onOpenChange.mockReset();
  mocks.fsBrowse.mockImplementation(async (path) => {
    if (path === "/nope/x/") throw new MockApiError(404, "not_found", "路径不存在");
    if (path === "/locked/") return { entries: [], error: "eacces" };
    return { entries: DIRS[path] ?? [] };
  });
  mocks.listProjects.mockResolvedValue({ projects: [] });
  mocks.listSessions.mockImplementation(async ({ project }) => ({ project, archived: "false", sessions: SESSIONS[project] ?? [] }));
  mocks.createSession.mockResolvedValue({ session: { id: "fresh", sessionPath: "/tmp/fresh", durable: false } });
  useUiStore.setState({ projects: [{ projectPath: "/data/projects/webui", preferredModel: null }], drawerOpen: true });
  useSessionsStore.setState({
    byProject: { "/data/projects/webui": [{ id: "w1", project: "/data/projects/webui", title: "t", modified: "2026-11-20T00:00:00Z", archivedAt: null }] },
    selectedId: null,
    aliasIds: {},
    pendingIds: {},
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  root.unmount();
  container.remove();
});

async function mount(): Promise<void> {
  await act(async () => {
    root.render(createElement(AddProjectDialog, { open: true, onOpenChange }));
    await flush();
  });
}
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
// Radix Dialog 经 Portal 挂在 document.body，不在 container 内
const $ = (sel: string) => document.querySelector(sel);
const rowNames = () => [...document.querySelectorAll('[data-testid^="add-project-row-"] .flex-1')].map((n) => n.textContent);
const row = (name: string) => $(`[data-testid="add-project-row-${name}"]`);
const target = () => $("[data-testid='add-project-target']").textContent.trim();
const submitLabel = () => $("[data-testid='add-project-submit']").textContent.trim();
const submitDisabled = () => $("[data-testid='add-project-submit']").disabled;
const input = () => $("[data-testid='add-project-path']");
const listText = () => $("[data-testid='add-project-list']").textContent.replace(/\s+/g, " ");

async function type(value: string): Promise<void> {
  await act(async () => {
    const el = input();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
  });
}
async function key(k: string, opts = {}): Promise<void> {
  await act(async () => {
    input().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...opts }));
    await flush();
  });
}
async function click(el: Element | null): Promise<void> {
  await act(async () => {
    el?.click();
    await flush();
  });
}
async function settle(): Promise<void> {
  await act(async () => {
    await flush();
    await flush();
    await flush();
  });
}

describe("添加项目弹框", () => {
  test("初始：起始目录 = 最近活跃项目的上级目录；上一级行；已添加与符号链接行；按钮指向当前目录", async () => {
    await mount();
    expect(mocks.fsBrowse.mock.calls.at(-1)?.[0]).toBe("/data/projects/");
    expect(input().value).toBe("/data/projects/");
    const up = $("[data-testid='add-project-up']");
    expect(up).not.toBeNull();
    expect(up.textContent).toContain("上一级");
    expect(up.textContent).toContain("/data/");
    expect(rowNames()).toEqual(["archive", "glm-monitor", "pool-link", "webui"]);
    // webui 已添加（按 realPath 比对注册集合）
    expect(row("webui").textContent).toContain("已添加");
    expect(row("webui").getAttribute("aria-selected")).toBe("false");
    // pool-link：指向目录的符号链接，未添加，链条图标 + 悬停提示真实路径
    expect(row("pool-link").querySelector('svg[class*="link"]')).not.toBeNull();
    expect(row("pool-link").getAttribute("title")).toBe("链接到 /data/pool");
    expect(row("pool-link").textContent).not.toContain("已添加");
    expect(row("archive").querySelector('svg[class*="folder"]')).not.toBeNull();
    // 首行高亮（键盘起点），无选中：目标 = 当前目录
    expect(row("archive").getAttribute("data-active")).toBe("true");
    expect(target()).toBe("添加 /data/projects/");
    expect(submitLabel()).toBe("添加");
    expect(submitDisabled()).toBe(false);
  });

  test("输入过滤：根路径输入切到该目录并按末段过滤；无匹配 → 新建提示 + 创建并添加", async () => {
    await mount();
    await type("/data/projects/glm-mon");
    expect(mocks.fsBrowse.mock.calls.at(-1)?.[0]).toBe("/data/projects/");
    expect(rowNames()).toEqual(["glm-monitor"]);
    // 过滤词只缩小列表；按钮盯的是输入的完整路径：glm-mon 本身不存在 → 新建（OpenChamber 同口径）
    expect(target()).toBe("新建 /data/projects/glm-mon 并添加");
    expect(submitLabel()).toBe("创建并添加");
    // 输入到完整目录名 → 存在 → 添加
    await type("/data/projects/glm-monitor");
    expect(target()).toBe("添加 /data/projects/glm-monitor");
    expect(submitLabel()).toBe("添加");
    await type("/data/projects/we");
    // 过滤词 we 命中 webui（前缀）但 we 本身不存在 → 目标是新建 we
    expect(rowNames()).toEqual(["webui"]);
    expect(target()).toBe("新建 /data/projects/we 并添加");
    expect(submitLabel()).toBe("创建并添加");
    await type("/data/projects/zzz");
    expect(rowNames()).toEqual([]);
    expect(listText()).toContain("没有叫 zzz 的文件夹，将会创建");
    // 非根路径输入 = 当前目录内过滤
    await type("/data/projects/");
    await type("ar");
    expect(rowNames()).toEqual(["archive"]);
    expect(input().value).toBe("ar");
    expect(target()).toBe("新建 /data/projects/ar 并添加");
  });

  test("单击选中 → 按钮指向它；再点已选中的行 → 进入；上一级行回退", async () => {
    await mount();
    await click(row("archive"));
    expect(row("archive").getAttribute("aria-selected")).toBe("true");
    expect(row("archive").getAttribute("data-selected")).toBe("true");
    expect(target()).toBe("添加 /data/projects/archive");
    expect(submitLabel()).toBe("添加");
    expect(mocks.fsBrowse).toHaveBeenCalledTimes(1);
    await click(row("archive"));
    expect(input().value).toBe("/data/projects/archive/");
    expect(mocks.fsBrowse.mock.calls.at(-1)?.[0]).toBe("/data/projects/archive/");
    expect(listText()).toContain("空目录");
    expect(rowNames()).toEqual([]);
    await click($("[data-testid='add-project-up']"));
    expect(input().value).toBe("/data/projects/");
    expect(rowNames()).toEqual(["archive", "glm-monitor", "pool-link", "webui"]);
    // 选中态随导航清掉
    expect(row("archive").getAttribute("aria-selected")).toBe("false");
    expect(target()).toBe("添加 /data/projects/");
  });

  test("键盘：↓ 移高亮、回车进入高亮行、空格选中高亮行、Ctrl+回车 = 添加", async () => {
    await mount();
    await key("ArrowDown");
    expect(row("glm-monitor").getAttribute("data-active")).toBe("true");
    await key("Enter");
    expect(input().value).toBe("/data/projects/glm-monitor/");
    await key("ArrowUp", { ctrlKey: true });
    expect(input().value).toBe("/data/projects/");
    await key(" ");
    expect(row("archive").getAttribute("aria-selected")).toBe("true");
    expect(target()).toBe("添加 /data/projects/archive");
    mocks.addProject.mockResolvedValue({ ok: true, project: { projectPath: "/data/projects/archive" } });
    await key("Enter", { ctrlKey: true });
    expect(mocks.addProject).toHaveBeenCalledWith("/data/projects/archive", false);
  });

  test("添加后：注册 → 刷新项目 → 关弹框 → 拉该项目会话 → 打开最近一个未归档会话（不新建）", async () => {
    await mount();
    mocks.addProject.mockResolvedValue({ ok: true, project: { projectPath: "/data/pool" } });
    mocks.listProjects.mockResolvedValue({ projects: [{ projectPath: "/data/pool", preferredModel: null }] });
    await click(row("pool-link"));
    expect(target()).toBe("添加 /data/projects/pool-link");
    await click($("[data-testid='add-project-submit']"));
    await settle();
    expect(mocks.addProject).toHaveBeenCalledWith("/data/projects/pool-link", false);
    expect(mocks.listProjects).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(useUiStore.getState().projects.map((p) => p.projectPath)).toEqual(["/data/pool"]);
    expect(mocks.listSessions).toHaveBeenCalledWith({ project: "/data/pool", archived: "false" });
    expect(useSessionsStore.getState().selectedId).toBe("s-new");
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(useUiStore.getState().drawerOpen).toBe(false);
  });

  test("添加后：项目没有会话 → 新建会话并选中", async () => {
    await mount();
    mocks.addProject.mockResolvedValue({ ok: true, project: { projectPath: "/data/projects/archive" } });
    await click(row("archive"));
    await click($("[data-testid='add-project-submit']"));
    await settle();
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.createSession.mock.calls.at(-1)?.[0]).toMatchObject({ project: "/data/projects/archive" });
    expect(useSessionsStore.getState().selectedId).toBe("fresh");
  });

  test("已添加的目标：按钮变“开启会话”，点击同样走注册（幂等）+ 打开会话", async () => {
    await mount();
    await click(row("webui"));
    expect(target()).toBe("已添加：/data/projects/webui");
    expect(submitLabel()).toBe("开启会话");
    mocks.addProject.mockResolvedValue({ ok: true, project: { projectPath: "/data/projects/webui" } });
    await click($("[data-testid='add-project-submit']"));
    await settle();
    expect(mocks.addProject).toHaveBeenCalledWith("/data/projects/webui", false);
    expect(useSessionsStore.getState().selectedId).toBe("w1");
  });

  test("目录不存在（404）：提示将创建，按钮创建并添加 → addProject(create:true)", async () => {
    await mount();
    await type("/nope/x/");
    expect(listText()).toContain("没有叫 x 的文件夹，将会创建");
    expect(target()).toBe("新建 /nope/x/ 并添加");
    expect(submitLabel()).toBe("创建并添加");
    mocks.addProject.mockResolvedValue({ ok: true, project: { projectPath: "/nope/x" } });
    await click($("[data-testid='add-project-submit']"));
    await settle();
    expect(mocks.addProject).toHaveBeenCalledWith("/nope/x/", true);
  });

  test("目录不可读：权限提示 + 重试，按钮禁用，上一级行仍在", async () => {
    await mount();
    await type("/locked/");
    expect(listText()).toContain("需要访问权限");
    expect($("[data-testid='add-project-retry']")).not.toBeNull();
    expect(submitDisabled()).toBe(true);
    expect($("[data-testid='add-project-up']")).not.toBeNull();
    const before = mocks.fsBrowse.mock.calls.length;
    await click($("[data-testid='add-project-retry']"));
    expect(mocks.fsBrowse.mock.calls.length).toBe(before + 1);
  });

  test("添加失败：错误回显，弹框不关", async () => {
    await mount();
    mocks.addProject.mockRejectedValue(new MockApiError(403, "mkdir_forbidden", "父级目录不可写：/data"));
    await click(row("archive"));
    await click($("[data-testid='add-project-submit']"));
    await settle();
    expect($("[data-testid='add-project-error']").textContent).toContain("目录不可写");
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(submitDisabled()).toBe(false);
    expect(submitLabel()).toBe("添加");
  });

  test("添加后自动新建期间：项目在建会话锁中（侧栏据此转圈），建完释放", async () => {
    await mount();
    let resolve!: (v: unknown) => void;
    mocks.createSession.mockImplementation(() => new Promise((r) => (resolve = r)));
    mocks.addProject.mockResolvedValue({ ok: true, project: { projectPath: "/data/projects/archive" } });
    await click(row("archive"));
    await click($("[data-testid='add-project-submit']"));
    await settle();
    expect(useSessionsStore.getState().creatingSessions["/data/projects/archive"]).toBe(true);
    resolve({ session: { id: "fresh2", sessionPath: "/tmp/fresh2", durable: false } });
    await settle();
    expect(useSessionsStore.getState().creatingSessions["/data/projects/archive"]).toBeUndefined();
    expect(useSessionsStore.getState().selectedId).toBe("fresh2");
  });

  test("取消：onOpenChange(false)", async () => {
    await mount();
    await click($("[data-testid='add-project-cancel']"));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
