// 全盘只读面单测（2026-12-01 聊天路径预览）：GET /api/fs/abs/stat|list|file|raw
// 覆盖：stat 三态 kind 与 404/400（相对路径/NUL/空串）、~ 展开、list 条目形状与目录优先/
// not_a_directory/EACCES 降级、file 文本与二进制 content=null/截断、raw 的 inline 策略
// （png inline / html attachment + CSP sandbox / svg 恒 attachment）、Range 206/416/畸形忽略/
// 末尾区间、字符设备等非普通文件 400。全部走真实 Hono app + 临时目录。
import { describe, expect, test } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createFsAbsRoutes } from "../src/api/routes-fs-abs";
import { FILE_MAX_BYTES, parseMaxBytes } from "../src/api/routes-fs";
import { parseRangeHeader } from "../src/api/fs-stream";
import type { ApiDeps } from "../src/api/deps";

// 全盘只读面不触 meta/engines：类型面要求的空依赖占位
const deps = { meta: null, engines: null } as unknown as ApiDeps;

function buildApp(): Hono {
  const app = new Hono();
  app.route("/", createFsAbsRoutes(deps));
  return app;
}

function makeRoot(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(root: string): void {
  chmodSync(root, 0o755);
  rmSync(root, { recursive: true, force: true });
}

async function errCode(res: Response): Promise<string> {
  const body = (await res.json()) as { error: { code: string } };
  return body.error.code;
}

const abs = (path: string) => `/api/fs/abs/${path}`;

describe("GET /api/fs/abs/stat", () => {
  test("文件 kind=file 带 size；目录 kind=directory；返回规范化的绝对路径与 realpath", async () => {
    const root = makeRoot("fs-abs-stat-");
    try {
      mkdirSync(join(root, "sub"));
      writeFileSync(join(root, "a.txt"), "hello");
      const file = await buildApp().request(abs(`stat?path=${encodeURIComponent(`${root}/a.txt`)}`));
      expect(file.status).toBe(200);
      const fb = (await file.json()) as { path: string; real: string; kind: string; size: number; mtimeNs: string };
      expect(fb.kind).toBe("file");
      expect(fb.size).toBe(5);
      expect(fb.path).toBe(join(root, "a.txt"));
      expect(fb.real).toBe(join(root, "a.txt"));
      expect(/^\d+$/.test(fb.mtimeNs)).toBe(true);

      const dir = await buildApp().request(abs(`stat?path=${encodeURIComponent(`${root}/sub/../sub`)}`));
      expect(dir.status).toBe(200);
      const db = (await dir.json()) as { path: string; kind: string };
      expect(db.kind).toBe("directory");
      expect(db.path).toBe(join(root, "sub"));
    } finally {
      cleanup(root);
    }
  });

  test("~ 展开为 homedir；相对路径/空串/NUL → 400；不存在 → 404", async () => {
    const app = buildApp();
    const home = await app.request(abs(`stat?path=${encodeURIComponent("~")}`));
    expect(home.status).toBe(200);
    expect(((await home.json()) as { path: string }).path).toBe(homedir());

    const rel = await app.request(abs("stat?path=relative/x"));
    expect(rel.status).toBe(400);
    expect(await errCode(rel)).toBe("invalid_path");
    const empty = await app.request(abs("stat?path="));
    expect(empty.status).toBe(400);
    const nul = await app.request(abs(`stat?path=${encodeURIComponent("a\0b")}`));
    expect(nul.status).toBe(400);
    const missing = await app.request(abs(`stat?path=${encodeURIComponent(join(tmpdir(), "fs-abs-nope-" + Date.now()))}`));
    expect(missing.status).toBe(404);
    expect(await errCode(missing)).toBe("not_found");
  });
});

describe("GET /api/fs/abs/list", () => {
  test("条目形状同 /api/fs/tree：目录优先 + 名称排序，size/mtime 逐项补齐", async () => {
    const root = makeRoot("fs-abs-list-");
    try {
      mkdirSync(join(root, "zdir"));
      mkdirSync(join(root, "adir"));
      writeFileSync(join(root, "b.txt"), "12345");
      const res = await buildApp().request(abs(`list?path=${encodeURIComponent(root)}`));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { path: string; entries: Array<{ name: string; type: string; size: number | null; mtime: number | null }> };
      expect(body.path).toBe(root);
      expect(body.entries.map((e) => `${e.type}:${e.name}`)).toEqual(["directory:adir", "directory:zdir", "file:b.txt"]);
      const file = body.entries.find((e) => e.name === "b.txt");
      expect(file?.size).toBe(5);
      expect(typeof file?.mtime).toBe("number");
      expect(body.entries.find((e) => e.name === "adir")?.size).toBeNull();
    } finally {
      cleanup(root);
    }
  });

  test("文件 → 400 not_a_directory；目录不可读 → 200 + error:eacces", async () => {
    const root = makeRoot("fs-abs-list-err-");
    try {
      writeFileSync(join(root, "f.txt"), "x");
      const file = await buildApp().request(abs(`list?path=${encodeURIComponent(join(root, "f.txt"))}`));
      expect(file.status).toBe(400);
      expect(await errCode(file)).toBe("not_a_directory");

      if (process.getuid?.() === 0) return; // root 无视权限位，EACCES 分支不可达
      mkdirSync(join(root, "locked"));
      chmodSync(join(root, "locked"), 0o000);
      const locked = await buildApp().request(abs(`list?path=${encodeURIComponent(join(root, "locked"))}`));
      expect(locked.status).toBe(200);
      const body = (await locked.json()) as { entries: unknown[]; error?: string };
      expect(body.entries).toEqual([]);
      expect(body.error).toBe("eacces");
    } finally {
      cleanup(root);
    }
  });
});

describe("GET /api/fs/abs/file", () => {
  test("文本内容原样；二进制 NUL 探测 content=null binary=true；目录 400 not_a_file", async () => {
    const root = makeRoot("fs-abs-file-");
    try {
      writeFileSync(join(root, "a.md"), "# 标题\n正文");
      writeFileSync(join(root, "bin.dat"), Uint8Array.from([0x61, 0x00, 0x62]));
      mkdirSync(join(root, "d"));
      const text = await buildApp().request(abs(`file?path=${encodeURIComponent(join(root, "a.md"))}`));
      expect(text.status).toBe(200);
      const tb = (await text.json()) as { content: string; binary: boolean; truncated: boolean; size: number };
      expect(tb).toMatchObject({ content: "# 标题\n正文", binary: false, truncated: false, size: Buffer.byteLength("# 标题\n正文") });

      const bin = await buildApp().request(abs(`file?path=${encodeURIComponent(join(root, "bin.dat"))}`));
      const bb = (await bin.json()) as { content: string | null; binary: boolean };
      expect(bb.content).toBeNull();
      expect(bb.binary).toBe(true);

      const dir = await buildApp().request(abs(`file?path=${encodeURIComponent(join(root, "d"))}`));
      expect(dir.status).toBe(400);
      expect(await errCode(dir)).toBe("not_a_file");
    } finally {
      cleanup(root);
    }
  });

  // 2026-12-18 悬停小窗预览：maxBytes 只读前缀（与 /api/fs/file 共用 parseMaxBytes / readTextPayload）
  test("maxBytes：只回前缀且 truncated=true、size 仍是完整大小；缺省整读；越界 / 非整数 → 400 invalid_max_bytes", async () => {
    const root = makeRoot("fs-abs-file-max-");
    try {
      writeFileSync(join(root, "big.txt"), "0123456789");
      const cut = await buildApp().request(abs(`file?path=${encodeURIComponent(join(root, "big.txt"))}&maxBytes=4`));
      expect(cut.status).toBe(200);
      const cb = (await cut.json()) as { content: string; binary: boolean; truncated: boolean; size: number };
      expect(cb).toMatchObject({ content: "0123", binary: false, truncated: true, size: 10 });

      const whole = await buildApp().request(abs(`file?path=${encodeURIComponent(join(root, "big.txt"))}&maxBytes=10`));
      expect(((await whole.json()) as { truncated: boolean }).truncated).toBe(false);

      for (const bad of ["0", "-1", "1.5", "abc", String(FILE_MAX_BYTES + 1)]) {
        const res = await buildApp().request(abs(`file?path=${encodeURIComponent(join(root, "big.txt"))}&maxBytes=${bad}`));
        expect(res.status).toBe(400);
        expect(await errCode(res)).toBe("invalid_max_bytes");
      }
      expect(parseMaxBytes(undefined)).toBe(FILE_MAX_BYTES);
      expect(parseMaxBytes("1")).toBe(1);
      expect(parseMaxBytes(String(FILE_MAX_BYTES))).toBe(FILE_MAX_BYTES);
      expect(() => parseMaxBytes("0")).toThrow();
    } finally {
      cleanup(root);
    }
  });
});

describe("GET /api/fs/abs/raw", () => {
  test("inline=1：png → inline；html 与 svg 恒 attachment + CSP sandbox；缺省 attachment；nosniff 恒带", async () => {
    const root = makeRoot("fs-abs-raw-");
    try {
      writeFileSync(join(root, "p.png"), "png");
      writeFileSync(join(root, "i.html"), "<script>1</script>");
      writeFileSync(join(root, "s.svg"), "<svg/>");
      writeFileSync(join(root, "v.mp4"), "mp4");
      const app = buildApp();
      const png = await app.request(abs(`raw?path=${encodeURIComponent(join(root, "p.png"))}&inline=1`));
      expect(png.status).toBe(200);
      expect(png.headers.get("content-type")).toBe("image/png");
      expect(png.headers.get("content-disposition")).toMatch(/^inline;/);
      expect(png.headers.get("content-security-policy")).toBeNull();
      expect(png.headers.get("x-content-type-options")).toBe("nosniff");
      expect(png.headers.get("accept-ranges")).toBe("bytes");

      const html = await app.request(abs(`raw?path=${encodeURIComponent(join(root, "i.html"))}&inline=1`));
      expect(html.headers.get("content-disposition")).toMatch(/^attachment;/);
      expect(html.headers.get("content-security-policy")).toBe("sandbox");

      const svg = await app.request(abs(`raw?path=${encodeURIComponent(join(root, "s.svg"))}&inline=1`));
      expect(svg.headers.get("content-type")).toBe("image/svg+xml");
      expect(svg.headers.get("content-disposition")).toMatch(/^attachment;/);
      expect(svg.headers.get("content-security-policy")).toBe("sandbox");

      const video = await app.request(abs(`raw?path=${encodeURIComponent(join(root, "v.mp4"))}&inline=1`));
      expect(video.headers.get("content-type")).toBe("video/mp4");
      expect(video.headers.get("content-disposition")).toMatch(/^inline;/);

      const plain = await app.request(abs(`raw?path=${encodeURIComponent(join(root, "p.png"))}`));
      expect(plain.headers.get("content-disposition")).toMatch(/^attachment;/);
      expect(await plain.text()).toBe("png");
    } finally {
      cleanup(root);
    }
  });

  test("Range：0-3 → 206 + Content-Range + 字节切片；越界 → 416；末尾区间；多区间/畸形忽略回 200", async () => {
    const root = makeRoot("fs-abs-range-");
    try {
      writeFileSync(join(root, "r.bin"), "0123456789");
      const app = buildApp();
      const url = abs(`raw?path=${encodeURIComponent(join(root, "r.bin"))}&inline=1`);
      const part = await app.request(url, { headers: { range: "bytes=0-3" } });
      expect(part.status).toBe(206);
      expect(part.headers.get("content-range")).toBe("bytes 0-3/10");
      expect(part.headers.get("content-length")).toBe("4");
      expect(await part.text()).toBe("0123");

      const tail = await app.request(url, { headers: { range: "bytes=-3" } });
      expect(tail.status).toBe(206);
      expect(tail.headers.get("content-range")).toBe("bytes 7-9/10");
      expect(await tail.text()).toBe("789");

      const openEnd = await app.request(url, { headers: { range: "bytes=8-" } });
      expect(openEnd.status).toBe(206);
      expect(await openEnd.text()).toBe("89");

      const beyond = await app.request(url, { headers: { range: "bytes=100-200" } });
      expect(beyond.status).toBe(416);
      expect(beyond.headers.get("content-range")).toBe("bytes */10");

      const multi = await app.request(url, { headers: { range: "bytes=0-1,5-6" } });
      expect(multi.status).toBe(200);
      expect(await multi.text()).toBe("0123456789");

      const malformed = await app.request(url, { headers: { range: "bytes=abc" } });
      expect(malformed.status).toBe(200);
    } finally {
      cleanup(root);
    }
  });

  test("字符设备/目录 → 400 not_a_file；缺失 → 404", async () => {
    const app = buildApp();
    if (process.platform !== "win32") {
      const dev = await app.request(abs(`raw?path=${encodeURIComponent("/dev/null")}&inline=1`));
      expect(dev.status).toBe(400);
      expect(await errCode(dev)).toBe("not_a_file");
    }
    const missing = await app.request(abs(`raw?path=${encodeURIComponent(join(tmpdir(), "fs-abs-missing-" + Date.now()))}`));
    expect(missing.status).toBe(404);
  });
});

describe("parseRangeHeader（单测直测）", () => {
  test("无头 null；形状合法越界 unsatisfiable；空文件任何区间 unsatisfiable", () => {
    expect(parseRangeHeader(undefined, 10)).toBeNull();
    expect(parseRangeHeader("bytes=5-4", 10)).toBe("unsatisfiable");
    expect(parseRangeHeader("bytes=10-", 10)).toBe("unsatisfiable");
    expect(parseRangeHeader("bytes=-0", 10)).toBe("unsatisfiable");
    expect(parseRangeHeader("bytes=0-", 0)).toBe("unsatisfiable");
    expect(parseRangeHeader("bytes=9-999", 10)).toEqual({ start: 9, end: 9 });
  });
});
