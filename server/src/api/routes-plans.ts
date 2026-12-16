// 计划执行进度路由（r10 todo 12）+ 暂停/恢复控制面（2026-10-31 方案 b；2026-12-15 改版）：
// 会话绑定的 goal 计划 todo 勾选态速览 + 对绑定 work 的暂停（写 status=user_paused
// + abort 当回合 + 等回合落定 + 收尾提示词让主代理自己停子代理）/ 恢复（写回 active
// + 恢复提示词先对账暂停说明再续跑）。每次暂停/恢复落一行 [plan] 日志。
// 直读项目 .omo 存储两件套——boulder.json（会话→work 绑定）+ plans/*.md（todo 行）。
// 写路径收敛为单文件单字段（boulder.json 绑定 work 的 status），读写机制见
// boulder-store.ts 头注释（tmp+rename 原子写、引擎状态门语义）。
//
// —— 会话→work 绑定规则（2026-10-28 磁盘实证）——
// boulder.json works[*].session_ids 形如 "senpi:01a17aca-…"（agent 前缀 + durable uuid）；
// webui 的 durable 会话 id（磁盘 jsonl header id，resolveSessionRow 的 id 字段）即该 uuid
// 本身（实证：~/.omo/agent/sessions/<encoded-cwd>/*.jsonl header id 与 boulder 条目去前缀
// 后同形）。因此绑定判定 = 条目去掉任意 "<agent>:" 前缀后与 durable id 精确相等：
//   entry === id || entry.endsWith(":" + id)
// 且 boulder.json 只从该会话所属项目 cwd（row.cwd）读取——按项目天然隔离，多项目/
// 多会话不串台（别的会话/别的项目/无 boulder 均得 bound:false，前端整块隐藏）。
// 同一会话被多个 work 绑定时优先 active_work_id，否则取 works 键序第一个。
//
// —— 计划 todo 行语法 ——
// 仅认列首（column-zero）的 `- [ ] N. 标题` / `- [x] N. 标题`（N 为纯数字）；
// 缩进续行（嵌套细节行）与非数字行（终验 F1-F4 等）一律忽略。
// 当前步 = 文件序首个未勾选行（顺序执行语义；全勾选 → currentTitle=null）。
import { readFile } from "node:fs/promises";
import { resolve as resolvePath, sep } from "node:path";
import { ACTIVE_STATUS, COMPLETED_STATUS, USER_PAUSED_STATUS, getBoundWork, setBoundWorkStatus } from "./boulder-store";
import { Hono } from "hono";
import { ApiError, requireParam, route } from "./http";
import { log, type LogVal } from "../obs/logger";
import type { EngineGateway } from "./engine-runtime";
import type { EngineSessionSummary } from "../adapter/engine-adapter";

/** 单条计划 todo 行（列首 `- [ ] N. 标题` 语法产物） */
export interface PlanTodoRow {
  num: number;
  title: string;
  done: boolean;
}

/** 计划 todo 汇总：N/M + 当前步（首个未勾选行；无未勾选为 null） */
export interface PlanTodoSummary {
  done: number;
  total: number;
  currentTitle: string | null;
}

/** GET /api/sessions/:id/plan-progress 响应：bound:false 时其余字段缺席 */
export interface PlanProgressSnapshot {
  bound: boolean;
  planName?: string;
  done?: number;
  total?: number;
  currentTitle?: string | null;
  /** 绑定 work 的 boulder 键（bound:true 时回传，供控制面定位） */
  workId?: string;
  /** 绑定 work 的 status 原样（引擎无枚举校验，任意字符串透传；缺失为 null）。
   *  "user_paused" = 用户暂停（续跑钩子永久沉默）；"active"/"paused" 为引擎可续跑态。 */
  status?: string | null;
}

/** 列首 todo 行：`- [([ x])] (数字). 标题`——缩进行不匹配（列首锚定），F 前缀行不匹配（纯数字捕获） */
const PLAN_TODO_ROW = /^- \[([ x])\] (\d+)\. (.+)$/;

/** 计划 md → todo 行集：仅列首数字行；CRLF 归一；标题去尾随空白。
 *  任何输入（含空串/无 todo 行）都不抛错——空数组即「无可展示项」。 */
export function parsePlanTodos(md: string): PlanTodoRow[] {
  const rows: PlanTodoRow[] = [];
  for (const rawLine of md.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const m = PLAN_TODO_ROW.exec(line);
    if (!m) continue;
    rows.push({ num: Number(m[2]), title: m[3].trimEnd(), done: m[1] === "x" });
  }
  return rows;
}

/** todo 行集 → 汇总：done/total + 当前步（文件序首个未勾选行，含编号前缀展示） */
export function summarizePlanTodos(rows: PlanTodoRow[]): PlanTodoSummary {
  const current = rows.find((r) => !r.done) ?? null;
  return {
    done: rows.filter((r) => r.done).length,
    total: rows.length,
    currentTitle: current ? `${current.num}. ${current.title}` : null,
  };
}

/** boulder.json 的 work 条目（仅取绑定与计划定位所需字段，宽松形状） */
interface BoulderWork {
  session_ids?: unknown;
  active_plan?: unknown;
  plan_name?: unknown;
  status?: unknown;
}

/** 绑定判定：boulder 会话键形如 "<agent>:<uuid>"，与 durable id（uuid 本身）按
 *  去前缀精确相等匹配。 */
function sessionKeyMatches(entry: unknown, sessionId: string): boolean {
  return typeof entry === "string" && (entry === sessionId || entry.endsWith(`:${sessionId}`));
}

/** boulder.json（宽松 unknown 形状）→ 当前会话绑定的 work 定位；
 *  无 works / 无匹配 / 结构畸形一律 null（调用方按未绑定隐藏，不崩）。 */
export function matchBoundWork(
  boulder: unknown,
  sessionId: string,
): { workId: string; planName: string; activePlan: string; status: string | null } | null {
  if (typeof boulder !== "object" || boulder === null) return null;
  const works = (boulder as { works?: unknown }).works;
  if (typeof works !== "object" || works === null) return null;
  const activeWorkId = (boulder as { active_work_id?: unknown }).active_work_id;
  const matches: string[] = [];
  for (const [workId, raw] of Object.entries(works as Record<string, unknown>)) {
    const work = raw as BoulderWork;
    if (!Array.isArray(work?.session_ids)) continue;
    if (work.session_ids.some((entry) => sessionKeyMatches(entry, sessionId))) matches.push(workId);
  }
  if (matches.length === 0) return null;
  // 多命中（罕见）：active_work_id 优先，其余取键序第一个
  const workId = matches.includes(String(activeWorkId)) ? String(activeWorkId) : matches[0];
  const work = (works as Record<string, BoulderWork>)[workId];
  const activePlan = typeof work.active_plan === "string" && work.active_plan !== "" ? work.active_plan : "";
  const planName = typeof work.plan_name === "string" && work.plan_name !== "" ? work.plan_name : workId;
  const status = typeof work.status === "string" ? work.status : null;
  if (activePlan === "") return null;
  return { workId, planName, activePlan, status };
}

/** 项目 cwd + 会话 id → 计划进度快照（全只读）。
 *  boulder 缺失/损坏/无绑定 → bound:false；work 已绑定但计划文件不可读/无 todo 行 →
 *  bound:true 且 total=0（绑定真实存在，仅无可展示数据——前端按 total=0 隐藏）。 */
export async function loadPlanProgress(cwd: string, sessionId: string): Promise<PlanProgressSnapshot> {
  let boulder: unknown;
  try {
    boulder = JSON.parse(await readFile(resolvePath(cwd, ".omo", "boulder.json"), "utf8"));
  } catch {
    return { bound: false };
  }
  const work = matchBoundWork(boulder, sessionId);
  if (!work) return { bound: false };
  const { status, workId, planName } = work;
  // 计划路径以 cwd 为基解析，且必须落在 cwd 内（active_plan 来自外部文件，防越界读）
  const planPath = resolvePath(cwd, work.activePlan);
  if (planPath !== cwd && !planPath.startsWith(cwd + sep)) {
    return { bound: true, planName, workId, status, done: 0, total: 0, currentTitle: null };
  }
  let summary: PlanTodoSummary = { done: 0, total: 0, currentTitle: null };
  try {
    summary = summarizePlanTodos(parsePlanTodos(await readFile(planPath, "utf8")));
  } catch {
    // 计划文件缺失/不可读：保持 0/0 空汇总（bound 真实，展示层隐藏）
  }
  return { bound: true, planName, workId, status, ...summary };
}

/** 会话行网关（结构能力探测先例同 routes-session.ts）：真实 registry 提供
 *  resolveSessionRow（纯读不 spawn），fake 测试按需提供。 */
type SessionRowGateway = EngineGateway & {
  resolveSessionRow?: (sessionId: string) => Promise<EngineSessionSummary | null>;
};

export interface PlansRouteDeps {
  engines: SessionRowGateway;
}

/** 暂停收尾提示词（2026-12-15 改版）：页面先写 user_paused、打断当前回合，再把这段话
 *  作为用户消息发给主代理，由它自己停子代理、核对勾选、留暂停说明。措辞依据
 *  ul-disk-workspace 会话五次手动暂停的实证：第一次它翻技能找「怎么暂停」约 1 分钟；
 *  让子代理「收尾再停」它们又跑十几分钟且每完成一个就唤醒主代理，第二次起它自己改成
 *  立即 task_cancel；耗时大头是台账/记忆登记。开头一句点明是页面操作，便于会话文件
 *  与日志对账（用户手打的「暂停计划」与之可区分）。 */
export const PAUSE_PROMPT = [
  "用户通过页面点击了「暂停执行」，当前计划已暂停。.omo/boulder.json 的状态已由页面置为 user_paused，不要改它。立即收尾，不要开始任何新工作：",
  "1. 不再派发子代理、后台任务或长命令。",
  "2. 列出所有在飞的子代理和后台任务，立即逐个 task_cancel（后台会话用 kill_bash，团队成员用 shutdown_request），不等它们跑完。",
  "3. 核对 todo 与计划文件的勾选和实际进度一致。",
  "4. 写一份简短的暂停说明到 .omo/ulw-execute/ 下：进度、被取消任务当时的落点、未提交改动的位置、恢复时从哪里接。不写台账，不写记忆。",
  "5. 用几行汇报后停止，等待用户指示。之后收到子代理结束通知只登记，不做新事。",
].join("\n");

/** 恢复提示词：先读暂停说明对账现场再续跑（会话压缩后只剩那份说明文件可依赖） */
export const RESUME_PROMPT =
  "用户通过页面点击了「恢复执行」，当前计划已恢复。先读 .omo/ulw-execute/ 下最近一份暂停说明和计划文件，核对现场与说明一致，然后从第一个未完成项继续执行。";

/** 暂停时等回合落定的上限：abort 后回合通常 1–2 秒内落定；卡在工具里的回合给 15 秒，
 *  超时仍投递提示词（prompt 的 409 如实进回执与日志，不静默）。 */
const PAUSE_TURN_END_WAIT_MS = 15_000;

/** 控制面提示词投递结果（不抛：落盘已成功，唤醒/收尾是尽力而为，成败进回执与日志） */
export type PlanPromptReceipt =
  | { delivered: true; disposition: string }
  | { delivered: false; code: string; error?: string };

function errText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}

async function deliverPlanPrompt(
  engines: PlansRouteDeps["engines"],
  sessionId: string,
  text: string,
): Promise<PlanPromptReceipt> {
  try {
    const r = await engines.prompt(sessionId, { text });
    return { delivered: true, disposition: r.disposition };
  } catch (err) {
    if (err instanceof ApiError) return { delivered: false, code: err.code, error: err.message.slice(0, 200) };
    return { delivered: false, code: "unknown", error: errText(err) };
  }
}

/** 控制面留痕（每次暂停/恢复一行；此前零痕迹，12 月上半月日志里一条都查不到）：
 *  全部成功 info，abort 失败或提示词未送达 warn。 */
function logPlanControl(
  action: "pause" | "resume",
  fields: Record<string, LogVal>,
  prompt: PlanPromptReceipt,
): void {
  const promptFields: Record<string, LogVal> = prompt.delivered
    ? { promptDisposition: prompt.disposition }
    : { promptError: prompt.code, promptErrorDetail: prompt.error };
  const degraded = "abortError" in fields || !prompt.delivered;
  const line = { ...fields, promptDelivered: prompt.delivered, ...promptFields };
  if (degraded) log.warn("plan", action, line);
  else log.info("plan", action, line);
}

export function createPlansRoutes(deps: PlansRouteDeps): Hono {
  const app = new Hono();

  /** 解析会话行 + 定位绑定 work；未注册会话 404 / 未绑定 409 / 已完成 409（控制面共用前置）。
   *  status 为写盘前的状态（留痕用）。已完成的工作拒绝暂停/恢复：旧页面点一下会把
   *  completed 标记盖成 user_paused/active，而计划已无物可控。 */
  const requireBoundWork = async (
    sessionId: string,
  ): Promise<{ cwd: string; workId: string; status: string | null }> => {
    const row = await deps.engines.resolveSessionRow?.(sessionId);
    if (!row) throw new ApiError(404, "session_not_found", `会话不存在：${sessionId}`);
    const bound = await getBoundWork(row.cwd, sessionId);
    if (!bound) throw new ApiError(409, "plan_not_bound", `会话未绑定任何执行中计划：${sessionId}`);
    if (bound.status === COMPLETED_STATUS) {
      throw new ApiError(409, "plan_completed", `计划已完成，不再接受暂停或恢复：${sessionId}`);
    }
    return { cwd: row.cwd, workId: bound.workId, status: bound.status };
  };

  // 暂停（2026-12-15 改版）：写盘 status=user_paused → abort 当回合 → 等回合落定 →
  // 发收尾提示词让主代理自己停子代理、核对勾选、留暂停说明。写盘先于 abort：abort 引发
  // 的 settle 立刻走续跑钩子，此时状态已是 user_paused，钩子判 not-continuable，双保险。
  // abort 失败不回滚：盘上状态已保证持久暂停。回合未在期限内结束仍投递提示词，409
  // 如实进回执（prompt.delivered=false）与日志，前端据此提示用户。
  app.post(
    "/api/sessions/:id/plan-pause",
    route(async (c) => {
      const sessionId = requireParam(c, "id");
      const startedAt = Date.now();
      const { cwd, workId, status: before } = await requireBoundWork(sessionId);
      await setBoundWorkStatus(cwd, sessionId, USER_PAUSED_STATUS);
      let abortError: string | undefined;
      try {
        await deps.engines.abort(sessionId);
      } catch (err) {
        abortError = errText(err);
      }
      const turnEnded =
        abortError === undefined &&
        (deps.engines.waitTurnEnd
          ? await deps.engines.waitTurnEnd(sessionId, PAUSE_TURN_END_WAIT_MS)
          : true);
      const prompt = await deliverPlanPrompt(deps.engines, sessionId, PAUSE_PROMPT);
      logPlanControl(
        "pause",
        {
          session: sessionId,
          work: workId,
          before,
          turnEnded,
          ms: Date.now() - startedAt,
          ...(abortError ? { abortError } : {}),
        },
        prompt,
      );
      return c.json({ ok: true, workId, status: USER_PAUSED_STATUS, turnEnded, prompt });
    }),
  );

  // 恢复：改回 active + 发恢复提示词。回合进行中 prompt 的 409 不再上抛：status 已落盘，
  // 续跑钩子会在本回合结束后接上；回执 prompt.delivered=false 如实体现，前端据此提示。
  app.post(
    "/api/sessions/:id/plan-resume",
    route(async (c) => {
      const sessionId = requireParam(c, "id");
      const startedAt = Date.now();
      const { cwd, workId, status: before } = await requireBoundWork(sessionId);
      await setBoundWorkStatus(cwd, sessionId, ACTIVE_STATUS);
      const prompt = await deliverPlanPrompt(deps.engines, sessionId, RESUME_PROMPT);
      logPlanControl(
        "resume",
        { session: sessionId, work: workId, before, ms: Date.now() - startedAt },
        prompt,
      );
      return c.json({ ok: true, workId, status: ACTIVE_STATUS, prompt });
    }),
  );
  app.get(
    "/api/sessions/:id/plan-progress",
    route(async (c) => {
      const sessionId = requireParam(c, "id");
      const row = await deps.engines.resolveSessionRow?.(sessionId);
      if (!row) throw new ApiError(404, "session_not_found", `会话不存在：${sessionId}`);
      return c.json(await loadPlanProgress(row.cwd, sessionId));
    }),
  );
  return app;
}
