// @ts-nocheck
// 工具卡片路径的形态判定（2026-12-18）：detectLoosePath 对工具参数里的 path 放宽识别（单段文件名、无扩展名
// 中间目录都认），pathArgOf 只对 read/write/edit/multi_edit/ls 取 path 参数。
import { describe, expect, test } from "vitest";
import { detectPath, detectLoosePath } from "../path-detect";
import { pathArgOf } from "../tool-card-data";

describe("detectLoosePath", () => {
  test("单段文件名（裸文本正则不认）在宽松判定下是相对文件", () => {
    expect(detectPath("package.json")).toBeNull();
    expect(detectLoosePath("package.json")).toMatchObject({ kind: "relative", target: "file", preview: "text" });
  });

  test("按前缀定 kind：绝对 / home / windows / 相对；档位按末段扩展名（纯数字不算扩展名，形态 unknown、真身交给 stat）", () => {
    expect(detectLoosePath("/tmp/senpi-boulder/release-1.0")).toMatchObject({ kind: "absolute", target: "unknown", preview: null });
    expect(detectLoosePath("/tmp/senpi-boulder/")).toMatchObject({ kind: "absolute", target: "directory", preview: null });
    expect(detectLoosePath("~/notes/a.md")).toMatchObject({ kind: "home", target: "file", preview: "text" });
    expect(detectLoosePath("C:\\a\\b.txt")).toMatchObject({ kind: "windows", target: "file" });
    expect(detectLoosePath("web/src/lib/api.ts")).toMatchObject({ kind: "relative", target: "file", preview: "text" });
    expect(detectLoosePath("web/src/lib")).toMatchObject({ kind: "relative", target: "unknown", preview: null });
    expect(detectLoosePath(" docs/x.png ")).toMatchObject({ raw: "docs/x.png", kind: "relative", preview: "image" });
  });

  test("空白、空串、URL 不认；不剥尾部标点（工具参数里的点就是文件名的一部分，尾点不是扩展名）", () => {
    expect(detectLoosePath("a b/c")).toBeNull();
    expect(detectLoosePath("")).toBeNull();
    expect(detectLoosePath("https://x.dev/a.md")).toBeNull();
    expect(detectLoosePath("docs/x.png.")).toMatchObject({ raw: "docs/x.png.", target: "unknown", preview: null });
  });
});

describe("pathArgOf", () => {
  test("只对 read/write/edit/multi_edit/ls 取 path；args 允许是 JSON 字符串", () => {
    expect(pathArgOf("read", { path: "package.json" })).toBe("package.json");
    expect(pathArgOf("write", { path: "/tmp/a.md", content: "x" })).toBe("/tmp/a.md");
    expect(pathArgOf("ls", { path: "web/src" })).toBe("web/src");
    expect(pathArgOf("read", JSON.stringify({ path: "docs/x.png" }))).toBe("docs/x.png");
    expect(pathArgOf("grep", { pattern: "foo", path: "src" })).toBeNull();
    expect(pathArgOf("bash", { command: "cat a" })).toBeNull();
  });

  test("缺字段 / 空串 / 空白 / 异形 args 返回 null", () => {
    expect(pathArgOf("edit", { old_string: "a" })).toBeNull();
    expect(pathArgOf("read", { path: "" })).toBeNull();
    expect(pathArgOf("read", { path: "   " })).toBeNull();
    expect(pathArgOf("read", null)).toBeNull();
    expect(pathArgOf("read", "not json")).toBeNull();
    expect(pathArgOf("read", ["/a"])).toBeNull();
  });
});
