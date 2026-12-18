// 宽带流量监控（docs08-2026-10-22 批次任务 28）：
// (a) webui 请求级计量——轻量中间件按端点聚合 req/res 字节，内存日账 + 零点自动重置；
//     SSE 单列（连接数 / 事件数估算 / 事件字节 + 连接时长）；
// (b) 系统记账透出——GET /api/stats/traffic 只读查询，附带 vnstat（eth0 日/月账）
//     快照；vnstat 缺失或执行失败时降级 available=false，绝不 5xx。
// Must NOT（计划约束）：计量不落盘只内存日账；热路径只累计数字不做结构化加工；
// 不监控引擎↔提供商层（系统级 nethogs 覆盖，不在产品代码内）。
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { log } from "../obs/logger";
import { route } from "./http";

const execFileAsync = promisify(execFile);

/** 本地日期键（零点重置的比对基线），YYYY-MM-DD */
export function dayKeyOf(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export interface EndpointStat {
  endpoint: string;
  requests: number;
  reqBytes: number;
  resBytes: number;
  sseConnections: number;
  sseEvents: number;
  sseBytes: number;
  /** SSE 累计连接时长（毫秒，连接关闭时入账） */
  sseDurationMs: number;
}

interface MutableStat extends EndpointStat {}

/** 内存日账：跨零点首次写入/读取自动清零（旧日数据清零不残留） */
export class TrafficMeter {
  private dayKey = dayKeyOf(new Date());
  private stats = new Map<string, MutableStat>();
  /** 分钟增量账（排查日志行 [traffic] minute 的数据源，见 takeMinute/startMinuteLog） */
  private minute: MinuteTraffic = emptyMinute();

  private roll(now = new Date()): void {
    const key = dayKeyOf(now);
    if (key !== this.dayKey) {
      this.dayKey = key;
      this.stats.clear();
    }
  }

  private stat(endpoint: string): MutableStat {
    let s = this.stats.get(endpoint);
    if (!s) {
      s = {
        endpoint,
        requests: 0,
        reqBytes: 0,
        resBytes: 0,
        sseConnections: 0,
        sseEvents: 0,
        sseBytes: 0,
        sseDurationMs: 0,
      };
      this.stats.set(endpoint, s);
    }
    return s;
  }

  /** 普通（非 SSE）请求入账 */
  record(endpoint: string, reqBytes: number, resBytes: number, now = new Date()): void {
    this.roll(now);
    const s = this.stat(endpoint);
    s.requests += 1;
    s.reqBytes += reqBytes;
    s.resBytes += resBytes;
    this.minute.resBytes += resBytes;
  }

  /** SSE 块级入账（分钟账专用）：流式连接的日账在收尾时一次性入账，分钟速率要按块
   * 实时累计——否则长连接在断开前速率恒为 0。events = 本块 event: 帧头数（估算口径）。 */
  noteSseChunk(bytes: number, events: number): void {
    this.minute.sseBytes += bytes;
    this.minute.sseEvents += events;
  }

  /** 桥帧按 wire 类型聚合字节（每个客户端每帧各计一次，即实际写出量） */
  noteFrame(type: string, bytes: number): void {
    const f = this.minute.frames.get(type) ?? { bytes: 0, count: 0 };
    f.bytes += bytes;
    f.count += 1;
    this.minute.frames.set(type, f);
  }

  /** full=1 整份拉取入账（会话消息路由调用，与 [messages] full 单行日志并行） */
  noteFull(bytes: number): void {
    this.minute.full.count += 1;
    this.minute.full.bytes += bytes;
  }

  /** 取走当前分钟增量并清零（定时汇总与测试共用） */
  takeMinute(): MinuteTraffic {
    const m = this.minute;
    this.minute = emptyMinute();
    return m;
  }

  /**
   * 分钟流量摘要日志（2026-12-05 排查面）：每 intervalMs 取走增量并记一行 info 级
   * `[traffic] minute`——普通响应字节、SSE 字节与事件数、按字节排前三的桥帧类型、
   * 整份拉取次数与字节。日志即时间轴：出现流量异常时按时间段 grep 该行即得速率、
   * 帧类型与整份拉取三件事，不依赖内存日账（零点/重启清零）也不依赖前端上报。
   * 返回停止函数；定时器 unref，不阻止进程退出。
   */
  startMinuteLog(intervalMs = 60_000): () => void {
    const timer = setInterval(() => {
      const m = this.takeMinute();
      log.info("traffic", "minute", {
        res: m.resBytes,
        sse: m.sseBytes,
        events: m.sseEvents,
        top: formatTopFrames(m.frames),
        fullCount: m.full.count,
        fullBytes: m.full.bytes,
      });
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /** SSE 连接收尾入账（事件数 = event: 帧计数估算，字节 = 实际流过字节数） */
  recordSse(endpoint: string, eventBytes: number, events: number, durationMs: number, now = new Date()): void {
    this.roll(now);
    const s = this.stat(endpoint);
    s.requests += 1;
    s.sseConnections += 1;
    s.sseEvents += events;
    s.sseBytes += eventBytes;
    s.sseDurationMs += durationMs;
  }

  /** 只读快照（按响应字节降序）；读取即触发跨零点重置 */
  snapshot(now = new Date()): { day: string; endpoints: EndpointStat[] } {
    this.roll(now);
    return {
      day: this.dayKey,
      endpoints: [...this.stats.values()]
        .map((s) => ({ ...s }))
        .sort((a, b) => b.resBytes + b.sseBytes - (a.resBytes + a.sseBytes)),
    };
  }
}

/** 端点归并键：优先 hono 路由模板（/api/sessions/:id/messages），兜底把
 * 数字/十六进制长段折叠为 :id，防同一 API 形态被会话 id 炸成千行。 */
export function endpointKeyOf(c: Context): string {
  const routePath = (c.req as unknown as { routePath?: string }).routePath;
  if (typeof routePath === "string" && routePath.length > 0) return routePath;
  return "/" + c.req.path.split("/").map((seg) => (/^[0-9a-fA-F-]{8,}$/.test(seg) || /^\d+$/.test(seg) ? ":id" : seg)).join("/");
}

/** 包装响应流只计数不缓冲：热路径零结构化加工；客户端断开走 cancel 回调入账
 * （tee 分支在写侧永不结束时会挂起，绝不作为入账时机）。onChunk 每块回调一次
 * （分钟账的 SSE 实时速率用，可省略）。 */
function countWrap(
  body: ReadableStream,
  onDone: (bytes: number, events: number) => void,
  onChunk?: (bytes: number, events: number) => void,
): ReadableStream {
  const reader = body.getReader();
  let bytes = 0;
  let events = 0;
  let settled = false;
  const finish = (): void => {
    if (!settled) {
      settled = true;
      onDone(bytes, events);
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          controller.close();
        } else {
          const chunkEvents = countSseEvents(value);
          bytes += value.byteLength;
          events += chunkEvents;
          onChunk?.(value.byteLength, chunkEvents);
          controller.enqueue(value);
        }
      } catch (err) {
        finish();
        controller.error(err);
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  });
}

function countSseEvents(chunk: Uint8Array): number {
  // 仅 SSE 流调用：粗数 event: 帧头出现次数（估算口径，计划允许）
  let n = 0;
  const text = new TextDecoder().decode(chunk);
  let idx = text.indexOf("event:");
  while (idx !== -1) {
    n += 1;
    idx = text.indexOf("event:", idx + 6);
  }
  return n;
}

/** 历史窗口读取留痕（2026-12-11 弱网排查面）：GET /api/sessions/:id/messages 成功时记一行，
 *  与 [messages] full 同族、互补——整份请求那行已带 entries/bytes/ms，这里补窗口读取的
 *  字节数与服务端耗时，配合浏览器上报的 [fe.perf] messages（端到端耗时）即可分清
 *  「服务端慢」还是「传输慢」。kind 取自查询参数：before=向更早翻页，cursor=增量，无参=尾窗。
 *  ms = 路由处理耗时。响应没有 content-length 时字节数要到流结束才知道，此时多记 wireMs
 *  （最后一个字节刚交给连接的时刻）；本服务的 JSON 响应到这一步都还没有长度，实际都会带 wireMs。 */
function logMessagesWindow(c: Context, res: Response, bytes: number, ms: number, streamed: boolean, wireMs: number): void {
  if (c.req.query("full") !== undefined) return; // full=1 已有 [messages] full 行
  const kind =
    c.req.query("path") === "1"
      ? c.req.query("before") !== undefined
        ? "path-before"
        : "path"
      : c.req.query("before") !== undefined
        ? "before"
        : c.req.query("cursor") !== undefined
          ? "cursor"
          : "tail";
  const session = c.req.path.split("/")[3] ?? "";
  log.info("messages", "window", {
    session: session.slice(0, 8),
    kind,
    bytes,
    ms,
    ...(streamed ? { wireMs } : {}),
    enc: res.headers.get("content-encoding") ?? "-",
  });
}

/** 请求级计量中间件：挂在 /api/* 鉴权之后、业务路由之前 */
export function trafficMiddleware(meter: TrafficMeter): MiddlewareHandler {
  return async (c, next) => {
    const startedAt = Date.now();
    await next();
    const res = c.res;
    const endpoint = endpointKeyOf(c);
    const reqBytes = Number(c.req.header("content-length") ?? 0) || 0;
    const isSse = (res.headers.get("content-type") ?? "").includes("text/event-stream");
    const handledMs = Date.now() - startedAt;
    const isWindow = endpoint === "/api/sessions/:id/messages" && res.status === 200 && !isSse;
    const contentLength = res.headers.get("content-length");
    if (contentLength !== null) {
      const resBytes = Number(contentLength) || 0;
      if (isSse) {
        meter.recordSse(endpoint, resBytes, 0, Date.now() - startedAt);
      } else {
        meter.record(endpoint, reqBytes, resBytes);
        if (isWindow) logMessagesWindow(c, res, resBytes, handledMs, false, handledMs);
      }
      return;
    }
    if (!res.body) {
      if (isSse) meter.recordSse(endpoint, 0, 0, Date.now() - startedAt);
      else meter.record(endpoint, reqBytes, 0);
      return;
    }
    // 无 content-length（分块/SSE 流）：旁路计数包装，客户端原样收到相同字节流
    c.res = new Response(countWrap(res.body, (bytes, events) => {
      if (isSse) {
        meter.recordSse(endpoint, bytes, events, Date.now() - startedAt);
      } else {
        meter.record(endpoint, reqBytes, bytes);
        if (isWindow) logMessagesWindow(c, res, bytes, handledMs, true, Date.now() - startedAt);
      }
    }, isSse ? (bytes, events) => meter.noteSseChunk(bytes, events) : undefined), res);
  };
}

// ---------------------------------------------------------------- 分钟汇总（2026-12-05 排查面）

/** 一分钟的流量增量（[traffic] minute 日志行的数据源） */
export interface MinuteTraffic {
  /** 普通响应字节（content-length 已知或流式收尾时入账） */
  resBytes: number;
  /** SSE 流写出字节（按块实时累计，含桥帧、心跳、gap 等全部 SSE 写出） */
  sseBytes: number;
  /** SSE event: 帧头计数（估算口径同日账） */
  sseEvents: number;
  /** 桥帧按 wire 类型聚合的字节与帧数（每个客户端每帧各计一次） */
  frames: Map<string, { bytes: number; count: number }>;
  /** full=1 整份拉取次数与字节 */
  full: { count: number; bytes: number };
}

function emptyMinute(): MinuteTraffic {
  return { resBytes: 0, sseBytes: 0, sseEvents: 0, frames: new Map(), full: { count: 0, bytes: 0 } };
}

/** 桥帧类型按字节降序取前 limit 个，格式 `type:bytes,type:bytes`；无帧时为空串 */
export function formatTopFrames(frames: MinuteTraffic["frames"], limit = 3): string {
  return [...frames.entries()]
    .sort((a, b) => b[1].bytes - a[1].bytes)
    .slice(0, limit)
    .map(([type, f]) => `${type}:${f.bytes}`)
    .join(",");
}

// ---------------------------------------------------------------- 系统记账（vnstat）

export interface VnstatSystem {
  available: true;
  interface: string;
  /** 最近一日账（字节） */
  day: { date: string; rx: number; tx: number };
  /** 本月累计账（字节） */
  month: { rx: number; tx: number };
}

export interface VnstatUnavailable {
  available: false;
  reason: string;
}

export function parseVnstatJson(raw: string): VnstatSystem | VnstatUnavailable {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return { available: false, reason: "vnstat 输出不是合法 JSON" };
  }
  const interfaces = (doc as { interfaces?: unknown }).interfaces;
  if (!Array.isArray(interfaces) || interfaces.length === 0) {
    return { available: false, reason: "vnstat 输出无接口数据" };
  }
  const eth0 = interfaces.find((i) => (i as { name?: string }).name === "eth0") ?? interfaces[0];
  const traffic = (eth0 as { traffic?: { day?: unknown[]; month?: unknown[] } }).traffic;
  const dayList = Array.isArray(traffic?.day) ? traffic.day : [];
  const monthList = Array.isArray(traffic?.month) ? traffic.month : [];
  if (dayList.length === 0) {
    return { available: false, reason: "vnstat 尚无按日账（守护刚装/无数据）" };
  }
  const lastDay = dayList[dayList.length - 1] as {
    date?: { year?: number; month?: number; day?: number };
    rx?: number;
    tx?: number;
  };
  const d = lastDay.date ?? {};
  const monthTotal = monthList.reduce<{ rx: number; tx: number }>(
    (acc, m) => ({ rx: acc.rx + (Number((m as { rx?: number }).rx) || 0), tx: acc.tx + (Number((m as { tx?: number }).tx) || 0) }),
    { rx: 0, tx: 0 },
  );
  return {
    available: true,
    interface: (eth0 as { name?: string }).name ?? "eth0",
    day: {
      date: `${d.year ?? "?"}-${String(d.month ?? "?").padStart(2, "0")}-${String(d.day ?? "?").padStart(2, "0")}`,
      rx: Number(lastDay.rx) || 0,
      tx: Number(lastDay.tx) || 0,
    },
    month: monthTotal,
  };
}

async function readVnstatDefault(): Promise<string> {
  const { stdout } = await execFileAsync("vnstat", ["--json"], { timeout: 4000 });
  return stdout;
}

export interface TrafficRouteDeps {
  meter: TrafficMeter;
  readVnstat?: () => Promise<string>;
}

/** GET /api/stats/traffic 只读查询：webui 端点日账 + vnstat 系统账快照 */
export function createTrafficRoutes(deps: TrafficRouteDeps): Hono {
  const app = new Hono();
  const readVnstat = deps.readVnstat ?? readVnstatDefault;
  app.get("/api/stats/traffic", route(async (c: Context) => {
    const snap = deps.meter.snapshot();
    let system: VnstatSystem | VnstatUnavailable;
    try {
      system = parseVnstatJson(await readVnstat());
    } catch (err) {
      system = { available: false, reason: err instanceof Error ? err.message : String(err) };
    }
    return c.json({ ...snap, generatedAt: new Date().toISOString(), system });
  }));
  return app;
}
