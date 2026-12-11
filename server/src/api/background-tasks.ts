// 会话第四态「后台运行中」jsonl 解析（docs08-2026-10-23-24-batch 任务 12，GAP-3）。
// 数据源钉死为会话 jsonl 磁盘文件：spawn 回执（toolResult 消息 details.run_in_background
// === true 且 details.status ∈ {running,pending}）且无同 task_id 的完成通知条目
//（custom_message customType="omo-senpi:wake" 且 content 以 "task completion" 开头）
//即派生 background_running。解析口径与 web/src/components/chat/subagent-data.ts
//（collectSubagentCalls 的 dispatched 判定 + lib/task-completion.ts 的通知解析）保持
//一致——服务端独立实现同口径，不跨包 import web 模块。
//
// 与 web 口径的对齐点：
// - 回执取 message.role==="toolResult" 的 details（web parseFinalSnapshot 读 toolResult
//   消息体 details）；同 toolCallId 多条回执后者覆盖（web toolResults Map 同语义）；
// - 完成通知任意到达即终局化（web 不校验通知 status 词表，覆盖回执启动态）；
// - 启动态判定宁漏勿错：details 缺失 / task_id 缺失 / 字段类型不符一律不计入
//   （web 同款字段级窄化），畸形行（非 JSON / 非 Message entry）静默跳过。
//
// 2026-12-11（UA3 发消息卡 9–12 秒定因）：sessionBackgroundRunning 原先文件一变就整读
// 整解析（255MB 会话每遍 1–2 秒），而空闲回收判定每条引擎 wire 事件都会调它、回合中
// 引擎持续追加，mtime+size 缓存几乎每次失效。现改为按字节偏移只解析新增的完整行
// （session-follow.ts），逐行口径抽成 BackgroundTaskFold 供纯函数与增量读共用。
import { existsSync, statSync } from "node:fs";
import { followSessionLines, parseTailLine, readAllSessionLines, type SessionFollowState } from "./session-follow";

/** 启动态回执的合法 status 词表（与 web subagent-data dispatched 判定一致） */
const STARTUP_STATUSES = new Set(["running", "pending"]);

function obj(v: unknown): Record<string, unknown> | null {
  return v != null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

/** 结构化 senpi-task.completion 载荷 → taskId（web task-completion.ts parseStructured
 *  的 task_id 深度 ≤4 走查同构；此处的消费只需 taskId——终局化判定与 status 词表无关） */
function structuredTaskId(raw: unknown): string | undefined {
  let found: Record<string, unknown> | null = null;
  const walk = (node: unknown, depth: number): void => {
    if (found || depth > 4) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    const o = obj(node);
    if (!o) return;
    const id = str(o.task_id);
    if (id != null) {
      found = o;
      return;
    }
    if (typeof o.details !== "undefined") walk(o.details, depth + 1);
  };
  walk(raw, 0);
  const hit = found as Record<string, unknown> | null;
  return hit ? str(hit.task_id) : undefined;
}

/** 完成通知条目 → taskId（结构化优先，文本 "id:" 兜底——两形态均 web 同构） */
function completionTaskId(entry: Record<string, unknown>): string | undefined {
  const content = typeof entry.content === "string" ? entry.content : "";
  const structured = structuredTaskId(entry.details);
  if (structured) return structured;
  const m = /\bid:(\S+)/.exec(content);
  return m ? m[1] : undefined;
}

/**
 * 后台任务折叠状态（2026-12-11 起纯函数与增量读共用同一份逐行归约——两条路径的
 * 结论必须一致，口径只此一处）。pushLine 收原始行（未 trim），pushEntry 收已解析条目。
 */
class BackgroundTaskFold {
  // toolCallId → 启动态回执的 taskId（后到覆盖；非启动态回执覆盖即清除）
  private readonly startupByCall = new Map<string, string>();
  private readonly completions = new Set<string>();

  pushLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (trimmed === "") return;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      return; // 垃圾行 / 撕裂尾行：与 web entries 消费同款静默容错
    }
    this.pushEntry(entry);
  }

  pushEntry(entry: unknown): void {
    const e = obj(entry);
    if (!e) return;
    if (e.customType === "omo-senpi:wake") {
      const content = typeof e.content === "string" ? e.content : "";
      if (!content.startsWith("task completion")) return;
      const taskId = completionTaskId(e);
      if (taskId) this.completions.add(taskId);
      return;
    }
    const msg = obj(e.message);
    if (!msg || msg.role !== "toolResult" || typeof msg.toolCallId !== "string" || msg.toolCallId === "") {
      return;
    }
    const details = obj(msg.details);
    if (!details) {
      this.startupByCall.delete(msg.toolCallId);
      return;
    }
    const bg = details.run_in_background === true;
    const status = str(details.status);
    const taskId = str(details.task_id);
    if (bg && status != null && STARTUP_STATUSES.has(status) && taskId != null) {
      this.startupByCall.set(msg.toolCallId, taskId);
    } else {
      this.startupByCall.delete(msg.toolCallId);
    }
  }

  get running(): boolean {
    for (const taskId of this.startupByCall.values()) {
      if (!this.completions.has(taskId)) return true;
    }
    return false;
  }

  /** 残行试探：残行此刻若已是完整 JSON 条目，按「它成立」给出结论（与整读把无换行末行
   *  一并处理同口径）。试探不改已提交状态；残行真正换行后仍会正常入账（幂等）。 */
  runningWithTail(tail: Buffer): boolean {
    if (tail.length === 0) return this.running;
    const parsed = parseTailLine(tail);
    if (parsed === undefined) return this.running;
    const probe = new BackgroundTaskFold();
    for (const [call, taskId] of this.startupByCall) probe.startupByCall.set(call, taskId);
    for (const taskId of this.completions) probe.completions.add(taskId);
    probe.pushEntry(parsed);
    return probe.running;
  }
}

/**
 * 会话 jsonl 文本 → 是否存在未终局的后台任务（纯函数，逐行容错；增量读的对照基准）。
 * 口径：任一 toolResult 回执启动态（run_in_background===true 且 status∈{running,pending}
 * 且 task_id 非空）且无同 task_id 完成通知 → true。同 toolCallId 后到回执覆盖先到
 * （重复回执 / 后到的真终态回执都按最后一条计，duplicated-terminal 对抗类）。
 */
export function hasRunningBackgroundTask(jsonlText: string): boolean {
  const fold = new BackgroundTaskFold();
  for (const line of jsonlText.split("\n")) fold.pushLine(line);
  return fold.running;
}

/** 磁盘缓存项：mtime+size 未变不重读（列表每次刷新都过一遍所有会话行，jsonl 全量
 *  解析代价须摊销；服务重启后缓存为空自然重读——第四态恢复不依赖内存态）。
 *  2026-12-11 起缓存项自带增量跟随状态：文件变大只解析新增的完整行（fold 为已提交的
 *  折叠状态，不含残行），不再整读。跟随状态缺席时下一次变化走整读重建。 */
interface CacheEntry {
  mtimeMs: number;
  size: number;
  value: boolean;
  follow?: { state: SessionFollowState; fold: BackgroundTaskFold };
}

/** 缓存条数上限（LRU，命中重插到队尾）：会话列表每次刷新都会过一遍全部会话行，
 *  逐出只是让该会话下次整读重建，不影响正确性。 */
export const BACKGROUND_STATE_CACHE_CAPACITY = 512;

const cache = new Map<string, CacheEntry>();

function cachePut(path: string, entry: CacheEntry): void {
  cache.delete(path);
  cache.set(path, entry);
  while (cache.size > BACKGROUND_STATE_CACHE_CAPACITY) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** 单会话 jsonl → 是否后台运行中（文件缺失/读失败/超时外的任何异常 → false，绝不炸列表）。 */
export function sessionBackgroundRunning(sessionPath: string): boolean {
  try {
    if (!existsSync(sessionPath)) return false;
    const st = statSync(sessionPath);
    // 引擎死亡冻结：死亡时刻指纹未变 → 该回执对应的任务子会话可证明已死（spike §4）
    if (frozenByEngineDeath(sessionPath, st)) return false;
    const hit = cache.get(sessionPath);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      cachePut(sessionPath, hit); // LRU 触碰
      return hit.value;
    }
    let fold: BackgroundTaskFold;
    let state: SessionFollowState;
    const grown = hit?.follow ? followSessionLines(sessionPath, st, hit.follow.state) : null;
    if (hit?.follow && grown) {
      for (const line of grown.lines) hit.follow.fold.pushLine(line);
      fold = hit.follow.fold;
      state = grown.state;
    } else {
      // 首次 / 无跟随状态 / 文件被替换、原地重写、变小、短读（followSessionLines 返回 null）：整读重建
      const all = readAllSessionLines(sessionPath, st, "background");
      if (!all) return false;
      fold = new BackgroundTaskFold();
      for (const line of all.lines) fold.pushLine(line);
      state = all.state;
    }
    const value = fold.runningWithTail(state.tail);
    cachePut(sessionPath, { mtimeMs: st.mtimeMs, size: st.size, value, follow: { state, fold } });
    return value;
  } catch {
    return false;
  }
}

/** 清空磁盘缓存（服务重启模拟 / 单测隔离用） */
export function clearBackgroundStateCache(): void {
  cache.clear();
}

// 引擎死亡假阳性修复（orphan-ledger 2026-10-31，spike §5.2 第二缺陷）：回执已落盘 +
// 引擎进程死亡 → jsonl 永不再来完成通知，纯重算恒为 true（运行 2 实测 18 次轮询贯穿
// 引擎重启全为真）。引擎死亡经 owner-fd 看门狗在 ≤2s 内杀死全部任务子会话，此刻的
// 启动态回执是「可证明已死」——记录死亡时刻的文件指纹（mtime+size），推导面见到
// 指纹未变即抑制为 false；指纹变化（死亡后 jsonl 有新活动，如新 spawn / 完成 / 回合
// 写入）即解除抑制恢复常态推导（新回执自然重新派生，不误伤后续真实运行）。
// 内存态：服务重启后冻结集为空（孤儿清扫已杀光遗留引擎，属既有口径，不在本批范围）。

/** 会话路径 → 引擎死亡时刻的文件指纹（与 CacheEntry 同形态，便于同款比对） */
const deadFrozen = new Map<string, CacheEntry>();

/**
 * 引擎死亡失效：对这些会话冻结当前 jsonl 磁盘指纹并清缓存（下次推导强制重算，
 * 命中冻结指纹 → false）。文件缺失 / stat 失败的会话无指纹可冻，仅清缓存。
 */
export function invalidateBackgroundStateOnEngineDeath(sessionPaths: string[]): void {
  for (const path of sessionPaths) {
    cache.delete(path);
    try {
      if (!existsSync(path)) {
        deadFrozen.delete(path);
        continue;
      }
      const st = statSync(path);
      deadFrozen.set(path, { mtimeMs: st.mtimeMs, size: st.size, value: false });
    } catch {
      deadFrozen.delete(path);
    }
  }
}

/** 死亡指纹仍在且与当前文件一致 = 死亡后无任何 jsonl 活动，启动态可证明已死 */
function frozenByEngineDeath(path: string, st: { mtimeMs: number; size: number }): boolean {
  const frozen = deadFrozen.get(path);
  if (!frozen) return false;
  if (frozen.mtimeMs === st.mtimeMs && frozen.size === st.size) return true;
  deadFrozen.delete(path); // 死亡后有新活动：解除抑制，恢复常态推导
  return false;
}
