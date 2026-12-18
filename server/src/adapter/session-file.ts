// 会话 jsonl 磁盘直读（docs08-2026-10-22-batch 任务 16 / GAP-6 修复起）：
// 首载不再经引擎全量 getEntries（冷 spawn + 全量传输是切换耗时主因，任务 1 归因），
// 改为服务端直接读会话文件。title-gen.ts 直读先例：直读不抢占活跃会话、不进
// runExclusive、不触发 switchTo。
//
// 2026-12-06 会话索引（session-index.ts）：尾窗/翻页/增量/模型切换/压缩记录改为
// 「先按文件建行级索引，再按偏移直接读」——此前这些读取每次都从第 0 字节扫文件，
// 144MB 的会话切回增量 8s、模型归因回读 11.7s（UA7 实测），全在主线程串行拖住整个
// 服务。本模块对外的函数签名、返回形态、游标与 409 口径不变，只是内部换了索引。
// readAllEntries（full=1 整份）仍为正向流式顺序读：它本来就要交付全部条目。
//
// 分页契约：
//   readTailEntries(path)      尾窗（最新 PAGE_LIMIT 条对话条目或累计 ≥8MB，文件序；失败回复的
//                              重试与 custom 簿记不占名额、随窗下发，见 countsTowardWindow）
//   readEntriesBefore(path, beforeId)  上一窗：从 beforeId 起再向更早收一窗
//                              （含 beforeId 本身作重叠锚——客户端按 id 去重后恰补
//                              新条目，拼缝零重复零丢失；重叠覆盖 toolCall/Result 跨界）
//   readAllEntries(path)       正向流式全量（full=1 磁盘主读路径；逐块读禁整读）
//   readEntriesAfter(path, afterId)    前向增量：afterId 之后全部条目，≥8MB 截停
//   读到文件头（session header 行不计条目）时 hasMore=false——比窗口短的会话不报
//   hasMore，前端不再翻页。
//   beforeId/afterId 不在文件中 → 抛 cursor_invalid（路由转 409）。
//
// 残行约定：文件末尾无换行的不完整行（写入进行中）丢弃——与引擎侧"读到即完整条目"
// 语义一致；header 行与损坏行跳过。
import { open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import type { EngineEntry } from "./engine-adapter";
import { CHUNK_BYTES, parseEntryLine } from "./session-line";
import type { CompactionScan } from "./session-line";
import {
  readAfter,
  readModelChanges,
  readPathWindow,
  readTailWindow,
  readWindowBefore,
  scanCompactions,
} from "./session-index";
import type { PathWindow } from "./session-index";

export {
  CHUNK_BYTES,
  OVERLAP,
  PAGE_LIMIT,
  TAIL_WINDOW,
  WINDOW_BYTE_CAP,
  CursorInvalidError,
} from "./session-line";
export type { CompactionScan, CompactionSummaryRow } from "./session-line";

/** 尾窗读结果：entries 恒为文件序（旧→新） */
export interface TailWindowPage {
  entries: EngineEntry[];
  /** 本窗最旧条目 id（前端 ?before= 游标）；空窗为 null */
  oldestId: string | null;
  /** 文件最新条目 id（前向增量 cursor 同源） */
  leafId: string | null;
  /** 文件头方向还有更早条目（可继续翻页） */
  hasMore: boolean;
}

/** 前向增量读结果（任务 13 / F4 IS-2 切回校准磁盘优先）：entries 为 afterId 之后
 *  的条目（文件序）；cursor 为响应游标——读尽时即文件末条目 id（afterId 之后无新
 *  条目时即 afterId 本身，对齐引擎 getEntries(since) 增量 0 条回 leafId 的语义），
 *  字节截停时为最后交付条目 id。 */
export interface AfterReadResult {
  entries: EngineEntry[];
  cursor: string;
}

export interface FullReadResult {
  entries: EngineEntry[];
  leafId: string | null;
}

/** 尾窗直读：最新 PAGE_LIMIT 条对话条目（失败回复的重试与 custom 簿记不占名额、随窗下发）
 *  或累计 8MiB（文件序）；空会话（仅 header）返回空窗 */
export async function readTailEntries(sessionPath: string): Promise<TailWindowPage> {
  return readTailWindow(sessionPath);
}

/** 上一窗直读：从 beforeId 起向更早收一窗（含 beforeId 重叠锚，文件序） */
export async function readEntriesBefore(sessionPath: string, beforeId: string): Promise<TailWindowPage> {
  return readWindowBefore(sessionPath, beforeId);
}

/** 路径模式直读（B1，2026-12-17）：从叶沿父链收一窗；裸 before 的文件序窗口保持不变 */
export async function readPathEntries(
  sessionPath: string,
  opts: { leafId?: string | null; beforeId?: string | null },
): Promise<PathWindow> {
  return readPathWindow(sessionPath, opts);
}

/**
 * 正向流式全量读（任务 5 / full=1 磁盘主读路径）：fs.open + CHUNK_BYTES 顺序分块
 * 读 + StringDecoder 拼接（多字节字符跨块不坏）+ 行边界切分；逐块读禁整读。
 * header 行与损坏行跳过、末尾无换行残行丢弃，与 reverseScan 同约定（索引前同款）。
 */
export async function readAllEntries(sessionPath: string): Promise<FullReadResult> {
  const fh = await open(sessionPath, "r");
  try {
    const size = (await fh.stat()).size;
    const decoder = new StringDecoder("utf8");
    const entries: EngineEntry[] = [];
    let pos = 0;
    let carry = "";
    let leafId: string | null = null;
    while (pos < size) {
      const step = Math.min(CHUNK_BYTES, size - pos);
      const buf = Buffer.alloc(step);
      const { bytesRead: read } = await fh.read(buf, 0, step, pos);
      if (read <= 0) break;
      pos += read;
      const text = carry + decoder.write(buf.subarray(0, read));
      const parts = text.split("\n");
      carry = parts.pop() ?? "";
      for (const part of parts) {
        const entry = parseEntryLine(part);
        if (!entry) continue;
        entries.push(entry);
        leafId = entry.id;
      }
    }
    return { entries, leafId };
  } finally {
    await fh.close();
  }
}

/**
 * 前向增量直读（任务 13 / F4 IS-2）：?cursor= 前向增量不经引擎冷 spawn，服务端按
 * 索引定位 afterId 的字节偏移，只读其后的新条目。语义对齐引擎 getEntries(since)。
 * afterId 不在文件中（compaction 重写/换代）抛 CursorInvalidError（路由转 409，客户端
 * 升级 full=1）；字节上限 WINDOW_BYTE_CAP 与尾窗同源：累计 ≥8MiB 截停（至少保 1 条），
 * cursor 回退最后交付条目 id（前端 setCursor 后下次校准续读，不丢数据）。
 */
export async function readEntriesAfter(sessionPath: string, afterId: string): Promise<AfterReadResult> {
  return readAfter(sessionPath, afterId);
}

/**
 * 模型变更精筛读（模型归因回读，GET /api/sessions/:id/model-changes）：只回
 * model_change 条目（文件序）；按索引里的位置列表只读那几行。
 */
export async function readModelChangeEntries(sessionPath: string): Promise<EngineEntry[]> {
  return readModelChanges(sessionPath);
}

/**
 * 压缩记录精筛读（2026-11-25 统计页签「上下文压缩」分区）：收集 compaction 条目、
 * 其后首条有效 assistant 回复的上下文用量与每次压缩时的轮数，并累计会话内思考 token，
 * 供 GET /api/sessions/:id/compactions 磁盘直读——会话统计 RPC（get_session_stats）不带
 * 压缩计数也不合计思考，这些事实只落在会话文件上。按整个会话文件计数（不按当前分支
 * 过滤，2026-11-25 用户定口径）。索引建表时已记好每条的角色、思考 token、上下文水位与
 * 压缩前水位，这里纯索引计算。
 */
export async function readCompactionSummaries(sessionPath: string): Promise<CompactionScan> {
  return scanCompactions(sessionPath);
}
