// 添加项目弹框纯逻辑单测（2026-11-29 改版）：输入解析（浏览目录 + 过滤词）、上一级、
// 列表过滤、目标状态推导、起始目录。组件交互走 add-project-dialog.test.tsx。
import { describe, expect, test } from "vitest";
import type { FsBrowseEntry } from "@/lib/api";
import {
  deriveTarget,
  filterEntries,
  initialBrowseDir,
  isRootedQuery,
  leafOf,
  parentDir,
  resolveBrowseQuery,
} from "@/components/layout/add-project-logic";

function entry(name: string, dir: string, opts: Partial<FsBrowseEntry> = {}): FsBrowseEntry {
  const path = `${dir}${name}`;
  return { name, path, hidden: name.startsWith("."), symlink: false, realPath: path, ...opts };
}

describe("resolveBrowseQuery（输入 → 浏览目录 + 过滤词）", () => {
  test("根路径输入：最后一段分隔符之前为目录、之后为过滤词；尾随分隔符 = 无过滤词", () => {
    expect(resolveBrowseQuery("/data/proj", "/")).toEqual({ dir: "/data/", leaf: "proj" });
    expect(resolveBrowseQuery("/data/", "/")).toEqual({ dir: "/data/", leaf: "" });
    expect(resolveBrowseQuery("/", "/")).toEqual({ dir: "/", leaf: "" });
    expect(resolveBrowseQuery("/data", "/")).toEqual({ dir: "/", leaf: "data" });
  });

  test("非根路径输入 = 当前目录内过滤（整段输入都是过滤词）", () => {
    expect(resolveBrowseQuery("pro", "/data/projects/")).toEqual({ dir: "/data/projects/", leaf: "pro" });
    expect(resolveBrowseQuery("", "/data/projects/")).toEqual({ dir: "/data/projects/", leaf: "" });
  });

  test("Windows 盘符 / UNC 形态：反斜杠归一后切分", () => {
    expect(resolveBrowseQuery("D:\\projects\\web", "/")).toEqual({ dir: "D:/projects/", leaf: "web" });
    expect(resolveBrowseQuery("D:\\", "/")).toEqual({ dir: "D:/", leaf: "" });
    expect(resolveBrowseQuery("\\\\srv\\share\\x", "/")).toEqual({ dir: "\\\\srv/share/", leaf: "x" });
  });

  test("POSIX 路径里的反斜杠是普通字符，不当分隔符", () => {
    expect(resolveBrowseQuery("/data/we\\ird", "/")).toEqual({ dir: "/data/", leaf: "we\\ird" });
  });

  test("isRootedQuery 形态判定", () => {
    expect(isRootedQuery("/x")).toBe(true);
    expect(isRootedQuery("D:/x")).toBe(true);
    expect(isRootedQuery("D:\\x")).toBe(true);
    expect(isRootedQuery("\\\\srv\\share")).toBe(true);
    expect(isRootedQuery("relative")).toBe(false);
    expect(isRootedQuery("~/x")).toBe(false);
  });
});

describe("parentDir / leafOf", () => {
  test("上一级带尾分隔符；文件系统根、盘根、UNC 共享根无上一级", () => {
    expect(parentDir("/data/projects/")).toBe("/data/");
    expect(parentDir("/data/")).toBe("/");
    expect(parentDir("/")).toBeNull();
    expect(parentDir("D:/projects/")).toBe("D:/");
    expect(parentDir("D:/")).toBeNull();
    expect(parentDir("\\\\srv/share/")).toBeNull();
    expect(parentDir("\\\\srv/share/sub/")).toBe("\\\\srv/share/");
  });

  test("最后一段（空 = 根）", () => {
    expect(leafOf("/data/projects/ul-omo-webui")).toBe("ul-omo-webui");
    expect(leafOf("/data/projects/")).toBe("projects");
    expect(leafOf("/")).toBe("/");
  });
});

describe("filterEntries（过滤词前缀匹配 + 隐藏目录开关）", () => {
  const ALL = [
    entry("zoo", "/root/"),
    entry(".cache", "/root/"),
    entry("projects", "/root/"),
    entry("probe", "/root/"),
  ];

  test("无过滤词：全部非隐藏目录，名称序保持", () => {
    expect(filterEntries(ALL, "", false).map((e) => e.name)).toEqual(["zoo", "projects", "probe"]);
  });

  test("过滤词前缀匹配不分大小写", () => {
    expect(filterEntries(ALL, "PRO", false).map((e) => e.name)).toEqual(["projects", "probe"]);
  });

  test("隐藏目录：开关打开显示；过滤词以 . 开头时也显示", () => {
    expect(filterEntries(ALL, "", true).map((e) => e.name)).toEqual(["zoo", ".cache", "projects", "probe"]);
    expect(filterEntries(ALL, ".c", false).map((e) => e.name)).toEqual([".cache"]);
  });
});

describe("deriveTarget（底部按钮状态）", () => {
  const registered = new Set(["/data/projects/webui"]);
  const base = {
    targetRealPath: null,
    registered,
    dirExists: true,
    dirEntries: [] as FsBrowseEntry[],
    denied: false,
    loading: false,
  };

  test("加载中 / 被拒 → none", () => {
    expect(deriveTarget({ ...base, target: "/x", leaf: "", loading: true }).kind).toBe("none");
    expect(deriveTarget({ ...base, target: "/x", leaf: "", denied: true }).kind).toBe("none");
  });

  test("目标目录本身（leaf 空）：存在 → add；目录不存在（404）→ create", () => {
    expect(deriveTarget({ ...base, target: "/data/projects/", leaf: "" })).toMatchObject({ kind: "add", name: "projects" });
    expect(deriveTarget({ ...base, target: "/nope/x/", leaf: "", dirExists: false }).kind).toBe("create");
  });

  test("过滤词：在当前目录条目里（含隐藏）→ add；找不到 → create", () => {
    const dirEntries = [entry("glm", "/data/projects/"), entry(".hidden", "/data/projects/")];
    expect(deriveTarget({ ...base, target: "/data/projects/glm", leaf: "glm", dirEntries }).kind).toBe("add");
    expect(deriveTarget({ ...base, target: "/data/projects/.hidden", leaf: ".hidden", dirEntries }).kind).toBe("add");
    expect(deriveTarget({ ...base, target: "/data/projects/new", leaf: "new", dirEntries }).kind).toBe("create");
  });

  test("已添加：选中行按 realPath 比对（符号链接到已添加项目也算），输入路径按字面比对 → open", () => {
    const link = entry("link", "/home/u/", { symlink: true, realPath: "/data/projects/webui" });
    expect(deriveTarget({ ...base, target: link.path, leaf: "", targetRealPath: link.realPath })).toMatchObject({
      kind: "open",
      registeredPath: "/data/projects/webui",
    });
    expect(deriveTarget({ ...base, target: "/data/projects/webui", leaf: "webui" }).kind).toBe("open");
    // 未注册的链接路径按字面比对不命中：在当前目录条目里 → add
    const dirEntries = [entry("link", "/home/u/", { symlink: true, realPath: "/data/other" })];
    expect(deriveTarget({ ...base, target: "/home/u/link", leaf: "link", dirEntries }).kind).toBe("add");
  });

  test("选中行必然存在：即使当前目录标记不存在也按 add", () => {
    const row = entry("x", "/nope/", { realPath: "/nope/x" });
    expect(deriveTarget({ ...base, target: row.path, leaf: "", targetRealPath: row.realPath, dirExists: false }).kind).toBe("add");
  });
});

describe("initialBrowseDir（起始目录 = 最近活跃项目的上级目录）", () => {
  test("取活跃键最大的项目的上级；无活跃记录/无项目 → 根", () => {
    expect(
      initialBrowseDir([
        { project: "/data/projects/a", lastActive: "2026-11-01T00:00:00Z" },
        { project: "/home/u/b", lastActive: "2026-11-28T00:00:00Z" },
        { project: "/data/projects/c", lastActive: null },
      ]),
    ).toBe("/home/u/");
    expect(initialBrowseDir([{ project: "/data/projects/a", lastActive: null }])).toBe("/");
    expect(initialBrowseDir([])).toBe("/");
  });

  test("根下的项目：上级 = 根", () => {
    expect(initialBrowseDir([{ project: "/x", lastActive: "2026-11-01T00:00:00Z" }])).toBe("/");
  });
});
