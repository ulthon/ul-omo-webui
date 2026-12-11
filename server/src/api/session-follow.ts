// 会话 jsonl 追加跟随（2026-12-11，UA3 发消息卡 9–12 秒定因修复）：按字节偏移只读新增的
// 完整行。后台任务判断（background-tasks.ts）与思考档直读（engine-runtime.ts）原先每次
// 调用都整读会话文件——255MB 的会话每遍 1–2 秒，引擎每追加一条都可能触发一次，主线程
// 被占满。本模块让两处共用同一套「记住读到哪、只解析新增行」的读取面。
// 正确性口径（宁可多整读一遍，不可错判）：
// - 按字节切行：只把以 0x0A 结尾的完整行解码成文本；残行保留原始字节（UTF-8 多字节
//   字符被读取边界切开时解码会产生替换符，整行解析失败即丢回执——后台任务在跑的引擎
//   会被误判空闲回收，正是本模块要防的事故）；
// - 文件身份：dev+ino、文件头字节、已见内容末尾之前的锚点字节任一不符，或文件比已见的短、
//   短读，followSessionLines 一律返回 null，由调用方整读重建；
// - 末行无换行：完整行只认到换行符为止；残行是否「此刻已成立」由调用方用 parseTailLine
//   试探，口径与整读纯函数把无换行末行一并处理一致。
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import type { Stats } from "node:fs";
import { logWholeSessionRead } from "../obs/session-io";

/** 文件头指纹字节数（原始字节比对） */
const HEAD_BYTES = 256;
/** 已见内容末尾之前保留的锚点字节数（防同 inode 原地重写成更大文件、残行区间被截短后
 *  重新长回去被当成追加） */
const ANCHOR_BYTES = 64;

export interface SessionFollowState {
  dev: number;
  ino: number;
  /** 已消费到的字节偏移（最后一个已消费换行符之后，即残行起点） */
  offset: number;
  /** 文件头字节（建基线时的前 HEAD_BYTES 字节，文件更短则取全部） */
  head: Buffer;
  /** 已见内容末尾（offset + tail.length）之前的锚点字节（最多 ANCHOR_BYTES） */
  anchor: Buffer;
  /** 末尾未终止的残行原始字节 */
  tail: Buffer;
}

export interface SessionLines {
  /** 自上次位置起新增的完整行（不含换行符，未 trim） */
  lines: string[];
  state: SessionFollowState;
}

/** 在已打开的 fd 上定长读取：读满才返回；短读（文件比预期短）→ null */
function readExactly(fd: number, position: number, length: number): Buffer | null {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const n = readSync(fd, buf, filled, length - filled, position + filled);
    if (n <= 0) return null;
    filled += n;
  }
  return buf;
}

/** 切出 buffer 里全部以 0x0A 结尾的完整行；restFrom 为其后残行起点 */
function splitCompleteLines(buffer: Buffer): { lines: string[]; restFrom: number } {
  const lines: string[] = [];
  let start = 0;
  for (;;) {
    const nl = buffer.indexOf(0x0a, start);
    if (nl === -1) break;
    lines.push(buffer.toString("utf8", start, nl));
    start = nl + 1;
  }
  return { lines, restFrom: start };
}

/** 新锚点：seen 为自旧 offset 起到新的已见末尾的全部字节（旧残行 + 新增），不足
 *  ANCHOR_BYTES 的部分从旧锚点尾部补 */
function anchorBefore(anchor: Buffer, seen: Buffer): Buffer {
  if (seen.length >= ANCHOR_BYTES) return Buffer.from(seen.subarray(seen.length - ANCHOR_BYTES));
  const fromAnchor = Math.min(anchor.length, ANCHOR_BYTES - seen.length);
  return Buffer.concat([anchor.subarray(anchor.length - fromAnchor), seen]);
}

/** 整读建立基线：返回当前全部完整行与初始状态（残行留在 state.tail，不进 lines）。读失败 → null。
 *  读完整文件后留痕（source 标明是哪一处首见，排查「还有谁在整读」用）。
 *  状态里的缓冲一律拷贝切出：subarray 共享底层内存，会让整读的大缓冲随缓存常驻。 */
export function readAllSessionLines(
  path: string,
  st: Stats,
  source: "background" | "thinking-level",
): SessionLines | null {
  let buffer: Buffer;
  const startedAt = Date.now();
  try {
    buffer = readFileSync(path);
  } catch {
    return null;
  }
  logWholeSessionRead(source, path, buffer.length, Date.now() - startedAt);
  const { lines, restFrom } = splitCompleteLines(buffer);
  return {
    lines,
    state: {
      dev: st.dev,
      ino: st.ino,
      offset: restFrom,
      head: Buffer.from(buffer.subarray(0, Math.min(buffer.length, HEAD_BYTES))),
      anchor: Buffer.from(buffer.subarray(Math.max(0, buffer.length - ANCHOR_BYTES))),
      tail: Buffer.from(buffer.subarray(restFrom)),
    },
  };
}

/** 增量跟随：文件仍是同一文件的追加延伸 → 只返回新增的完整行；被替换、原地重写、
 *  变小、短读任一发生 → null（调用方整读重建）。 */
export function followSessionLines(path: string, st: Stats, state: SessionFollowState): SessionLines | null {
  if (state.dev !== st.dev || state.ino !== st.ino) return null;
  // 已见内容的末尾（残行起点 + 残行长度）；文件比已见的还短 = 被截短
  const seenEnd = state.offset + state.tail.length;
  if (st.size < seenEnd) return null;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const head = readExactly(fd, 0, state.head.length);
    if (!head || !head.equals(state.head)) return null;
    const anchorStart = Math.max(0, seenEnd - ANCHOR_BYTES);
    const anchor = readExactly(fd, anchorStart, seenEnd - anchorStart);
    if (!anchor || !anchor.equals(state.anchor)) return null;
    // 新增字节从已见末尾起读
    const fresh = st.size > seenEnd ? readExactly(fd, seenEnd, st.size - seenEnd) : Buffer.alloc(0);
    if (!fresh) return null;
    // seen 自 state.offset 起：旧残行 + 新增字节；restFrom 是其间的最后一个换行符之后
    const seen = state.tail.length === 0 ? fresh : Buffer.concat([state.tail, fresh]);
    const { lines, restFrom } = splitCompleteLines(seen);
    return {
      lines,
      state: {
        dev: st.dev,
        ino: st.ino,
        offset: state.offset + restFrom,
        head: state.head,
        anchor: anchorBefore(state.anchor, seen),
        tail: Buffer.from(seen.subarray(restFrom)),
      },
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** 残行试探：残行此刻若已是完整 JSON 条目则返回解析值（与整读把无换行末行一并处理
 *  同口径）；撕裂 / 空白 / 非对象 → undefined。 */
export function parseTailLine(tail: Buffer): unknown | undefined {
  if (tail.length === 0) return undefined;
  const text = tail.toString("utf8").trim();
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
