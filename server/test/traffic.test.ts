// 宽带流量监控单测（docs08-2026-10-22 批次任务 28）：
// 计量累计 / SSE 单列 / 跨零点重置 / 响应体零改动 / 并发计数 / vnstat 解析
// （正常 fixture、缺 eth0、空接口、非法 JSON）与路由降级（vnstat 缺失 available=false）。
import { describe, expect, test } from "vitest";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import {
  TrafficMeter,
  trafficMiddleware,
  createTrafficRoutes,
  parseVnstatJson,
  dayKeyOf,
  formatTopFrames,
} from "../src/api/traffic";
import { log } from "../src/obs/logger";

function buildApp(meter: TrafficMeter): Hono {
  const app = new Hono();
  app.use("/api/*", trafficMiddleware(meter));
  app.get("/api/ping", (c) => c.json({ pong: true, pad: "x".repeat(100) }));
  app.post("/api/echo", async (c) => c.json({ ok: true, echo: "y".repeat(50) }));
  app.post("/api/echo", async (c) => c.json({ ok: true, echo: "y".repeat(50) }));
  app.get("/api/stream", (c) =>
    streamSSE(c, async (stream) => {
      await stream.writeSSE({ event: "e1", data: "hello" });
      await stream.writeSSE({ event: "e2", data: "world" });
    }),
  );
  return app;
}

async function readBody(res: Response): Promise<unknown> {
  return res.json();
}

describe("TrafficMeter 累计与重置", () => {
  test("按端点累计 req/res 字节与请求数", async () => {
    const meter = new TrafficMeter();
    const app = buildApp(meter);
    await (await app.request("/api/ping")).text();
    await (await app.request("/api/ping")).text();
    const echoBody = JSON.stringify({ a: "z".repeat(40) });
    const echoRes = await app.request("/api/echo", { method: "POST", body: echoBody, headers: { "content-length": String(echoBody.length) } });
    await echoRes.text();
    // 旁路计数异步收敛：bounded 等待入账出现
    let echo = meter.snapshot().endpoints.find((e) => e.endpoint === "/api/echo");
    for (let i = 0; i < 50 && !echo; i++) {
      await new Promise((r) => setTimeout(r, 10));
      echo = meter.snapshot().endpoints.find((e) => e.endpoint === "/api/echo");
    }
    const snap = meter.snapshot();
    expect(snap.day).toBe(dayKeyOf(new Date()));
    let ping = meter.snapshot().endpoints.find((e) => e.endpoint === "/api/ping");
    for (let i = 0; i < 50 && !ping; i++) {
      await new Promise((r) => setTimeout(r, 10));
      ping = meter.snapshot().endpoints.find((e) => e.endpoint === "/api/ping");
    }
    expect(ping?.requests).toBe(2);
    expect(ping?.resBytes).toBeGreaterThan(100);
    expect(echo?.requests).toBe(1);
    expect(echo?.reqBytes).toBe(echoBody.length);
  });

  test("SSE 单列：连接数/事件数/事件字节单独入账，不混入 resBytes", async () => {
    const meter = new TrafficMeter();
    const app = buildApp(meter);
    const res = await app.request("/api/stream");
    await res.text();
    // 旁路计数异步收敛： bounded 等待快照出现（微任务级别即可）
    let sse = meter.snapshot().endpoints.find((e) => e.sseConnections > 0);
    for (let i = 0; i < 50 && !sse; i++) {
      await new Promise((r) => setTimeout(r, 10));
      sse = meter.snapshot().endpoints.find((e) => e.sseConnections > 0);
    }
    expect(sse).toBeDefined();
    expect(sse?.endpoint).toBe("/api/stream");
    expect(sse?.sseConnections).toBe(1);
    expect(sse?.sseEvents).toBe(2);
    expect(sse?.sseBytes).toBeGreaterThan(0);
    expect(sse?.resBytes).toBe(0);
    expect(sse?.sseDurationMs).toBeGreaterThanOrEqual(0);
  });

  test("跨零点重置：旧日数据清零不残留", async () => {
    const meter = new TrafficMeter();
    meter.record("/api/ping", 10, 20);
    expect(meter.snapshot().endpoints).toHaveLength(1);
    const tomorrow = new Date(Date.now() + 24 * 3600 * 1000);
    meter.record("/api/ping", 10, 20, tomorrow);
    const snap = meter.snapshot(tomorrow);
    expect(snap.day).toBe(dayKeyOf(tomorrow));
    const ping = snap.endpoints.find((e) => e.endpoint === "/api/ping");
    expect(ping?.requests).toBe(1);
    expect(ping?.reqBytes).toBe(10);
  });

  test("并发请求计数正确（10 路并发恰好 10 次）", async () => {
    const meter = new TrafficMeter();
    const app = buildApp(meter);
    await Promise.all(Array.from({ length: 10 }, async () => { await (await app.request("/api/ping")).text(); }));
    let ping = meter.snapshot().endpoints.find((e) => e.endpoint === "/api/ping");
    for (let i = 0; i < 50 && (!ping || ping.requests < 10); i++) {
      await new Promise((r) => setTimeout(r, 10));
      ping = meter.snapshot().endpoints.find((e) => e.endpoint === "/api/ping");
    }
    expect(ping?.requests).toBe(10);
    expect(ping?.resBytes).toBeGreaterThan(0);
  });

  test("响应体零改动：JSON 内容与 content-type 原样透传", async () => {
    const meter = new TrafficMeter();
    const app = buildApp(meter);
    const res = await app.request("/api/ping");
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as { pong: boolean; pad: string };
    // 计量入账 bounded 等待（包装流 pull 后才计数）
    let stat = meter.snapshot().endpoints.find((e) => e.endpoint === "/api/ping");
    for (let i = 0; i < 50 && !stat; i++) {
      await new Promise((r) => setTimeout(r, 10));
      stat = meter.snapshot().endpoints.find((e) => e.endpoint === "/api/ping");
    }
    expect(stat?.resBytes).toBeGreaterThan(0);
    expect(body.pong).toBe(true);
    expect(body.pad).toBe("x".repeat(100));
  });
});

describe("vnstat 解析与路由降级", () => {
  const fixture = JSON.stringify({
    vnstatversion: "2.6",
    interfaces: [
      { name: "lo", traffic: { day: [], month: [] } },
      {
        name: "eth0",
        traffic: {
          day: [
            { date: { year: 2026, month: 10, day: 22 }, rx: 1000, tx: 2000 },
            { date: { year: 2026, month: 10, day: 23 }, rx: 3000, tx: 4000 },
          ],
          month: [{ date: { year: 2026, month: 10 }, rx: 4000, tx: 6000 }],
        },
      },
    ],
  });

  test("正常 fixture：取 eth0 最近日账 + 月累计", () => {
    const sys = parseVnstatJson(fixture);
    expect(sys).toMatchObject({
      available: true,
      interface: "eth0",
      day: { date: "2026-10-23", rx: 3000, tx: 4000 },
      month: { rx: 4000, tx: 6000 },
    });
  });

  test("空接口/无按日账/非法 JSON 均降级 available=false", () => {
    expect(parseVnstatJson(JSON.stringify({ interfaces: [] })).available).toBe(false);
    expect(parseVnstatJson(JSON.stringify({ interfaces: [{ name: "eth0", traffic: { day: [] } }] })).available).toBe(false);
    expect(parseVnstatJson("not json").available).toBe(false);
  });

  test("GET /api/stats/traffic：端点账 + vnstat 快照拼装", async () => {
    const meter = new TrafficMeter();
    const app = new Hono();
    app.use("/api/*", trafficMiddleware(meter));
    app.route("/", createTrafficRoutes({ meter, readVnstat: async () => fixture }));
    const res = await app.request("/api/stats/traffic");
    const body = (await res.json()) as { day: string; endpoints: unknown[]; system: { available: boolean }; generatedAt: string };
    expect(body.system.available).toBe(true);
    expect(Array.isArray(body.endpoints)).toBe(true);
    expect(body.generatedAt).toBeTruthy();
  });

  test("vnstat 二进制缺失：路由仍 200，system.available=false 带原因", async () => {
    const meter = new TrafficMeter();
    const app = new Hono();
    app.use("/api/*", trafficMiddleware(meter));
    app.route("/", createTrafficRoutes({ meter, readVnstat: async () => { throw new Error("spawn vnstat ENOENT"); } }));
    const res = await app.request("/api/stats/traffic");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { system: { available: false; reason: string } };
    expect(body.system.available).toBe(false);
    expect(body.system.reason).toContain("ENOENT");
  });
});

// 分钟流量账（2026-12-05 排查面）：[traffic] minute 日志行的数据源。只断言结构化
// 字段与数值；定时器类用例用有界等待日志行出现，不靠固定睡眠。
describe("分钟流量账", () => {
  test("record/noteSseChunk/noteFrame/noteFull 累计到分钟账，takeMinute 取走后清零", () => {
    const meter = new TrafficMeter();
    meter.record("/api/ping", 10, 100);
    meter.noteSseChunk(300, 2);
    meter.noteSseChunk(50, 0);
    meter.noteFrame("message_update", 300);
    meter.noteFrame("message_update", 50);
    meter.noteFrame("hb", 58);
    meter.noteFull(1234);
    meter.noteFull(100);
    const m = meter.takeMinute();
    expect(m.resBytes).toBe(100);
    expect(m.sseBytes).toBe(350);
    expect(m.sseEvents).toBe(2);
    expect(m.frames.get("message_update")).toEqual({ bytes: 350, count: 2 });
    expect(m.frames.get("hb")).toEqual({ bytes: 58, count: 1 });
    expect(m.full).toEqual({ count: 2, bytes: 1334 });
    const next = meter.takeMinute();
    expect(next.resBytes).toBe(0);
    expect(next.sseBytes).toBe(0);
    expect(next.sseEvents).toBe(0);
    expect(next.frames.size).toBe(0);
    expect(next.full).toEqual({ count: 0, bytes: 0 });
  });

  test("formatTopFrames 按字节降序取前三，无帧为空串", () => {
    const frames = new Map([
      ["a", { bytes: 10, count: 1 }],
      ["b", { bytes: 500, count: 2 }],
      ["c", { bytes: 100, count: 1 }],
      ["d", { bytes: 300, count: 3 }],
    ]);
    expect(formatTopFrames(frames)).toBe("b:500,d:300,c:100");
    expect(formatTopFrames(new Map())).toBe("");
  });

  test("SSE 中间件按块实时计入分钟账：连接未收尾时字节已入账", async () => {
    const meter = new TrafficMeter();
    const app = new Hono();
    app.use("/api/*", trafficMiddleware(meter));
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    app.get("/api/stream", (c) =>
      streamSSE(c, async (stream) => {
        await stream.writeSSE({ event: "e1", data: "hello" });
        await gate;
      }),
    );
    const res = await app.request("/api/stream");
    const reader = res.body!.getReader();
    // 读到第一块（e1 帧）即说明计数包装已流过该块；有界等待防挂
    const first = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), 2000))]);
    expect(first).not.toBeNull();
    let sseBytes = 0;
    let sseEvents = 0;
    for (let i = 0; i < 50 && sseBytes === 0; i++) {
      const m = meter.takeMinute();
      sseBytes += m.sseBytes;
      sseEvents += m.sseEvents;
      if (sseBytes === 0) await new Promise((r) => setTimeout(r, 10));
    }
    release();
    await reader.cancel().catch(() => {});
    expect(sseBytes).toBeGreaterThan(0);
    expect(sseEvents).toBe(1);
    // 日账（收尾入账）与分钟账互不混入：resBytes 仍为 0
    expect(meter.snapshot().endpoints.find((e) => e.endpoint === "/api/stream")?.resBytes ?? 0).toBe(0);
  });

  test("startMinuteLog 每个间隔取走增量并记一行 [traffic] minute，stop 后不再记", async () => {
    const minuteLines = () => log.entries().filter((e) => e.mod === "traffic" && e.ev === "minute");
    const meter = new TrafficMeter();
    const before = minuteLines().length;
    const stop = meter.startMinuteLog(20);
    meter.record("/api/ping", 0, 100);
    meter.noteFrame("message_update", 300);
    meter.noteFull(1234);
    let hits = minuteLines().slice(before);
    for (let i = 0; i < 50 && hits.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
      hits = minuteLines().slice(before);
    }
    stop();
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].lvl).toBe("info");
    expect(hits[0].f).toMatchObject({ res: 100, top: "message_update:300", fullCount: 1, fullBytes: 1234 });
    const afterStop = minuteLines().length;
    await new Promise((r) => setTimeout(r, 60));
    expect(minuteLines().length).toBe(afterStop);
  });
});

// 历史窗口读取留痕（2026-12-11 弱网排查面）：服务端补上每次窗口读取的字节数与耗时，
// 与浏览器上报的端到端耗时对照即可分清「服务端慢」还是「传输慢」。
describe("历史窗口读取留痕", () => {
  const PAGE = { entries: ["x".repeat(2048)] };
  const PAGE_BYTES = Buffer.byteLength(JSON.stringify(PAGE));
  const windowLines = () => log.entries().filter((e) => e.mod === "messages" && e.ev === "window");

  function buildWindowApp(handler: (c: Context) => Response): Hono {
    const app = new Hono();
    app.use("/api/*", trafficMiddleware(new TrafficMeter()));
    app.get("/api/sessions/:id/messages", handler);
    return app;
  }
  // 带 Content-Length 的常规响应
  const withLength = (c: Context) => c.body(JSON.stringify(PAGE), { headers: { "content-type": "application/json", "content-length": String(PAGE_BYTES) } });

  test("尾窗、翻页、增量各记一行：会话前 8 位、类型、字节数、服务端耗时", async () => {
    const app = buildWindowApp(withLength);
    const before = windowLines().length;
    const id = "01a24362-2b57-7000-8000-000000000000";
    await (await app.request(`/api/sessions/${id}/messages`)).text();
    await (await app.request(`/api/sessions/${id}/messages?before=abc`)).text();
    await (await app.request(`/api/sessions/${id}/messages?cursor=abc`)).text();
    const rows = windowLines().slice(before).map((e) => e.f ?? {});
    expect(rows.map((f) => f.kind)).toEqual(["tail", "before", "cursor"]);
    for (const f of rows) {
      expect(f.session).toBe("01a24362");
      expect(f.bytes).toBe(PAGE_BYTES);
      expect(typeof f.ms).toBe("number");
      expect(f.enc).toBe("-");
      expect(f).not.toHaveProperty("wireMs");
    }
  });

  test("响应没有 content-length（压缩后分块产出）时等流结束再记，带 wireMs 与编码", async () => {
    const app = buildWindowApp((c) =>
      c.body(new ReadableStream<Uint8Array>({ start: (controller) => { controller.enqueue(new TextEncoder().encode(JSON.stringify(PAGE))); controller.close(); } }), {
        headers: { "content-type": "application/json", "content-encoding": "gzip" },
      }),
    );
    const before = windowLines().length;
    await (await app.request("/api/sessions/01a2ffff-0000-7000-8000-000000000000/messages")).text();
    const rows = windowLines().slice(before).map((e) => e.f ?? {});
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ session: "01a2ffff", kind: "tail", bytes: PAGE_BYTES, enc: "gzip" });
    expect(typeof rows[0].wireMs).toBe("number");
  });

  test("full=1 与非 200 不记（整份请求已有 [messages] full 行）", async () => {
    const app = buildWindowApp((c) => (c.req.query("full") !== undefined ? c.json({ entries: [] }) : c.json({ error: "nope" }, 500)));
    const before = windowLines().length;
    await (await app.request("/api/sessions/01a2eeee-0000-7000-8000-000000000000/messages?full=1")).text();
    await (await app.request("/api/sessions/01a2eeee-0000-7000-8000-000000000000/messages")).text();
    expect(windowLines().length).toBe(before);
  });
});
