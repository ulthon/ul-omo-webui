// 响应压缩接线（2026-12-11 弱网排查）：接口 JSON 与静态资源按浏览器声明压 gzip/deflate，
// 解压后与原响应逐字节一致；实时事件流、字节流下载、分片响应、小响应与未声明压缩的请求保持原样。
import { describe, expect, test } from "vitest";
import { Hono } from "hono";
import { gunzipSync, inflateSync } from "node:zlib";
import { responseCompression } from "../src/api/response-compression";

const TEXT = "会话内容与工具结果".repeat(4000); // 约 40KB

function buildApp(): Hono {
  const app = new Hono();
  app.use("*", responseCompression());
  app.get("/api/sessions/:id/messages", (c) => c.json({ entries: [{ type: "message", text: TEXT }] }));
  app.get("/small", (c) => c.body('{"ok":true}', { headers: { "content-type": "application/json", "content-length": "11" } }));
  app.get("/api/events", (c) => c.body("event: hb\ndata: {}\n\n", { headers: { "content-type": "text/event-stream" } }));
  app.get("/api/fs/abs/raw", (c) => c.body(TEXT, { headers: { "content-type": "text/plain" } }));
  app.get("/assets/app.js", (c) => c.body(`console.log(${JSON.stringify(TEXT)});`, { headers: { "content-type": "application/javascript" } }));
  app.get("/partial", (c) => c.body("part", { status: 206, headers: { "content-type": "text/plain" } }));
  return app;
}

const GZIP = { "Accept-Encoding": "gzip" };

describe("responseCompression", () => {
  test("声明 gzip 的大 JSON：压后体积显著变小，解压回原文", async () => {
    const res = await buildApp().request("/api/sessions/01a24362-2b57-7000-8000-000000000000/messages", { headers: GZIP });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("vary")).toContain("Accept-Encoding");
    expect(res.headers.get("content-length")).toBeNull();
    const packed = Buffer.from(await res.arrayBuffer());
    const unpacked = gunzipSync(packed).toString("utf8");
    expect(JSON.parse(unpacked)).toEqual({ entries: [{ type: "message", text: TEXT }] });
    expect(packed.length).toBeLessThan(Buffer.byteLength(unpacked) / 3);
  });

  test("只接受 deflate 时用 deflate", async () => {
    const res = await buildApp().request("/api/sessions/s/messages", { headers: { "Accept-Encoding": "deflate" } });
    expect(res.headers.get("content-encoding")).toBe("deflate");
    expect(JSON.parse(inflateSync(Buffer.from(await res.arrayBuffer())).toString("utf8"))).toEqual({ entries: [{ type: "message", text: TEXT }] });
  });

  test("静态脚本同样压缩", async () => {
    const res = await buildApp().request("/assets/app.js", { headers: GZIP });
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8")).toContain(TEXT);
  });

  test("未声明压缩、自带长度的小响应、HEAD：保持原样", async () => {
    const app = buildApp();
    const plain = await app.request("/api/sessions/s/messages");
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(JSON.parse(await plain.text())).toEqual({ entries: [{ type: "message", text: TEXT }] });
    const small = await app.request("/small", { headers: GZIP });
    expect(small.headers.get("content-encoding")).toBeNull();
    expect(small.headers.get("content-length")).toBe("11");
    const head = await app.request("/api/sessions/s/messages", { method: "HEAD", headers: GZIP });
    expect(head.headers.get("content-encoding")).toBeNull();
  });

  test("实时事件流、字节流下载、分片响应不压缩", async () => {
    const app = buildApp();
    const sse = await app.request("/api/events", { headers: GZIP });
    expect(sse.headers.get("content-encoding")).toBeNull();
    expect(await sse.text()).toBe("event: hb\ndata: {}\n\n");
    const raw = await app.request("/api/fs/abs/raw", { headers: GZIP });
    expect(raw.headers.get("content-encoding")).toBeNull();
    expect(await raw.text()).toBe(TEXT);
    const partial = await app.request("/partial", { headers: GZIP });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-encoding")).toBeNull();
  });
});
