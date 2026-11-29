// 目录浏览端点单测（todo 7，W5 todo 14 放开到文件系统根）：GET /api/fs/browse
// 覆盖：正常列出（真目录 + 指向目录的符号链接，附 realPath/symlink）、默认根（工厂注入 base，
// 不依赖环境）、注入 base 缺省、出界 403、符号链接出界 403（且越界链接不入列表）、隐藏目录标注、
// 目录级 EACCES 空+标注、entry 级失败跳过（悬空 symlink / 指向文件）、malformed 输入
// （NUL/不存在/非目录/空串）、根特例前缀（/data 直达）、不再合成 ".."、symlink realpath 归一。
import { describe, expect, test } from "vitest";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createFsRoutes, fsErrorCode, listWinDrives } from "../src/api/routes-fs";
import type { ApiDeps } from "../src/api/deps";

// browse 端点不触 meta/engines（纯文件系统只读）：类型面要求的空依赖占位
const deps = { meta: null, engines: null } as unknown as ApiDeps;

function buildApp(browseHome?: string): Hono {
  const app = new Hono();
  app.route("/", createFsRoutes(deps, browseHome));
  return app;
}

function makeTempRoot(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(root: string): void {
  rmSync(root, { recursive: true, force: true });
}

interface BrowseEntry {
  name: string;
  path: string;
  hidden: boolean;
  symlink: boolean;
  realPath: string;
}

describe("GET /api/fs/browse", () => {
  test("正常列出：真目录 + 指向目录的符号链接（附 realPath），文件/悬空/指向文件的链接跳过", async () => {
    const root = makeTempRoot("fs-browse-list-");
    try {
      mkdirSync(join(root, "alpha"));
      mkdirSync(join(root, "beta"));
      mkdirSync(join(root, ".hidden-dir"));
      writeFileSync(join(root, "file.txt"), "x");
      // 悬空 symlink（stat 失败）与指向文件的 symlink：均不收录
      symlinkSync(join(root, "missing"), join(root, "dangling"));
      symlinkSync(join(root, "file.txt"), join(root, "file-link"));
      // 指向目录的符号链接：收录，path 保留链接路径，realPath 为归一后的目标
      symlinkSync(join(root, "beta"), join(root, "beta-link"));

      const res = await buildApp(root).request(
        `/api/fs/browse?path=${encodeURIComponent(root)}`,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { entries: BrowseEntry[] };
      const names = body.entries.map((e) => e.name).sort();
      expect(names).toEqual([".hidden-dir", "alpha", "beta", "beta-link"]);
      const alpha = body.entries.find((e) => e.name === "alpha");
      expect(alpha).toEqual({ name: "alpha", path: join(root, "alpha"), hidden: false, symlink: false, realPath: join(root, "alpha") });
      const hidden = body.entries.find((e) => e.name === ".hidden-dir");
      expect(hidden).toEqual({
        name: ".hidden-dir",
        path: join(root, ".hidden-dir"),
        hidden: true,
        symlink: false,
        realPath: join(root, ".hidden-dir"),
      });
      const link = body.entries.find((e) => e.name === "beta-link");
      expect(link).toEqual({ name: "beta-link", path: join(root, "beta-link"), hidden: false, symlink: true, realPath: join(root, "beta") });
    } finally {
      cleanup(root);
    }
  });

  test("path 缺省 = 注入的 home base（工厂参数，不 mock 全局）", async () => {
    const home = makeTempRoot("fs-browse-home-");
    try {
      mkdirSync(join(home, "projects"));
      mkdirSync(join(home, ".config"));
      writeFileSync(join(home, "note.txt"), "x");

      const res = await buildApp(home).request("/api/fs/browse");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { entries: BrowseEntry[] };
      const names = body.entries.map((e) => e.name).sort();
      expect(names).toEqual([".config", "projects"]);
    } finally {
      cleanup(home);
    }
  });

  test("?path= 空串等价缺省（列 base 本身）", async () => {
    const home = makeTempRoot("fs-browse-empty-");
    try {
      mkdirSync(join(home, "solo"));
      const res = await buildApp(home).request("/api/fs/browse?path=");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { entries: BrowseEntry[] };
      expect(body.entries.map((e) => e.name)).toEqual(["solo"]);
    } finally {
      cleanup(home);
    }
  });

  test("相对路径相对 base 解析（不再合成 .. 行，上行导航由前端自渲染）", async () => {
    const root = makeTempRoot("fs-browse-rel-");
    try {
      mkdirSync(join(root, "parent"));
      mkdirSync(join(root, "parent", "child"));
      const res = await buildApp(root).request("/api/fs/browse?path=parent");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { entries: BrowseEntry[] };
      expect(body.entries.map((e) => e.name)).toEqual(["child"]);
      expect(body.entries[0]?.path).toBe(join(root, "parent", "child"));
    } finally {
      cleanup(root);
    }
  });

  test("越界 403：../ 逃逸（resolve 包含性）", async () => {
    const root = makeTempRoot("fs-browse-escape-");
    try {
      const res = await buildApp(root).request(
        `/api/fs/browse?path=${encodeURIComponent("../../")}`,
      );
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("path_escape");
    } finally {
      cleanup(root);
    }
  });

  test("符号链接出界 403（单次 realpath 复核），且越界链接不出现在父目录列表", async () => {
    const root = makeTempRoot("fs-browse-symlink-");
    try {
      symlinkSync("/etc", join(root, "out-link"));
      const res = await buildApp(root).request(
        `/api/fs/browse?path=${encodeURIComponent(join(root, "out-link"))}`,
      );
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("path_escape");
      const list = await buildApp(root).request(`/api/fs/browse?path=${encodeURIComponent(root)}`);
      const listed = (await list.json()) as { entries: BrowseEntry[] };
      expect(listed.entries.some((e) => e.name === "out-link")).toBe(false);
    } finally {
      cleanup(root);
    }
  });

  test("绝对路径注入 403：?path=/etc/../", async () => {
    const root = makeTempRoot("fs-browse-abs-");
    try {
      const res = await buildApp(root).request("/api/fs/browse?path=/etc/../");
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("path_escape");
    } finally {
      cleanup(root);
    }
  });

  test("目录级 EACCES：200 空 entries + error 标注（root 环境构造失效时如实跳过）", async () => {
    const root = makeTempRoot("fs-browse-eacces-");
    const locked = join(root, "locked");
    try {
      mkdirSync(locked);
      chmodSync(locked, 0o000);
      // root 绕过目录权限检查：构造失效则端到端场景跳过（QA 记录），
      // EACCES → 标注的映射逻辑由 fsErrorCode 纯函数测试覆盖
      let constructed = false;
      try {
        readdirSync(locked);
      } catch (err) {
        constructed = fsErrorCode(err) === "eacces";
      }
      if (!constructed) {
        console.log("EACCES 端到端构造不可用（root 环境绕过目录权限），跳过");
        return;
      }
      const res = await buildApp(root).request(
        `/api/fs/browse?path=${encodeURIComponent(locked)}`,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { entries: BrowseEntry[]; error?: string };
      expect(body.entries).toEqual([]);
      expect(body.error).toBe("eacces");
    } finally {
      chmodSync(locked, 0o755);
      cleanup(root);
    }
  });

  test("fsErrorCode：EACCES 映射为 eacces 标注，其余不标注", () => {
    const eacces = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const enoent = Object.assign(new Error("no such file"), { code: "ENOENT" });
    expect(fsErrorCode(eacces)).toBe("eacces");
    expect(fsErrorCode(enoent)).toBeNull();
    expect(fsErrorCode(new Error("plain"))).toBeNull();
    expect(fsErrorCode("not an error object")).toBeNull();
  });

  // ---------- win32 盘符枚举（stat 注入伪造盘；真实 Windows 行为走端到端 QA） ----------

  test("listWinDrives：存在的盘收录（A:\ 形态）、不存在/无介质/非目录跳过", () => {
    const present = new Set(["A:\\", "C:\\", "D:\\", "Z:\\"]);
    const fakeStat = (p: string): { isDirectory(): boolean } => {
      if (present.has(p)) return { isDirectory: () => true };
      if (p === "E:\\") return { isDirectory: () => false }; // 比如 BitLocker 挂载点之类非目录
      if (p === "F:\\") throw Object.assign(new Error("no media"), { code: "EIO" }); // 无介质光驱
      throw Object.assign(new Error("no such drive"), { code: "ENOENT" });
    };
    const drives = listWinDrives(fakeStat);
    expect(drives.map((d) => d.name)).toEqual(["A:\\", "C:\\", "D:\\", "Z:\\"]);
    expect(drives[1]).toEqual({ name: "C:\\", path: "C:\\", hidden: false, symlink: false, realPath: "C:\\" });
  });

  test("malformed：NUL 字节 400", async () => {
    const root = makeTempRoot("fs-browse-nul-");
    try {
      const res = await buildApp(root).request(
        `/api/fs/browse?path=${encodeURIComponent("a\0b")}`,
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("invalid_path");
    } finally {
      cleanup(root);
    }
  });

  test("malformed：超长路径 400", async () => {
    const root = makeTempRoot("fs-browse-long-");
    try {
      const res = await buildApp(root).request(`/api/fs/browse?path=${"a".repeat(5000)}`);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("invalid_path");
    } finally {
      cleanup(root);
    }
  });

  test("目标不存在 404", async () => {
    const root = makeTempRoot("fs-browse-404-");
    try {
      const res = await buildApp(root).request(
        `/api/fs/browse?path=${encodeURIComponent(join(root, "nope"))}`,
      );
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("not_found");
    } finally {
      cleanup(root);
    }
  });

  test("目标是文件 400 not_a_directory", async () => {
    const root = makeTempRoot("fs-browse-file-");
    try {
      writeFileSync(join(root, "f.txt"), "x");
      const res = await buildApp(root).request(
        `/api/fs/browse?path=${encodeURIComponent(join(root, "f.txt"))}`,
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("not_a_directory");
    } finally {
      cleanup(root);
    }
  });

  // ---------- W5 todo 14：base 放开到文件系统根 ----------

  test("根 base：缺省列出文件系统根且列表无 ..", async () => {
    // 不注入 browseHome → base = realpath("/") = "/"（本 todo 的新缺省）
    const res = await buildApp().request("/api/fs/browse");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { entries: BrowseEntry[] };
    expect(body.entries.some((e) => e.name === "..")).toBe(false);
    // /tmp 是 Linux 必有目录：根列表按 realpath 拼接绝对路径
    const tmp = body.entries.find((e) => e.name === "tmp");
    expect(tmp?.path).toBe("/tmp");
  });

  test("回归锚点：根 base 下绝对路径 /data 直达（前缀特例，不得写成 //）", async () => {
    // base="/" 时 prefix 必须取 "/" 本身；若误用 base + "/" = "//"，/data 会被误判逃逸 403
    const res = await buildApp().request("/api/fs/browse?path=/data");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { entries: BrowseEntry[] };
    // 工作区所在目录必然存在；非根目录不再合成 ..
    expect(body.entries.some((e) => e.name === "..")).toBe(false);
    const projects = body.entries.find((e) => e.name === "projects");
    expect(projects?.path).toBe("/data/projects");
  });

  test("根 base 下显式 path=/ 等价缺省（根列表同样无 ..）", async () => {
    const res = await buildApp().request("/api/fs/browse?path=%2F");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { entries: BrowseEntry[] };
    expect(body.entries.some((e) => e.name === "..")).toBe(false);
  });

  test("symlink 目标经 realpath 归一后正常列出（子条目 path 按真实父目录拼接）", async () => {
    const target = makeTempRoot("fs-browse-link-target-");
    const link = join(tmpdir(), `fs-browse-link-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    try {
      mkdirSync(join(target, "sub"));
      symlinkSync(target, link);
      const res = await buildApp().request(`/api/fs/browse?path=${encodeURIComponent(link)}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { entries: BrowseEntry[] };
      expect(body.entries.some((e) => e.name === "..")).toBe(false);
      const sub = body.entries.find((e) => e.name === "sub");
      expect(sub?.path).toBe(join(target, "sub"));
      // 列 tmpdir 时链接本身入列表：symlink 标记 + realPath 指向目标
      const parent = await buildApp().request(`/api/fs/browse?path=${encodeURIComponent(tmpdir())}`);
      const listed = (await parent.json()) as { entries: BrowseEntry[] };
      const linkEntry = listed.entries.find((e) => e.path === link);
      expect(linkEntry).toEqual({ name: linkEntry?.name, path: link, hidden: false, symlink: true, realPath: target });
    } finally {
      rmSync(link, { force: true });
      cleanup(target);
    }
  });
});
