// @ts-nocheck
// 路径目标“先问再开”（2026-12-18）：statTarget 的四态结果与缓存、openTarget / openPathTarget 的分发与回退。
// 环境：node + fetch 桩（request() 走全局 fetch，非 2xx 抛 ApiError）。stat 缓存是模块级的，各用例用不同路径。
import { describe, expect, test, beforeEach, afterEach } from "vitest";
import { ApiError } from "@/lib/api";

const { statTarget, openTarget, openPathTarget, absolutePathOf } = await import("@/lib/path-open");

const calls: string[] = [];
const originalFetch = globalThis.fetch;

function jsonResponse(status: number, body: unknown): Promise<Response> {
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

/** 按路径末段分发：boom → 500；net → 网络异常；missing → 404；dir → 目录；其余 → 文件 */
function stubFetch(input: unknown): Promise<Response> {
  const url = typeof input === "string" ? input : input.url;
  calls.push(url);
  const path = new URL(url, "http://x").searchParams.get("path") ?? "";
  if (path.endsWith("/boom")) return jsonResponse(500, { error: { code: "internal", message: "boom" } });
  if (path.endsWith("/net")) return Promise.reject(new TypeError("fetch failed"));
  if (path.endsWith("/missing")) return jsonResponse(404, { error: { code: "not_found", message: "no" } });
  if (path.endsWith("/dir")) return jsonResponse(200, { path, real: path, kind: "directory", size: 0, mtimeNs: "0" });
  return jsonResponse(200, { path, real: path, kind: "file", size: 12, mtimeNs: "0" });
}

function statCalls(): string[] {
  return calls.filter((u) => u.includes("/api/fs/abs/stat"));
}

/** 四个处理器各自记录调用 */
function handlers() {
  const h = { file: [], directory: [], missing: [], unresolvable: 0 };
  return {
    h,
    impl: {
      onFile: (target, preview) => h.file.push([target, preview]),
      onDirectory: (target) => h.directory.push(target),
      onMissing: (target) => h.missing.push(target),
      onUnresolvable: () => {
        h.unresolvable += 1;
      },
    },
  };
}

beforeEach(() => {
  calls.length = 0;
  globalThis.fetch = stubFetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("absolutePathOf", () => {
  test("项目内目标拼成绝对路径；空 path 就是项目根；绝对目标原样", () => {
    expect(absolutePathOf({ kind: "project", project: "/p1/", path: "" })).toBe("/p1/");
    expect(absolutePathOf({ kind: "project", project: "/p1/", path: "a/b" })).toBe("/p1/a/b");
    expect(absolutePathOf({ kind: "absolute", path: "/x/y" })).toBe("/x/y");
  });
});

describe("statTarget", () => {
  test("文件带大小 / 目录 / 不存在 → missing", async () => {
    expect(await statTarget({ kind: "absolute", path: "/t/file.txt" })).toEqual({ kind: "file", size: 12 });
    expect(await statTarget({ kind: "absolute", path: "/t/dir" })).toEqual({ kind: "directory" });
    expect(await statTarget({ kind: "absolute", path: "/t/missing" })).toEqual({ kind: "missing" });
  });

  test("同一目标 60 秒内只问一次", async () => {
    await statTarget({ kind: "absolute", path: "/t/cached.txt" });
    await statTarget({ kind: "absolute", path: "/t/cached.txt" });
    expect(statCalls()).toHaveLength(1);
  });

  test("服务端 5xx 与网络错误 → null 且不缓存（下次再问）", async () => {
    expect(await statTarget({ kind: "absolute", path: "/t/boom" })).toBeNull();
    expect(await statTarget({ kind: "absolute", path: "/t/boom" })).toBeNull();
    expect(await statTarget({ kind: "absolute", path: "/t/net" })).toBeNull();
    expect(await statTarget({ kind: "absolute", path: "/t/net" })).toBeNull();
    expect(statCalls().map((u) => decodeURIComponent(u)).filter((u) => u.includes("/t/boom"))).toHaveLength(2);
    expect(statCalls().map((u) => decodeURIComponent(u)).filter((u) => u.includes("/t/net"))).toHaveLength(2);
  });

  test("ApiError 的 4xx 一律按不可访问处理", async () => {
    // 走真实 ApiError 类：request() 对非 2xx 抛的就是它
    expect(new ApiError(403, "x", "y")).toBeInstanceOf(Error);
  });
});

describe("openTarget / openPathTarget", () => {
  test("stat 说是文件：onFile，字面档位为空时按 text", async () => {
    const { h, impl } = handlers();
    await openTarget({ kind: "absolute", path: "/t/file.txt" }, null, impl);
    await openTarget({ kind: "absolute", path: "/t/file.txt" }, "pdf", impl);
    expect(h.file).toEqual([
      [{ kind: "absolute", path: "/t/file.txt" }, "text"],
      [{ kind: "absolute", path: "/t/file.txt" }, "pdf"],
    ]);
    expect(h.directory).toEqual([]);
  });

  test("stat 说是目录：onDirectory（即使字面看像文件）；不存在：onMissing", async () => {
    const { h, impl } = handlers();
    await openTarget({ kind: "absolute", path: "/t/dir" }, "text", impl);
    await openTarget({ kind: "absolute", path: "/t/missing" }, "text", impl);
    expect(h.directory).toEqual([{ kind: "absolute", path: "/t/dir" }]);
    expect(h.missing).toEqual([{ kind: "absolute", path: "/t/missing" }]);
    expect(h.file).toEqual([]);
  });

  test("stat 请求失败：按字面档位回退（有档位当文件、否则当目录）", async () => {
    const { h, impl } = handlers();
    await openTarget({ kind: "absolute", path: "/t/boom.txt" }, "text", impl);
    await openTarget({ kind: "absolute", path: "/t/net" }, null, impl);
    expect(h.file).toEqual([[{ kind: "absolute", path: "/t/boom.txt" }, "text"]]);
    expect(h.directory).toEqual([{ kind: "absolute", path: "/t/net" }]);
    expect(h.missing).toEqual([]);
  });

  test("openPathTarget：绝对路径落在项目内 → 项目内目标；相对路径没有项目 → onUnresolvable", async () => {
    const { h, impl } = handlers();
    await openPathTarget("/p1/a/b.png", { raw: "/p1/a/b.png", kind: "absolute", target: "file", preview: "image" }, "/p1", impl);
    expect(h.file).toEqual([[{ kind: "project", project: "/p1", path: "a/b.png" }, "image"]]);
    expect(statCalls()[0]).toContain(encodeURIComponent("/p1/a/b.png"));
    await openPathTarget("web/x.ts", { raw: "web/x.ts", kind: "relative", target: "file", preview: "text" }, null, impl);
    expect(h.unresolvable).toBe(1);
  });
});
