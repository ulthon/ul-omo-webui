// 聊天路径识别纯函数单测（2026-12-01）：detectPath 形态判定与 splitFilePaths 切分往返。
import { describe, expect, test } from "vitest";
import { detectPath, splitFilePaths } from "@/components/chat/path-detect";

describe("detectPath", () => {
  test("相对路径：末段有扩展名 → file + 按扩展名分档", () => {
    expect(detectPath("web/src/lib/api.ts")).toEqual({ raw: "web/src/lib/api.ts", kind: "relative", target: "file", preview: "text" });
    expect(detectPath(".github/workflows/ci.yml")?.preview).toBe("text");
    expect(detectPath("docs/report.pdf")).toMatchObject({ target: "file", preview: "pdf" });
    expect(detectPath("audio/clip.flac")).toMatchObject({ preview: "audio" });
    expect(detectPath("img/shot.avif")).toMatchObject({ preview: "image" });
    expect(detectPath("logo.svg")).toBeNull(); // 无斜杠不认
  });

  test("裸相对路径末段无扩展名且无尾斜杠 → 不认（and/or、v1/beta、纯数字扩展名）", () => {
    expect(detectPath("and/or")).toBeNull();
    expect(detectPath("v1/beta")).toBeNull();
    expect(detectPath("docs/v1.2")).toBeNull();
    expect(detectPath("a//b")).toBeNull();
  });

  test("显式 ./ ../ 前缀：末段无扩展名也认；尾斜杠 → directory 无图标", () => {
    expect(detectPath("./build")).toEqual({ raw: "./build", kind: "relative", target: "unknown", preview: null });
    expect(detectPath("../")).toEqual({ raw: "../", kind: "relative", target: "directory", preview: null });
    expect(detectPath("../../x/y.txt")).toMatchObject({ kind: "relative", target: "file", preview: "text" });
    expect(detectPath("src/")).toEqual({ raw: "src/", kind: "relative", target: "directory", preview: null });
  });

  test("POSIX 绝对：至少两段或单段带尾斜杠；/api 单段不认；路由参数含冒号不认", () => {
    expect(detectPath("/data/projects/ul-omo-webui/server/src/index.ts")).toMatchObject({ kind: "absolute", target: "file", preview: "text" });
    expect(detectPath("/tmp/")).toEqual({ raw: "/tmp/", kind: "absolute", target: "directory", preview: null });
    expect(detectPath("/api/fs/tree")).toEqual({ raw: "/api/fs/tree", kind: "absolute", target: "unknown", preview: null });
    expect(detectPath("/api")).toBeNull();
    expect(detectPath("/api/sessions/:id")).toBeNull();
    expect(detectPath("//host/x/y")).toBeNull();
  });

  test("~ 展开形态与 Windows 盘符形态", () => {
    expect(detectPath("~/Documents/a.pdf")).toMatchObject({ kind: "home", target: "file", preview: "pdf" });
    expect(detectPath("~")).toBeNull();
    expect(detectPath("C:\\Users\\me\\x.png")).toMatchObject({ kind: "windows", target: "file", preview: "image" });
    expect(detectPath("D:/x/y.mp4")).toMatchObject({ kind: "windows", preview: "video" });
    expect(detectPath("E:\\dir\\")).toMatchObject({ kind: "windows", target: "directory", preview: null });
  });

  test("URL / host:port / 句尾标点", () => {
    expect(detectPath("https://example.com/x.png")).toBeNull();
    expect(detectPath("localhost:3000/x")).toBeNull();
    expect(detectPath("a/b.txt.")).toEqual({ raw: "a/b.txt", kind: "relative", target: "file", preview: "text" });
    expect(detectPath("/x/y.png!")).toMatchObject({ raw: "/x/y.png" });
    expect(detectPath("x")).toBeNull();
    // 已知可接受的误报：裸域名带路径且末段有扩展名（模型写网址几乎都带协议，实际少见）
    expect(detectPath("example.com/a.png")?.kind).toBe("relative");
  });
});

describe("splitFilePaths", () => {
  test("中英文标点包夹的多个路径交替切分，拼接还原等于输入", () => {
    const text = "见 web/src/x.ts 和 /data/y/z.png，还有 docs/report.pdf。";
    const segs = splitFilePaths(text);
    expect(segs.map((s) => s.type)).toEqual(["text", "path", "text", "path", "text", "path", "text"]);
    expect(segs.filter((s) => s.type === "path").map((s) => s.value)).toEqual(["web/src/x.ts", "/data/y/z.png", "docs/report.pdf"]);
    expect(segs.map((s) => s.value).join("")).toBe(text);
  });

  test("括号/引号/反引号包夹：边界字符归文本片段；尾部标点归文本片段", () => {
    const segs = splitFilePaths("(web/src/x.ts) 与 `./a/b.md`，参看 docs/v1.2 与 and/or。");
    const paths = segs.filter((s) => s.type === "path").map((s) => s.value);
    expect(paths).toEqual(["web/src/x.ts", "./a/b.md"]);
    expect(segs.map((s) => s.value).join("")).toBe("(web/src/x.ts) 与 `./a/b.md`，参看 docs/v1.2 与 and/or。");
  });

  test("无路径时返回单文本片段；空串返回空数组", () => {
    expect(splitFilePaths("普通一句话")).toEqual([{ type: "text", value: "普通一句话" }]);
    expect(splitFilePaths("")).toEqual([]);
  });

  test("句尾标点留在文本片段：路径后紧跟句号", () => {
    expect(splitFilePaths("改好了 a/b.txt.")).toEqual([
      { type: "text", value: "改好了 " },
      { type: "path", value: "a/b.txt", info: detectPath("a/b.txt") },
      { type: "text", value: "." },
    ]);
  });

  test("全角冒号是边界：中文句子无空格直接接路径时，路径不得把前面的句子并进 token（2026-12-01 用户实测 jpg 预览不了）", () => {
    const text = "（同一张插画的三种格式：/root/media-samples/images/fantasy-portrait.jpg、/root/media-samples/images/fantasy-portrait.webp）";
    const segs = splitFilePaths(text);
    expect(segs.filter((s) => s.type === "path").map((s) => s.value)).toEqual([
      "/root/media-samples/images/fantasy-portrait.jpg",
      "/root/media-samples/images/fantasy-portrait.webp",
    ]);
    expect(segs.map((s) => s.value).join("")).toBe(text);
    expect(detectPath("同一张插画的三种格式：/root/x/y.jpg")).toBeNull();
    expect(splitFilePaths("走普通模式（可编辑）：web/public/favicon.svg")).toEqual([
      { type: "text", value: "走普通模式（可编辑）：" },
      { type: "path", value: "web/public/favicon.svg", info: detectPath("web/public/favicon.svg") },
    ]);
    // 破折号、波浪号也是边界
    expect(splitFilePaths("见图——docs/a.png～").filter((s) => s.type === "path").map((s) => s.value)).toEqual(["docs/a.png"]);
  });
});
