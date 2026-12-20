// 会话 REST 路由（todo 9）：建/列表/消息/prompt/abort/权限/草稿/已读/元数据/删除/usage/附件。
// 错误统一 {error:{code,message}}（http.ts route 包装）；鉴权由入口 /api/* 中间件覆盖。
import { Hono, type Context } from "hono";
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  EngineEntry,
  EngineNavigateTreeInput,
  EngineAssistantEditInput,
  EnginePromptInput,
  EngineSessionSummary,
  EngineThinkingLevel,
  EngineTreeNode,
} from "../adapter/engine-adapter";
import { EngineAdapterError } from "../adapter/engine-adapter";
import {
  attachmentsRoot,
  fileAttachmentMaxBytes,
  generatedAttachmentName,
  generatedBinaryAttachmentName,
  projectAttachmentsDir,
  readAttachmentBinaryBody,
  textPasteMaxBytes,
  validateAttachmentName,
} from "./attachments";
import type { SessionMeta, SessionTagRef } from "../db/meta";
import { resolveTitleLanguage, type TitleGenService } from "../title-gen";
import { readProjectPreferences } from "./config-migration";
import type { ApiDeps } from "./deps";
import { agentDir } from "../config";
import { convertImagesToAttachments, modelSupportsImages, referenceizeEntries } from "./image-routing";
import type { EngineGateway, ServerSessionRunState } from "./engine-runtime";
import { TREE_WHILE_RUNNING_MAX_BYTES } from "./engine-runtime";
import { sessionBackgroundRunning } from "./background-tasks";
import { ledgerHasRunning as backgroundTaskLedgerHasRunning } from "./background-task-ledger";
import { readSessionPreview, readSessionLastActive } from "./session-preview";
import { ApiError, parseJsonBody, requireParam, route, toErrorResponse } from "./http";
import { filterAliveChips, parseComposerChips, parseStoredComposerChips } from "./composer-chips";
import { validateProjectInput } from "./paths";
import { sessionTagsRevision } from "./routes-tags";
import {
  CursorInvalidError,
  readAllEntries,
  readCompactionSummaries,
  readEntriesAfter,
  readEntriesBefore,
  readPathEntries,
  readModelChangeEntries,
  readTailEntries,
  type CompactionSummaryRow,
} from "../adapter/session-file";
import { entryPreviewOf, entryRoleOf, TREE_PREVIEW_CHARS } from "../adapter/session-line";
import { getIndexedSession, readTreeEntries } from "../adapter/session-index";
import type { PathWindow, SiblingGroup } from "../adapter/session-index";
import { debugPerfOn } from "../conf/diagnostics-flags";
import { log } from "../obs/logger";
import { logPerfHttp } from "./perf";

const THINKING_LEVELS: ReadonlySet<string> = new Set(["low", "high", "max"]);

/** "provider/model" → [provider, model]（首个 "/" 切分；模型 id 可含多段） */
export function splitModelId(model: string): [string, string] {
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) {
    throw new ApiError(400, "invalid_model", `model 需为 "provider/model" 形态：${model}`);
  }
  return [model.slice(0, slash), model.slice(slash + 1)];
}

function parseThinkingLevel(raw: unknown): EngineThinkingLevel | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "string" && THINKING_LEVELS.has(raw)) return raw as EngineThinkingLevel;
  // 引擎实测 glm 系档位为 low/high/max，无 off（docs/verification/01）
  throw new ApiError(400, "invalid_thinking_level", "thinkingLevel 仅支持 low/high/max");
}

const STREAMING_BEHAVIORS: ReadonlySet<string> = new Set(["steer", "followUp"]);

/** 压缩 HTTP 同步等待期限（docs08-r6 任务 18 ④）：Bun.serve 空闲 ~12s 掐断连接
 *  （title-gen 手动路径同例），期限内未完成即 504 compact_timeout 明示「仍在后台
 *  进行」——引擎侧压缩不随 HTTP 放弃等待而取消（RPC 连接独立于 HTTP 连接），
 *  compaction_end SSE 事件驱动前端重拉 usage 补偿（事件链见 web compact-run/event-dispatch）。 */
export const COMPACT_HTTP_TIMEOUT_MS = 10_000;

/** 排队语义枚举校验（docs08-r4 任务 11，与 parseThinkingLevel 同一解析惯例） */
function parseStreamingBehavior(raw: unknown): EnginePromptInput["streamingBehavior"] {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "string" && STREAMING_BEHAVIORS.has(raw)) return raw as EnginePromptInput["streamingBehavior"];
  // 引擎回合中入队仅认 steer/followUp 两档（spike 实测，其余值报 already processing）
  throw new ApiError(400, "invalid_streaming_behavior", "streamingBehavior 仅支持 steer/followUp");
}

function parseImages(raw: unknown): Array<{ type: "image"; data: string; mimeType: string }> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ApiError(400, "invalid_images", "images 必须是数组");
  if (raw.length > 8) throw new ApiError(400, "invalid_images", "images 最多 8 张");
  return raw.map((item) => {
    const img = item as { data?: unknown; mimeType?: unknown };
    if (typeof img.data !== "string" || img.data.length === 0 || typeof img.mimeType !== "string" || !img.mimeType) {
      throw new ApiError(400, "invalid_images", "每张图片需含 data（base64）与 mimeType");
    }
    return { type: "image" as const, data: img.data, mimeType: img.mimeType };
  });
}

/** question 型应答甄别（q1 提问卡片）：Record<questionId, {selected: label[]; text?}>。
 *  空对象 {} 合法：引擎 ConnectionQuestionBridge.respond 要求载荷含 answers 键才进入
 *  settledQuestionStatus 甄别（comment-only 落定 comment-submitted 必须带 answers:{}），
 *  剥掉空 answers 会让引擎拒收 question_incomplete 且静默（r6 实录卡死根因）。
 *  空对象仅在同时有非空 comment 时放行（路由内守卫），纯空对象仍由总校验报 400。 */
function isQuestionAnswers(raw: unknown): raw is Record<string, { selected: string[]; text?: string }> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const entries = Object.values(raw as Record<string, unknown>);
  if (entries.length === 0) return true;
  return entries.every(
    (v) =>
      typeof v === "object" &&
      v !== null &&
      Array.isArray((v as { selected?: unknown }).selected) &&
      (v as { selected: unknown[] }).selected.every((s) => typeof s === "string"),
  );
}

/** 标题回退链（决策 9f，列表与 export 文件名两处共用）：
 * `renamedTitle > name > generatedTitle > firstMessage 截断 80 字 > emptyFallback`。
 * name 非恒空（终端 `omo -p --name` 建的会话带 name）；emptyFallback 列表用
 * "(空会话)"、export 用 ""（后续 `title || id` 回退会话 id）。 */
export function resolveSessionTitle(
  parts: {
    renamedTitle: string | null;
    name: string | null;
    generatedTitle: string | null;
    firstMessage: string;
  },
  emptyFallback = "(空会话)",
): string {
  return (
    parts.renamedTitle ??
    parts.name ??
    parts.generatedTitle ??
    (parts.firstMessage ? parts.firstMessage.slice(0, 80) : emptyFallback)
  );
}

/** 引擎行 + 元数据行合并为 API 会话对象（title 走 resolveSessionTitle 链）。
 * tags 为该会话的挂载关系 [{scope,name}]（createdAt 出参裁掉；孤儿挂载如实透传）。
 * generatedTitle 为 meta_session.generated_title（标题生成写入，与 renamed_title 独立）。 */
export function mergeSessionRow(
  row: EngineSessionSummary,
  meta: SessionMeta | null,
  tags: SessionTagRef[] = [],
  generatedTitle: string | null = null,
) {
  const firstMessage = row.firstMessage ?? "";
  const title = resolveSessionTitle({
    renamedTitle: meta?.renamedTitle ?? null,
    name: row.name ?? null,
    generatedTitle,
    firstMessage,
  });
  return {
    id: row.id,
    path: row.path,
    project: row.cwd,
    title,
    name: row.name ?? null,
    renamedTitle: meta?.renamedTitle ?? null,
    // 仅 fork 场景写入（docs/verification/05 P1-1）；人工会话 = 无此字段
    parentSessionPath: row.parentSessionPath ?? null,
    created: row.created,
    modified: row.modified,
    messageCount: row.messageCount,
    firstMessage,
    pinned: meta?.pinned ?? false,
    archivedAt: meta?.archivedAt ?? null,
    unreadCount: meta?.unreadCount ?? 0,
    lastRead: meta?.lastRead ?? null,
    tags,
    // 挂载整替乐观锁（r9 F1-B1）：行级 revision，与 GET /api/sessions/:id/tags 同口径
    tagsRevision: sessionTagsRevision(tags),
  };
}

/**
 * 导出文件名清洗（会话名可能含路径非法字符/控制字符/首尾点空格）。
 * 返回 {ascii, utf8}：ascii 作 filename 兜底（非 ASCII 会话名退化为 id 前缀），
 * utf8 作 filename*（RFC 5987，中文会话名的权威来源）。
 */
export function exportFilename(title: string, sessionId: string): { ascii: string; utf8: string } {
  const cleaned = title
    // oxlint-disable-next-line no-control-regex -- 有意匹配控制字符：清洗文件名非法字符
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+|[. ]+$/g, "")
    .slice(0, 60)
    .trim();
  const utf8 = `${cleaned || sessionId || "session"}.html`;
  const asciiSafe = cleaned.replace(/[^\x20-\x7e]/g, "").trim() || sessionId.slice(0, 8) || "session";
  return { ascii: `${asciiSafe}.html`, utf8 };
}

/** 聚合模式（project 缺省）需要网关的项目清单能力。EngineGateway 接口未含
 * listProjectPaths（engine-runtime.ts 属并行任务领地禁改），按结构能力探测：
 * 真实 EngineRuntimeRegistry 具备该方法；缺失时聚合退化为空列表。 */
type ProjectListerGateway = EngineGateway & { listProjectPaths?: () => string[] };

/** 附件端点需要"会话 → 所属项目路径"反查。EngineGateway 接口未含 resolveSessionRow，
 * 同 ProjectListerGateway 结构能力探测先例：真实 EngineRuntimeRegistry 具备该方法
 * （纯读不触发 spawn），fake 测试按需提供。 */
type SessionRowGateway = EngineGateway & {
  resolveSessionRow?: (sessionId: string) => Promise<EngineSessionSummary | null>;
};

/** 附件端点共用：会话 id 反查所属项目路径（附件临时区按项目隔离的键） */
async function requireSessionProject(deps: ApiDeps, sessionId: string): Promise<string> {
  const row = await (deps.engines as SessionRowGateway).resolveSessionRow?.(sessionId);
  if (!row) throw new ApiError(404, "session_not_found", `会话不存在：${sessionId}`);
  return row.cwd;
}

/** 会话列表行（合并元数据 + active/runState 探询后的形态） */
type SessionListRow = ReturnType<typeof mergeSessionRow> & {
  active: boolean | null;
  /** 服务端三态真相源（docs08-r6 任务 11）：running|waiting|idle；引擎未就绪为 null */
  runState: ServerSessionRunState | null;
  /** 切换 sheet 最后消息预览（r10 todo 8）：尾读 jsonl 最后一条 user/assistant 文本
   *  截 60 字；无消息/文件缺失为空串（预览只在 sheet 行消费，桌面列表不渲染） */
  preview: string;
  /** 真实活跃时刻（排序三模式 2026-11-09）：最后一条 user/assistant 消息 timestamp；
   *  无消息/文件缺失为 null（消费方回退 modified） */
  lastActiveAt: string | null;
};

/** 真实活跃键（排序三模式 2026-11-09）：优先 lastActiveAt（最后一条 user/assistant 消息
 * 时刻），无消息行回退 modified。排序不再用文件 mtime——纯查看会话（引擎写 jsonl 非
 * 消息条目）不再置顶，「有消息来往才提前」。 */
export function activityKey(a: { lastActiveAt?: string | null; modified: string }): string {
  return a.lastActiveAt && a.lastActiveAt !== "" ? a.lastActiveAt : a.modified;
}

/** 置顶优先，其余按真实活跃时间倒序（todo 15 排序语义；聚合模式跨项目全局比较）。
 * 2026-11-09 排序键由 modified（文件 mtime）改换 activityKey。 */
export function byPinnedThenModified(
  a: { pinned: boolean; modified: string; lastActiveAt?: string | null },
  b: { pinned: boolean; modified: string; lastActiveAt?: string | null },
): number {
  return Number(b.pinned) - Number(a.pinned) || activityKey(b).localeCompare(activityKey(a));
}

/** 单项目会话列表：store 直查 + 元数据合并 + 归档/搜索/标签过滤 + active 探询。
 * 不定序（单项目与聚合两种调用方各自定序）。tagNames 为 OR 语义的标签名集合
 *（空数组 = 不过滤）；命中判定按 name 无关 scope（挂载与定义解耦，跨 scope
 * 同名命中属合理语义，routes-tags.test.ts 锁定该决策）。
 * 旧 view 参数已移除（W3 todo 9）：列表固定含 fork 会话（原 view=all 口径）；
 * 存量客户端携带 view=human/all 时被忽略（accept-and-ignore，不做 400 拒绝）。 */
async function listProjectSessions(
  deps: ApiDeps,
  project: string,
  archived: "true" | "false" | "all",
  q: string,
  tagNames: string[],
): Promise<SessionListRow[]> {
  let sessions = (await deps.engines.sessionsList(project)).map((row) => {
    const tags = deps.meta.listSessionTags(row.id).map(({ scope, name }) => ({ scope, name }));
    return mergeSessionRow(
      row,
      deps.meta.getSessionMeta(row.id),
      tags,
      deps.meta.getSessionGeneratedTitle(row.id),
    );
  });
  if (tagNames.length > 0) {
    const wanted = new Set(tagNames);
    sessions = sessions.filter((s) => s.tags.some((t) => wanted.has(t.name)));
  }
  if (archived !== "all") {
    const wantArchived = archived === "true";
    sessions = sessions.filter((s) => (s.archivedAt !== null) === wantArchived);
  }
  if (q) {
    sessions = sessions.filter(
      (s) => s.title.toLowerCase().includes(q) || (s.name ?? "").toLowerCase().includes(q),
    );
  }
  // active 语义 = 回合进行中（webui 驱动的流式回合）：true/false，引擎未就绪为
  // null（不触发 spawn）。注意不是引擎 open 态——open 在回合结束后仍保留，
  // 按 open 判定会导致 active 永远 true（todo 15 实证，已修复）。
  // 状态点（运行中/等待权限/空闲/出错）仍以 SSE 状态事件为准（todo 15）。
  // runState（docs08-r6 任务 11）= 服务端三态真相源（waiting 压制 running 的映射
  // 见 deriveSessionRunState）：水合探询与前端 resync 据此对账。可选面缺席
  // （旧 fake）退回 peekActiveSessionPaths——active 照发，runState 恒 null。
  const runStates = await deps.engines.peekRunStates?.(project);
  const activePaths = runStates ? [...runStates.keys()] : await deps.engines.peekActiveSessionPaths(project);
  const rows: SessionListRow[] = [];
  for (const s of sessions) {
    const probed = runStates ? (runStates.get(s.path) ?? "idle") : null;
    // 第四态叠加（任务 12）：三源探询不在 running/waiting（回合级真相源优先）时读会话
    // jsonl 判后台任务；纯磁盘派生（mtime+size 缓存摊销，服务重启重读即恢复）。
    const runState: ServerSessionRunState | null =
      probed === "running" || probed === "waiting"
        ? probed
        : sessionBackgroundRunning(s.path) || backgroundTaskLedgerHasRunning(project, s.id)
          ? "background_running"
          : probed;
    // 最后消息预览（r10 todo 8）：尾读 + LRU 缓存；文件缺失/损坏 → 空串不炸列表
    const preview = await readSessionPreview(s.path, s.id);
    // 真实活跃时刻（排序三模式）：同款尾读独立缓存；无消息行 null（排序回退 modified）
    const lastActiveAt = await readSessionLastActive(s.path, s.id);
    rows.push({ ...s, preview, lastActiveAt: lastActiveAt === "" ? null : lastActiveAt, active: activePaths ? activePaths.includes(s.path) : null, runState });
  }
  return rows;
}

// ── 会话树轻量节点（session-branching todo 3）──────────────────────────────
// GET /api/sessions/:id/tree 的节点载荷：全文绝不下发，preview 160 字定死。

/** 树节点预览上限（字符）：下发轻量树的硬边界（计划拍死，不下发全文） */
export { TREE_PREVIEW_CHARS };

/** 轻量树节点（磁盘/引擎两源归一形态） */
interface SessionTreeNode {
  id: string;
  parentId: string | null;
  role: string;
  preview: string;
  timestamp: string;
  childCount: number;
}

/** 条目角色口径：message 型取 message.role（user/assistant），其余型回退 entry.type */
function entryRole(entry: EngineEntry): string {
  return entryRoleOf(entry);
}

/** 条目文本预览：message 型拼接 content 文本 part 后按上限截断；其余型空串（口径与索引
 *  建表共用于 session-line.ts entryPreviewOf） */
function entryPreview(entry: EngineEntry): string {
  if (entry.type !== "message") return "";
  return entryPreviewOf(entry);
}

/** EngineEntry → 轻量节点（childCount 由调用方供：projectMessageTree
 *  重链后的可见子计数） */
function toTreeNode(entry: EngineEntry, childCount: number): SessionTreeNode {
  return {
    id: entry.id,
    parentId: typeof entry.parentId === "string" && entry.parentId ? entry.parentId : null,
    role: entryRole(entry),
    preview: entryPreview(entry),
    timestamp: typeof entry.timestamp === "string" ? entry.timestamp : "",
    childCount,
  };
}

/** 树口径投影（2026-11-18 手机端截图实证收口）：轻量树仅保留 message 条目——
 *  引擎内部/配置条目（model_change/thinking_level_change/custom 等）既无文本
 *  预览也非用户分支点，全量下发只会把对话主干挤出首屏（启动前导链 10 张空卡片）。
 *  过滤后三件事跟着收口：
 *  ① parentId 重链——滤掉节点的父子边压缩重接（子挂到最近可见祖先），否则
 *    前端 pathIdsOf 沿 parentId 回溯断在不可见节点上、当前路径高亮丢失；
 *  ② childCount 按重链后的可见子数重计（分支点徽标口径同步迁移）；
 *  ③ activeLeafId 回溯——引擎/文件叶常是被滤掉的非 message 条目（链尾 custom），
 *    原样下发则前端高亮整条消失，回溯到最近可见条目。
 *  climb 沿原始 parentId 链上溯（visited 防环：malformed 文件环不死循环，回退 null；
 *  悬空 parentId 容忍挂根，与前端 groupByParent 同口径） */
function projectMessageTree(
  entries: EngineEntry[],
  rawActiveLeafId: string | null,
): { nodes: SessionTreeNode[]; activeLeafId: string | null } {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const visibleIds = new Set(entries.filter((e) => e.type === "message").map((e) => e.id));
  const climbToVisible = (start: string | null): string | null => {
    const seen = new Set<string>();
    let cur = start;
    while (typeof cur === "string" && cur && !seen.has(cur)) {
      seen.add(cur);
      if (visibleIds.has(cur)) return cur;
      const e = byId.get(cur);
      cur = e && typeof e.parentId === "string" && e.parentId ? e.parentId : null;
    }
    return null;
  };
  const projected: EngineEntry[] = [];
  const childCounts = new Map<string, number>();
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const parentId = climbToVisible(
      typeof entry.parentId === "string" && entry.parentId ? entry.parentId : null,
    );
    projected.push({ ...entry, parentId });
    if (parentId) childCounts.set(parentId, (childCounts.get(parentId) ?? 0) + 1);
  }
  return {
    nodes: projected.map((e) => toTreeNode(e, childCounts.get(e.id) ?? 0)),
    activeLeafId: climbToVisible(rawActiveLeafId),
  };
}

/** 引擎嵌套树 → 条目平铺（DFS，文件序同构旧→新）；嵌套 children 仅供遍历序，
 *  父子关系与 childCount 随后统一由 projectMessageTree 按 entry.parentId 重链重计 */
function flattenEngineEntries(tree: EngineTreeNode[]): EngineEntry[] {
  const out: EngineEntry[] = [];
  const walk = (nodes: EngineTreeNode[]): void => {
    for (const node of nodes) {
      out.push(node.entry);
      walk(Array.isArray(node.children) ? node.children : []);
    }
  };
  walk(tree);
  return out;
}

/** 引擎树 id 集（unreachableIds 比对用） */
function collectTreeNodeIds(tree: EngineTreeNode[]): Set<string> {
  const ids = new Set<string>();
  const walk = (nodes: EngineTreeNode[]): void => {
    for (const node of nodes) {
      if (typeof node.entry?.id === "string") ids.add(node.entry.id);
      if (Array.isArray(node.children)) walk(node.children);
    }
  };
  walk(tree);
  return ids;
}

/** 树变更类引擎业务拒绝映射（session-branching task-10 缺陷 C）：引擎 CAS 拒绝
 *  （RpcCommandError errorCode="stale_leaf"，todo-1 实调 §3.6 原文帧）从适配层/
 *  网关原样上抛到此，旧状无映射落 500 internal。按 todo-1 §4 映射表归一为
 *  409 stale_leaf + error.data.leafId（引擎当前真叶，todo-1 §3.6/§3.7 errorData 实证；
 *  edit 变体帧可能不携带 errorData，回退从引擎原文消息 "Session leaf moved
 *  (expected X, now Y)" 解析 now 位），供客户端全量整替校准后带新叶重试（F19）。
 *  码锚定精确全等（isSessionReopenableError 同款纪律，禁子串宽匹配）；非 stale
 *  原样返回 err 由既有 route 包装序列化。 */
function mapTreeStaleLeafError(err: unknown): unknown {
  const e = err as { errorCode?: unknown; code?: unknown; message?: unknown; errorData?: unknown } | null | undefined;
  if (e && typeof e === "object" && [e.errorCode, e.code].some((v) => typeof v === "string" && v === "stale_leaf")) {
    const message = typeof e.message === "string" ? e.message : "Session leaf moved";
    const data =
      e.errorData && typeof e.errorData === "object" && !Array.isArray(e.errorData)
        ? (e.errorData as Record<string, unknown>)
        : undefined;
    let leafId = data?.leafId;
    if (typeof leafId !== "string" || !leafId) {
      // edit 变体帧无 errorData：回退解析引擎原文消息的 now 位
      const m = /now ([^\s)]+)/.exec(message);
      leafId = m?.[1];
    }
    if (typeof leafId === "string" && leafId) {
      return new ApiError(409, "stale_leaf", message, { leafId });
    }
    return new ApiError(409, "stale_leaf", message);
  }
  return err;
}

export function createSessionRoutes(deps: ApiDeps & { titleGen?: TitleGenService }): Hono {
  const app = new Hono();
  // 新建会话：模型优先级 body.model > 项目偏好（todo 6：项目文件合并读取，过渡态
  // 库值回退 + 损坏降级 null = 引擎默认）> 引擎默认
  app.post("/api/sessions", route(async (c: Context) => {
    const body = await parseJsonBody(c);
    const project = validateProjectInput(body.project);
    const preferred =
      readProjectPreferences(deps.projectConfigs ?? null, deps.meta, project).preferredModel ?? undefined;
    const modelStr = typeof body.model === "string" && body.model ? body.model : preferred;
    let provider: string | undefined;
    let modelId: string | undefined;
    if (modelStr) [provider, modelId] = splitModelId(modelStr);
    const created = await deps.engines.createSession(project, {
      provider,
      modelId,
      thinkingLevel: parseThinkingLevel(body.thinkingLevel),
    });
    return c.json({ session: { ...created, project, provider: provider ?? null, modelId: modelId ?? null } }, 201);
  }));

  // 会话列表：project 必填时单项目（现状行为）；缺省时聚合全部注册项目——
  // 逐项目 catch（allSettled 语义）失败跳过不炸整体（注册项目目录已删/库损坏时
  // 侧栏仍可用），合并后全局排序（置顶优先 + modified 降序，跨项目比较）。
  // q/archived/tag 语义不变、跨项目生效；tag 可多个（OR：任一命中，
  // 服务端按 meta_session_tag 过滤，listProjectSessions 内实现故两模式一致）。
  // q = 标题/会话名子串匹配（消息内容搜索明确出范围，docs/02 只承诺标题级搜索）。
  // 旧 view 参数不再解析（W3 todo 9）：固定返回含 fork 的全量列表，存量客户端
  // 带 view=human/all 时不报错（accept-and-ignore），响应也不再回显 view 字段。
  app.get("/api/sessions", route(async (c: Context) => {
    const archived = c.req.query("archived") ?? "false";
    if (archived !== "true" && archived !== "false" && archived !== "all") {
      throw new ApiError(400, "invalid_archived", "archived 仅支持 true|false|all");
    }
    const q = (c.req.query("q") ?? "").trim().toLowerCase();
    // Hono queries() 在 key 缺席时返回 undefined（类型标注不符），兜底空数组
    const tagNames = c.req.queries("tag") ?? [];
    const rawProject = c.req.query("project");

    if (rawProject === undefined || rawProject === "") {
      const lister = deps.engines as ProjectListerGateway;
      // A2（docs08-r3 todo 10）：聚合模式过滤 hidden 项目的分组（软标记在 meta_project，
      // 无 meta 行的项目视为未隐藏——与侧栏可见性口径一致）；单项目显式访问不过滤。
      const projects = (lister.listProjectPaths?.() ?? []).filter(
        (project) => deps.meta.getProjectMeta(project)?.hidden !== true,
      );
      const settled = await Promise.allSettled(
        projects.map((project) => listProjectSessions(deps, project, archived, q, tagNames)),
      );
      const sessions: SessionListRow[] = [];
      settled.forEach((result, i) => {
        if (result.status === "fulfilled") {
          sessions.push(...result.value);
        } else {
          console.error(`[sessions] 聚合跳过失败项目 ${projects[i]}:`, result.reason);
        }
      });
      sessions.sort(byPinnedThenModified);
      return c.json({ project: null, archived, sessions });
    }

    const project = validateProjectInput(rawProject);
    const sessions = await listProjectSessions(deps, project, archived, q, tagNames);
    sessions.sort(byPinnedThenModified);
    return c.json({ project, archived, sessions });
  }));

  // 会话消息分页：cursor = 上页 leafId，传回取增量（verification/01 游标语义）。
  // 任务 16（GAP-6 修复）：无 cursor 首载改服务端尾窗直读（resolveSession 取
  // sessionPath，SDK 直读不 spawn 引擎；multi-session-parallel T3 后运行时亦无
  // 互斥链/切换链可占——直读与引擎全量两路径零耦合）；读不到会话
  // 文件的新会话/别名回退引擎全量）；?before= 上一窗（无效 409 cursor_invalid）；
  // 自计划 webui-no-full-fetch 起页面不再调用 full=1，本参数保留仅为兼容旧缓存
  // 页面与现有测试，不得作为新退路使用；`[messages] full` 留痕（约 654-662 行）
  // 是"零整份"的验收依据，不得删除。
  // 任务 5（A-2 磁盘主读）：?full=1 磁盘优先——文件在则磁盘正向流式全量（引擎完全不
  // 参与不拉起），不在（未落盘/别名）回退引擎分页循环；?cursor= 前向增量磁盘优先
  // （任务 13 / F4 IS-2：文件在直读 after-cursor 增量，不在才引擎）；游标失效
  // （引擎 Entry not found / 磁盘锚点未命中）不再服务端静默降级全量，409 cursor_invalid 让
  // 客户端按既有分层升级 full=1（event-dispatch refetchSession）。
  // Fix0 HTTP 计时（docs08 任务 1；UL_OMO_WEBUI_DEBUG_PERF 默认关零输出）。
  app.get("/api/sessions/:id/messages", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const cursor = c.req.query("cursor") || undefined;
    const before = c.req.query("before") || undefined;
    const full = c.req.query("full") === "1";
    // 路径模式（B1，2026-12-17 分支切换第一批）：path=1 时按叶沿父链取段，before 作路径锚；
    // 与 cursor 同带时忽略（增量性文件序，优先级 cursor > path > 尾窗）
    const pathMode = c.req.query("path") === "1" && !cursor && !full;
    const leafParam = c.req.query("leaf") || undefined;
    const startedAt = performance.now();
    const t0 = debugPerfOn() ? performance.now() : 0;
    try {
      let page: Awaited<ReturnType<typeof deps.engines.messages>>;
      let hasMore = false;
      let oldestId: string | null = null;
      let pathTruncated = false;
      let siblings: SiblingGroup[] | undefined;
      // 引擎读取统一包装：adapter 对失效游标上抛 cursor_invalid（任务 5 起不再静默
      // 降级全量），此处映射 409——客户端按既有分层升级 full=1 全量重取
      const enginePage = async (): Promise<Awaited<ReturnType<typeof deps.engines.messages>>> => {
        try {
          return await deps.engines.messages(id, cursor);
        } catch (err) {
          if (err instanceof EngineAdapterError && err.code === "cursor_invalid") {
            throw new ApiError(409, "cursor_invalid", "增量游标已失效，请以 full=1 全量重取");
          }
          throw err;
        }
      };
      if (full) {
        // 自计划 webui-no-full-fetch 起页面不再调用 full=1，此分支保留仅为兼容旧
        // 缓存页面与现有测试；`[messages] full` 留痕（约 654-662 行）是"零整份"
        // 的验收依据，不得删除。
        // full=1（SSE gap 重连对账/游标失效升级的兑底全量）：磁盘优先——引擎完全不
        // 参与（纯看不拉引擎、无 16MB 隔离面）；文件不在（新会话未落盘/别名）回退
        // 引擎分页循环（任务 4 能力）
        const sessionPath = deps.engines.sessionPath ? await deps.engines.sessionPath(id) : null;
        let stat: { size: number } | null = null;
        if (sessionPath) {
          try {
            stat = statSync(sessionPath);
          } catch {
            stat = null;
          }
        }
        if (sessionPath && stat && stat.size > 0) {
          const all = await readAllEntries(sessionPath);
          page = { entries: all.entries, leafId: all.leafId, cursor: all.leafId };
          hasMore = false;
          oldestId = all.entries[0]?.id ?? null;
        } else {
          page = await enginePage();
          oldestId = page.entries[0]?.id ?? null;
        }
      } else if (cursor || !deps.engines.sessionPath) {
        // 任务 13（F4 IS-2 切回校准磁盘优先）：?cursor= 前向增量磁盘优先——会话文件在
        // 则直读 after-cursor 增量（chat-view 切回已加载会话的校准不再经 ensureRunning
        // 冷 spawn）；游标不在文件（compaction 重写/换代）409 cursor_invalid 与引擎
        // Entry not found 同码同层；文件不在（未落盘/别名）或 fake 网关（无直读面）
        // 回退引擎路径原样（+游标失效 409 映射）。
        let servedFromDisk: Awaited<ReturnType<typeof deps.engines.messages>> | null = null;
        if (cursor && deps.engines.sessionPath) {
          const sessionPath = await deps.engines.sessionPath(id);
          let stat: { size: number } | null = null;
          try {
            stat = statSync(sessionPath);
          } catch {
            stat = null;
          }
          if (stat && stat.size > 0) {
            try {
              const after = await readEntriesAfter(sessionPath, cursor);
              servedFromDisk = { entries: after.entries, leafId: after.cursor, cursor: after.cursor };
            } catch (err) {
              if (err instanceof CursorInvalidError) {
                throw new ApiError(409, "cursor_invalid", "增量游标已失效，请以 full=1 全量重取");
              }
              throw err;
            }
          }
        }
        page = servedFromDisk ?? (await enginePage());
        oldestId = page.entries[0]?.id ?? null;
      } else {
        // 尾窗直读：磁盘文件在则直读；不在（新会话未落盘/别名）回退引擎
        const sessionPath = await deps.engines.sessionPath(id);
        let stat: { size: number } | null = null;
        try {
          stat = statSync(sessionPath);
        } catch {
          stat = null;
        }
        if (stat && stat.size > 0) {
          try {
            if (pathMode) {
              // 叶解析链：显式 leaf → 引擎运行中取引擎叶（peekSessionRunning 纯探测不拉起）→
              // 文件叶（索引末条）。引擎叶尚未落盘不在索引时回退文件叶重读一次（不算游标失效）。
              // 引擎叶走轻量分页读（engineLeaf：自磁盘末条读 1 条取 leafId），不再运行中调 get_tree
              //（2026-12-20 大会话事故：整树回包超引擎 worker 单帧 16MB 上限，worker 被隔离、在途回合
              //  被拗断）；适配层无此面或读失败一律退回文件叶
              let resolvedLeaf = leafParam ?? null;
              if (!resolvedLeaf && deps.engines.peekSessionRunning && deps.engines.engineLeaf) {
                try {
                  if (await deps.engines.peekSessionRunning(id).catch(() => false)) {
                    const idx = await getIndexedSession(sessionPath);
                    const diskTailId = idx.entries.at(-1)?.id;
                    const leaf = await deps.engines.engineLeaf(id, diskTailId);
                    if (typeof leaf === "string" && leaf) resolvedLeaf = leaf;
                  }
                } catch (err) {
                  log.warn("messages", "leaf.probe_failed", { session: id.slice(0, 8), reason: String(err).slice(0, 120) });
                  resolvedLeaf = null;
                }
              }
              let win: PathWindow;
              try {
                win = await readPathEntries(sessionPath, { leafId: resolvedLeaf, beforeId: before ?? null });
              } catch (err) {
                const fallbackOk = err instanceof CursorInvalidError && !!resolvedLeaf && resolvedLeaf !== leafParam;
                if (!fallbackOk) throw err;
                win = await readPathEntries(sessionPath, { beforeId: before ?? null });
              }
              page = { entries: win.entries, leafId: win.leafId, cursor: win.fileTailId ?? win.leafId };
              hasMore = win.hasMore;
              oldestId = win.oldestId;
              pathTruncated = win.pathTruncated;
              siblings = win.siblings;
            } else {
              const tail = before
                ? await readEntriesBefore(sessionPath, before)
                : await readTailEntries(sessionPath);
              page = { entries: tail.entries, leafId: tail.leafId, cursor: tail.leafId };
              hasMore = tail.hasMore;
              oldestId = tail.oldestId;
            }
          } catch (err) {
            if (err instanceof CursorInvalidError) {
              throw new ApiError(409, "cursor_invalid", "before 游标在会话文件中不存在");
            }
            throw err;
          }
        } else {
          page = await deps.engines.messages(id);
          oldestId = page.entries[0]?.id ?? null;
        }
      }
      if (debugPerfOn()) logPerfHttp(200, performance.now() - t0, page.entries.length);
      // 历史引用化（任务 19）：条目下发前把 user image part 的 base64 换成附件引用
      // （边车 img-* 内容寻址落盘，客户端按需取）。会话项目解析失败/网关无该面 →
      // 原样下发（legacy base64 兼容，渲染不破）。
      let deliveryEntries = page.entries;
      try {
        const row = await (deps.engines as { resolveSessionRow?: (id: string) => Promise<EngineSessionSummary | null> }).resolveSessionRow?.(id);
        if (row) {
          deliveryEntries = referenceizeEntries(page.entries, deps.attachmentsRoot ?? attachmentsRoot(), row.cwd);
        }
      } catch {
        // 引用化是优化非正确性面：任何失败退回 base64 原样下发
      }
      const body = JSON.stringify({
        sessionId: id,
        entries: deliveryEntries,
        leafId: page.leafId,
        cursor: page.cursor,
        hasMore,
        oldestId,
        // 路径模式回执标记：客户端据此留痕与判断断链（裸尾窗/before 窗不带）；
        // siblings=路径上分叉点的兄弟摘要（B4，切换器在路径窗下仍有数据）
        ...(pathMode ? { path: true, pathTruncated, siblings } : {}),
      });
      // 整份拉取留痕（2026-12-05）：full=1 单次可达数 MB 到数十 MB，此前服务端零痕迹
      // （前端 refetch 路径多数不记日志，页面重载还会丢未上报的前端日志）。条数与字节数
      // 按实际下发体计，ms 为服务端处理耗时；info 级常开，只在 full=1 时记。
      if (full) {
        const bytes = Buffer.byteLength(body);
        log.info("messages", "full", {
          session: id.slice(0, 8),
          entries: deliveryEntries.length,
          bytes,
          ms: Math.round(performance.now() - startedAt),
        });
        deps.traffic?.noteFull(bytes);
      }
      return c.body(body, 200, { "Content-Type": "application/json; charset=UTF-8" });
    } catch (err) {
      if (debugPerfOn()) logPerfHttp(toErrorResponse(c, err).status, performance.now() - t0, undefined);
      throw err;
    }
  }));

  // 模型归因轻量回读（首屏流量直做批）：前端 backfillModelTimeline 原以 full=1
  // 全量拉会话只为提取窗口外 model_change（实测长会话单开 95% 流量来自该回读）；
  // 改本端点磁盘流式精筛只回 model_change 条目（KB 级）。文件不在（未落盘/别名）
  // 或网关无直读面返回空列表——磁盘无条目即无可回读变更点，语义完备，不经引擎
  // 不拉起（与尾窗直读同一路数）。
  app.get("/api/sessions/:id/model-changes", route(async (c: Context) => {
    const id = requireParam(c, "id");
    let entries: EngineEntry[] = [];
    const sessionPath = deps.engines.sessionPath ? await deps.engines.sessionPath(id) : null;
    if (sessionPath) {
      let stat: { size: number } | null = null;
      try {
        stat = statSync(sessionPath);
      } catch {
        stat = null;
      }
      if (stat && stat.size > 0) {
        entries = await readModelChangeEntries(sessionPath);
      }
    }
    return c.json({ sessionId: id, entries });
  }));

  // 压缩记录回读（2026-11-25 统计页签「上下文压缩」分区）：会话统计 RPC 不带压缩
  // 计数也不合计思考，这些事实只落在会话文件 compaction 条目与消息用量上——本端点磁盘
  // 流式精筛回每次压缩的时间、压缩前后水位、轮数，以及会话内思考 token 累计（KB 级）。
  // 文件不在（未落盘/别名）或网关无直读面返回空列表，不经引擎不拉起（与 model-changes
  // 同一路数）。
  app.get("/api/sessions/:id/compactions", route(async (c: Context) => {
    const id = requireParam(c, "id");
    let items: CompactionSummaryRow[] = [];
    let reasoningTokens = 0;
    const sessionPath = deps.engines.sessionPath ? await deps.engines.sessionPath(id) : null;
    if (sessionPath) {
      let stat: { size: number } | null = null;
      try {
        stat = statSync(sessionPath);
      } catch {
        stat = null;
      }
      if (stat && stat.size > 0) {
        const scan = await readCompactionSummaries(sessionPath);
        items = scan.items;
        reasoningTokens = scan.reasoningTokens;
      }
    }
    return c.json({ sessionId: id, items, reasoningTokens });
  }));

  // 发送 prompt（body: text 必填、images 可选、model 可选 "provider/model"、
  // thinkingLevel 可选 low/high/max（W2 todo 7，与 POST /api/sessions 同一解析惯例）、
  // streamingBehavior 可选 steer/followUp（docs08-r4 任务 11：回合中入队而非 409）、agent 接受但降级）
  app.post("/api/sessions/:id/prompt", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const body = await parseJsonBody(c);
    if (typeof body.text !== "string" || body.text.trim() === "") {
      throw new ApiError(400, "invalid_text", "text 必填且不能为空");
    }
    const images = parseImages(body.images);
    const thinkingLevel = parseThinkingLevel(body.thinkingLevel);
    const streamingBehavior = parseStreamingBehavior(body.streamingBehavior);
    let model: string | undefined;
    if (typeof body.model === "string" && body.model) {
      splitModelId(body.model);
      model = body.model;
    }
    // 图片按模型能力分流（docs08 2026-10-23/24 批次任务 19）：携带图片且当前模型
    // 不支持读图（能力源不可读/条目缺失/非显式 true 一律保守视为不支持）→ base64
    // 落附件临时区 + prompt 拼路径行（B10 铁律），images 置空不再内联。逐次发送重新
    // 判定（能力变更不回改已发条目）；写盘失败 500 image_attachment_failed 绝不静默内联。
    let text = body.text;
    let routedImages = images;
    if (images.length > 0 && !modelSupportsImages(deps.modelsPath ?? join(agentDir(), "models.json"), model)) {
      const project = await requireSessionProject(deps, id);
      const lines = convertImagesToAttachments(deps.attachmentsRoot ?? attachmentsRoot(), project, images);
      text = `${body.text}\n${lines.join("\n")}`;
      routedImages = [];
    }
    const degradations: string[] = [];
    if (typeof body.agent === "string" && body.agent) {
      // 引擎无 agent 选择协议面（docs/verification/05 P1-5）；显式降级不静默丢弃
      degradations.push("agent: 引擎无 agent 选择协议面，参数未生效（capabilities.agentsList=false）");
    }
    const receipt = await deps.engines.prompt(id, { text, images: routedImages, model, thinkingLevel, streamingBehavior });
    return c.json({
      sessionId: id,
      disposition: receipt.disposition,
      streaming: receipt.disposition !== "handled",
      // 启动期排队标志（engine-ux-visibility 任务 5）：disposition="queued" +
      // queued=true 表示消息被服务端持有、引擎就绪后自动补投（字节级原样一次）；
      // 前端可据此渲染排队文案与撤回口（任务 4 接线），等待期 abort 即撤回
      ...(receipt.queued === true ? { queued: true } : {}),
      // setModel 成功的模型行归一 "provider/model"（docs08-r6 任务 8 ②：切换结果回执可观测）；
      // 排队/未携带 model 时缺省（排队剥模型铁律——模型不随排队请求生效）
      ...(typeof receipt.appliedModel === "string" && receipt.appliedModel ? { appliedModel: receipt.appliedModel } : {}),
      // 未落盘别名会话首条消息落盘后的真实 id（前端即时换 key；已落盘会话无此字段）
      ...(typeof receipt.durableSessionId === "string" && receipt.durableSessionId !== id
        ? { durableSessionId: receipt.durableSessionId }
        : {}),
      ...(degradations.length > 0 ? { degradations } : {}),
    });
  }));

  app.post("/api/sessions/:id/abort", route(async (c: Context) => {
    const id = requireParam(c, "id");
    await deps.engines.abort(id);
    return c.json({ ok: true, sessionId: id });
  }));

  // 手动压缩上下文（docs08-r5 任务 8）：协议面 compact，端点无参数（webui 只暴露
  // 裸 /compact）；回执带压缩前后水位（tokensBefore/estimatedTokensAfter + 压缩后
  // usage 快照）供前端佐证真实生效。回合中 409 already_processing、无更多可压缩
  // 内容 409 already_compacted/nothing_to_compact（运行时层映射，前端明示不静默）。
  // 超时映射（任务 18 ④，常量说明见模块级 COMPACT_HTTP_TIMEOUT_MS）。
  app.post("/api/sessions/:id/compact", route(async (c: Context) => {
    const id = requireParam(c, "id");
    // 可选面守卫（favoriteModels 同例）：测试装配 fake 可省略 compact
    if (!deps.engines.compact) {
      throw new ApiError(501, "compact_unsupported", "当前网关未实现压缩通道");
    }
    // 同步 RPC 入口保留（fire-and-forget 红线：仍是 await 整链回执）；仅加超时映射——
    // 期限内网关拒绝（409 already_processing 等）原样先到上抛，语义零改动；
    // 超时后放弃等待，迟到成败静默吞掉（防 unhandled rejection，结果由事件流补偿）
    const startedAt = Date.now();
    const compactPromise = deps.engines.compact(id);
    // 压缩链路留痕（2026-11-28）：引擎侧成败记一行 settled——此前仅 5xx 经 route 包装
    // 落日志，成功与 409 拒绝（回合进行中/已压缩过）零痕迹，超时后的迟到成败也被吞掉，
    // 「手动 /compact 界面不进压缩态」无从归因。本行同时承担防 unhandled rejection。
    void compactPromise.then(
      ({ result }) => {
        log.info("compact", "settled", {
          session: id,
          ok: true,
          ms: Date.now() - startedAt,
          before: result.tokensBefore,
          after: result.estimatedTokensAfter,
        });
      },
      (err: unknown) => {
        log.warn("compact", "settled", {
          session: id,
          ok: false,
          ms: Date.now() - startedAt,
          ...(err instanceof ApiError
            ? { status: err.status, code: err.code }
            : { error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200) }),
        });
      },
    );
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { result, usage } = await Promise.race([
        compactPromise,
        new Promise<never>((_, reject) => {
          timeoutTimer = setTimeout(
            () => reject(new ApiError(504, "compact_timeout", "压缩仍在后台进行，完成后水位自动刷新")),
            COMPACT_HTTP_TIMEOUT_MS,
          );
        }),
      ]);
      return c.json({
        sessionId: id,
        summary: result.summary,
        firstKeptEntryId: result.firstKeptEntryId,
        tokensBefore: result.tokensBefore,
        ...(result.estimatedTokensAfter !== undefined ? { tokensAfter: result.estimatedTokensAfter } : {}),
        usage,
      });
    } catch (err) {
      // HTTP 期限先到：与引擎侧 settled（迟到）分行记录，两行时间差即后台压缩剩余时长
      if (err instanceof ApiError && err.code === "compact_timeout") {
        log.warn("compact", "timeout", { session: id, ms: Date.now() - startedAt });
      }
      throw err;
    } finally {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    }
  }));

  // 排队快照对账（docs08-r4 任务 11，spike 指引 2）：断线重连/初次渲染拉一次；
  // 增量走 queue_update wire 事件（SSE 原样透传，前端 store 消化）
  app.get("/api/sessions/:id/queue", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const snapshot = await deps.engines.queueList(id);
    return c.json({ sessionId: id, ...snapshot });
  }));

  // 整队清空（引擎无单条撤单协议面；单条撤销=前端自持列表清空后保留项重排），返回被撤项
  app.delete("/api/sessions/:id/queue", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const snapshot = await deps.engines.queueClear(id);
    return c.json({ sessionId: id, ...snapshot });
  }));

  // 权限/表单/提问应答（verification/02 四型 + q1 question）：value|confirmed|cancelled|answers 至少一项
  app.post("/api/sessions/:id/permission", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const body = await parseJsonBody(c);
    if (typeof body.requestId !== "string" || !body.requestId) {
      throw new ApiError(400, "invalid_request", "requestId 必填");
    }
    const reply: { value?: string; confirmed?: boolean; cancelled?: boolean; answers?: Record<string, { selected: string[]; text?: string }>; comment?: string } = {};
    if (typeof body.value === "string") reply.value = body.value;
    if (typeof body.confirmed === "boolean") reply.confirmed = body.confirmed;
    if (body.cancelled === true) reply.cancelled = true;
    if (isQuestionAnswers(body.answers)) {
      const hasComment = typeof body.comment === "string" && body.comment.length > 0;
      // 空 answers 仅随非空 comment 透传（comment-only 落定路径）；纯空对象不进 reply，
      // 落入下方总校验 400（引擎对空 answers+无 comment 恒拒收 question_incomplete）
      if (Object.keys(body.answers).length > 0 || hasComment) reply.answers = body.answers;
    }
    if (typeof body.comment === "string" && body.comment) reply.comment = body.comment;
    if (Object.keys(reply).length === 0) {
      throw new ApiError(400, "invalid_request", "需要 value/confirmed/cancelled/answers 之一");
    }
    await deps.engines.permissionRespond(id, body.requestId, reply);
    return c.json({ ok: true, sessionId: id, requestId: body.requestId });
  }));

  // 未决提问对账快照（q1 提问卡片；同 queue 口径——前端打开会话时拉一次，增量走 SSE）
  app.get("/api/sessions/:id/questions", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const questions = await deps.engines.questionsList(id);
    return c.json({ sessionId: id, questions });
  }));

  // 服务端草稿（纯元数据，不触引擎）
  app.get("/api/sessions/:id/draft", route(async (c: Context) => {
    const id = requireParam(c, "id");
    return c.json({ sessionId: id, draft: deps.meta.getDraft(id) });
  }));

  app.put("/api/sessions/:id/draft", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const body = await parseJsonBody(c);
    if (typeof body.content !== "string") {
      throw new ApiError(400, "invalid_content", "content 必须是字符串");
    }
    deps.meta.setDraft(id, body.content);
    return c.json({ ok: true, sessionId: id, draft: deps.meta.getDraft(id) });
  }));

  // 输入框 chip 草稿（2026-12-03）：图片（base64）/ 大段文本 chip / 就绪文件 chip 的快照，与文字
  // 草稿分开存（打字只写文字，chip 变化才写这里）。上传中的 chip 不入快照。读写都按本项目
  // 附件区核文件类条目的路径（词法 + realpath 在目录内 + 文件仍在）：48h 清扫后不恢复死链，
  // 越界路径静默丢弃。无快照时 GET 返回 chips=null。
  const composerChipsDir = async (sessionId: string) => {
    const project = await requireSessionProject(deps, sessionId);
    const dir = projectAttachmentsDir(deps.attachmentsRoot ?? attachmentsRoot(), project);
    let dirReal: string | null;
    try {
      dirReal = realpathSync(dir);
    } catch {
      dirReal = null;
    }
    return { dir, dirReal };
  };
  app.get("/api/sessions/:id/composer-chips", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const stored = deps.meta.getComposerChips(id);
    if (!stored) return c.json({ sessionId: id, chips: null });
    const snapshot = parseStoredComposerChips(stored.chips);
    if (!snapshot) return c.json({ sessionId: id, chips: null });
    const { dir, dirReal } = await composerChipsDir(id);
    return c.json({ sessionId: id, chips: { ...filterAliveChips(snapshot, dir, dirReal), updatedAt: stored.updatedAt } });
  }));
  app.put("/api/sessions/:id/composer-chips", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const snapshot = parseComposerChips(await parseJsonBody(c));
    const { dir, dirReal } = await composerChipsDir(id);
    const alive = filterAliveChips(snapshot, dir, dirReal);
    deps.meta.setComposerChips(id, JSON.stringify(alive));
    return c.json({ ok: true, sessionId: id, chips: alive });
  }));

  // 已读上报：last_read 置值 + 未读清零（"任一设备查看即清零"语义）
  app.post("/api/sessions/:id/read", route(async (c: Context) => {
    const id = requireParam(c, "id");
    deps.meta.markSessionRead(id);
    return c.json({ ok: true, sessionId: id, meta: deps.meta.getSessionMeta(id) });
  }));

  // 手动生成标题（W2 todo 8）：同步生成（超时 ≤10s，Bun.serve 空闲 ~12s 掐断内），
  // 成功写 renamedTitle（任何链形态下立即生效，不被引擎 name 压住），失败 502 带原因。
  app.post("/api/sessions/:id/generate-title", route(async (c: Context) => {
    const id = requireParam(c, "id");
    if (!deps.titleGen) throw new ApiError(502, "title_gen_unavailable", "标题生成服务未接线");
    try {
      // 计划任务 9：手动入口读服务端语言设置（env UL_OMO_WEBUI_TITLE_LANG 覆盖 >
      // meta_kv titlegen.language > 缺省 zh），不收客户端语言参数（不随 UI 语言切换）
      const title = await deps.titleGen.generateForSession(id, resolveTitleLanguage(deps.meta));
      return c.json({ title });
    } catch (err) {
      throw new ApiError(502, "title_gen_failed", err instanceof Error ? err.message : String(err));
    }
  }));

  // 会话元数据：置顶/归档/重命名（部分更新；renamedTitle=null 恢复自动名）
  app.patch("/api/sessions/:id/meta", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const body = await parseJsonBody(c);
    const patch: {
      pinned?: boolean;
      archivedAt?: string | null;
      renamedTitle?: string | null;
    } = {};
    if (body.pinned !== undefined) {
      if (typeof body.pinned !== "boolean") throw new ApiError(400, "invalid_pinned", "pinned 必须是布尔值");
      patch.pinned = body.pinned;
    }
    if (body.archived !== undefined) {
      if (typeof body.archived !== "boolean") throw new ApiError(400, "invalid_archived", "archived 必须是布尔值");
      patch.archivedAt = body.archived ? new Date().toISOString() : null;
    }
    if (body.renamedTitle !== undefined) {
      if (body.renamedTitle !== null && typeof body.renamedTitle !== "string") {
        throw new ApiError(400, "invalid_renamed_title", "renamedTitle 必须是字符串或 null");
      }
      patch.renamedTitle = body.renamedTitle === null ? null : body.renamedTitle;
    }
    if (Object.keys(patch).length === 0) {
      throw new ApiError(400, "invalid_request", "需要 pinned/archived/renamedTitle 至少一项");
    }
    const meta = deps.meta.updateSessionMeta(id, patch);
    return c.json({ ok: true, sessionId: id, meta });
  }));

  // 删除会话：引擎侧删会话文件（无删除协议面，见 gateway 注释）+ 元数据行级联清理
  app.delete("/api/sessions/:id", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const removed = await deps.engines.deleteSession(id);
    deps.meta.deleteSessionMeta(id);
    // schedule 钩子（任务 21c）：该会话 pending 定时任务标 invalid（abandoned）。
    // best-effort：标记失败不回滚删除，仅告警（引擎删除已不可逆，阻塞无意义）。
    try {
      await deps.schedule?.onSessionDeleted(id);
    } catch (err) {
      console.warn(`[schedule] 会话删除标记定时任务失败：${err instanceof Error ? err.message : String(err)}`);
    }
    return c.json({ ok: true, deleted: { id, ...removed } });
  }));

  // 单会话导出 HTML（verification/05 P1-7：omo --export 实证可用）。
  // 空会话未落盘 → gateway 409 session_not_persisted，前端无感（按钮点了才报）。
  // 文件名标题链与列表共用 resolveSessionTitle（决策 9f，含 generatedTitle 层）。
  app.get("/api/sessions/:id/export", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const { html, row } = await deps.engines.exportSessionHtml(id);
    const title = resolveSessionTitle(
      {
        renamedTitle: deps.meta.getSessionMeta(id)?.renamedTitle ?? null,
        name: row.name ?? null,
        generatedTitle: deps.meta.getSessionGeneratedTitle(id),
        firstMessage: row.firstMessage ?? "",
      },
      "",
    );
    const name = exportFilename(title || id, id);
    return c.body(html, 200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name.ascii.replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(name.utf8)}`,
    });
  }));

  // 从指定条目 fork 新会话（重试语义）：position 默认 "before"（仅接受 user 消息条目，
  // 新会话 = 该消息之前的上下文，text 返回原消息文本供前端重发）；position="at" 含该条目
  // 本身（todo 9 assistant 编辑降级路径消费：含该回复另起会话续跑）。
  app.post("/api/sessions/:id/fork", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const body = await parseJsonBody(c);
    if (typeof body.entryId !== "string" || !body.entryId) {
      throw new ApiError(400, "invalid_entry", "entryId 必填");
    }
    const position = body.position === undefined ? undefined : body.position;
    if (position !== undefined && position !== "before" && position !== "at") {
      throw new ApiError(400, "invalid_position", "position 仅支持 before|at");
    }
    const forked = await deps.engines.forkSession(id, body.entryId, position);
    return c.json({
      session: { id: forked.id, sessionPath: forked.sessionPath, durable: forked.durable },
      text: forked.text,
    });
  }));

  // 会话树视图（session-branching todo 3）：磁盘优先轻量树（messages 三路径同款范式）。
  // 文件在则 readAllEntries 直读构建节点树（引擎零参与不拉起），不在（未落盘新会话/
  // 别名）回退引擎 getTree RPC。两源统一走 projectMessageTree 口径投影：仅下发
  // message 条目 + parentId 重链 + 叶回溯（2026-11-18 收口，非消息内部条目不再
  // 下发）。节点 {id,parentId,role,preview,timestamp,childCount} 全文绝不下发
  // （preview 160 字定死）。activeLeafId 双口径：回合在途（peekSessionRunning）
  // 取引擎 get_tree 叶（流式中文件尾条滞后，引擎是真相源），否则文件末条 id——
  // 每次请求现读不缓存；unreachableIds 仅拿到引擎树时回填（磁盘有而引擎树无 =
  // 压缩剪除的不可达节点，树视图禁切依据，口径收窄到可见 message 条目）。
  app.get("/api/sessions/:id/tree", route(async (c: Context) => {
    const id = requireParam(c, "id");
    // 磁盘优先（messages 同款）：sessionPath 在则 stat 探文件
    const sessionPath = deps.engines.sessionPath ? await deps.engines.sessionPath(id) : null;
    let stat: { size: number } | null = null;
    if (sessionPath) {
      try {
        stat = statSync(sessionPath);
      } catch {
        stat = null;
      }
    }
    if (sessionPath && stat && stat.size > 0) {
      // 2026-12-06 会话索引：树投影只要 id/parentId/角色/预览/时间戳，全部在索引里，不读文件
      // （此前 readAllEntries 整文件解析，UA7 144MB 会话 9.5s）
      const treeEntries = await readTreeEntries(sessionPath);
      // 现叶口径先定（磁盘末条，在途被引擎叶覆盖），再统一走 message 口径投影
      let rawLeafId = treeEntries.at(-1)?.id ?? null;
      let unreachableIds: string[] | undefined;
      const running = deps.engines.peekSessionRunning
        ? await deps.engines.peekSessionRunning(id).catch(() => false)
        : false;
      let probedLeaf: string | null = null;
      if (running && deps.engines.engineLeaf) {
        // 引擎叶走轻量分页读（engineLeaf：自磁盘末条读 1 条取 leafId），不拉整树（2026-12-20 大会话事故）
        try {
          const leaf = await deps.engines.engineLeaf(id, rawLeafId ?? undefined);
          if (typeof leaf === "string" && leaf) {
            rawLeafId = leaf;
            probedLeaf = leaf;
          }
        } catch (err) {
          log.warn("tree", "leaf.probe_failed", { session: id.slice(0, 8), reason: String(err).slice(0, 120) });
        }
      }
      // 压缩剪除对账（GAP-6）要整棵树：只对文件不超过上限的会话做（运行中大会话的整树回包会撞
      // 引擎 worker 单帧 16MB 上限，2026-12-20 事故）；超限跳过并留痕。引擎叶在上面已由分页读拿到。
      const treeMaxBytes = deps.engines.treeWhileRunningMaxBytes ?? TREE_WHILE_RUNNING_MAX_BYTES;
      if (running && deps.engines.treeGet && stat.size <= treeMaxBytes) {
        try {
          const engineTree = await deps.engines.treeGet(id);
          // 分页读没拿到叶（适配层无此面）时才用整树回包的叶；拿到了以分页读为准
          if (!probedLeaf && typeof engineTree.leafId === "string" && engineTree.leafId) rawLeafId = engineTree.leafId;
          // 磁盘有而引擎树无 = 不可达节点；收窄到可见（message）条目——被滤掉的内部条目本就不渲染，不可达态无从展示
          const engineIds = collectTreeNodeIds(engineTree.tree);
          const unreachable = treeEntries
            .filter((e) => e.type === "message" && !engineIds.has(e.id))
            .map((e) => e.id);
          if (unreachable.length > 0) unreachableIds = unreachable;
        } catch (err) {
          // 引擎叶对账失败不炸树读取：activeLeafId 退回文件末条口径
          console.error(`[tree] 引擎叶对账失败，activeLeafId 退回文件末条：`, err);
        }
      } else if (running && deps.engines.treeGet) {
        log.info("tree", "unreachable_skipped", { session: id.slice(0, 8), size: stat.size, maxBytes: treeMaxBytes });
      }
      const { nodes, activeLeafId } = projectMessageTree(treeEntries, rawLeafId);
      return c.json({
        sessionId: id,
        source: "disk",
        nodes,
        activeLeafId,
        ...(unreachableIds ? { unreachableIds } : {}),
      });
    }
    // 文件不在（未落盘新会话/别名）或网关无直读面：回退引擎 getTree RPC
    if (!deps.engines.treeGet) {
      throw new ApiError(501, "tree_unsupported", "当前网关未实现会话树通道");
    }
    const engineTree = await deps.engines.treeGet(id);
    const { nodes, activeLeafId } = projectMessageTree(
      flattenEngineEntries(engineTree.tree),
      engineTree.leafId ?? null,
    );
    return c.json({
      sessionId: id,
      source: "engine",
      nodes,
      activeLeafId,
    });
  }));

  // 树导航（session-branching todo 3）：navigate_tree RPC（适配层 navigateTree）。
  // 单驱动纪律 409 already_processing（forkSession 先例，运行时层映射）；
  // expectedLeafId 乐观锁原样透传（引擎拒 stale_leaf 防跨端竞态）；
  // select 语义 user 消息时回 editorText（编辑重发回填）。渲染过滤不在本端点做（前端事）。
  app.post("/api/sessions/:id/navigate", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const body = await parseJsonBody(c);
    if (typeof body.entryId !== "string" || !body.entryId) {
      throw new ApiError(400, "invalid_entry", "entryId 必填");
    }
    const intent = body.intent;
    if (intent !== "select" && intent !== "resume") {
      throw new ApiError(400, "invalid_intent", "intent 仅支持 select|resume");
    }
    let expectedLeafId: string | undefined;
    if (body.expectedLeafId !== undefined && body.expectedLeafId !== null) {
      if (typeof body.expectedLeafId !== "string" || !body.expectedLeafId) {
        throw new ApiError(400, "invalid_leaf", "expectedLeafId 需为非空字符串");
      }
      expectedLeafId = body.expectedLeafId;
    }
    if (!deps.engines.treeNavigate) {
      throw new ApiError(501, "tree_unsupported", "当前网关未实现会话树导航通道");
    }
    // A1（2026-12-17 分支切换排查）：前端 stale 重试是独立请求，服务端无从得知，
    // 重发时在请求体带 retriedStale=true 透传留痕；非布尔真值一律 400（不静默忽略）
    if (body.retriedStale !== undefined && typeof body.retriedStale !== "boolean") {
      throw new ApiError(400, "invalid_retried_stale", "retriedStale 需为布尔值");
    }
    const retriedStale = body.retriedStale === true;
    // 成功导航留痕（A1）：此前成功零记录，排查只能靠非 2xx；字段与 messages full 留痕
    // 同形（scope/event/fields），会话 id 取前 8 位
    const startedAt = performance.now();
    const logFields = {
      session: id.slice(0, 8),
      entryId: body.entryId,
      intent,
      expected: expectedLeafId ? "yes" : "no",
      retriedStale,
    };
    let result: Awaited<ReturnType<NonNullable<typeof deps.engines.treeNavigate>>>;
    try {
      result = await deps.engines.treeNavigate(id, {
        entryId: body.entryId,
        intent: intent as EngineNavigateTreeInput["intent"],
        expectedLeafId,
      });
    } catch (err) {
      const mapped = mapTreeStaleLeafError(err);
      if (mapped instanceof ApiError && mapped.code === "stale_leaf") {
        log.warn("navigate", "stale", { ...logFields, ms: Math.round(performance.now() - startedAt) });
      }
      // 冷引擎首次切叶：挂接簿记漂移叶 → 引擎拒 stale_leaf（task-10 缺陷 C）
      throw mapped;
    }
    log.info("navigate", "ok", {
      ...logFields,
      ms: Math.round(performance.now() - startedAt),
      leaf: String(result.leafId ?? "").slice(0, 8),
      // C2：启动期持有后执行的导航带 heldMs（ms 含持有等待）
      ...(result.heldMs !== undefined ? { heldMs: Math.round(result.heldMs) } : {}),
    });
    return c.json({
      sessionId: id,
      leafId: result.leafId,
      ...(typeof result.editorText === "string" ? { editorText: result.editorText } : {}),
    });
  }));

  // assistant 回复编辑（session-branching todo 9，capabilities.editResend 门控入口）：
  // edit_assistant_message RPC（适配层 editAssistantMessage）——改写副本成新叶（原条目
  // 与其后分支保留），不自动续跑（续跑由下方 /continue 触发，F12 CLI 官配两段链）。
  // expectedLeafId 乐观锁原样透传（引擎拒 stale_leaf 防跨端竞态）；单驱动纪律 409
  // already_processing（treeNavigate 同款，运行时层映射）。
  app.post("/api/sessions/:id/edit-assistant", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const body = await parseJsonBody(c);
    if (typeof body.entryId !== "string" || !body.entryId) {
      throw new ApiError(400, "invalid_entry", "entryId 必填");
    }
    if (typeof body.text !== "string" || !body.text.trim()) {
      throw new ApiError(400, "invalid_text", "text 需为非空字符串");
    }
    let expectedLeafId: string | undefined;
    if (body.expectedLeafId !== undefined && body.expectedLeafId !== null) {
      if (typeof body.expectedLeafId !== "string" || !body.expectedLeafId) {
        throw new ApiError(400, "invalid_leaf", "expectedLeafId 需为非空字符串");
      }
      expectedLeafId = body.expectedLeafId;
    }
    if (!deps.engines.treeEditAssistant) {
      throw new ApiError(501, "tree_unsupported", "当前网关未实现会话树编辑通道");
    }
    let result: Awaited<ReturnType<NonNullable<typeof deps.engines.treeEditAssistant>>>;
    try {
      result = await deps.engines.treeEditAssistant(id, {
        entryId: body.entryId,
        text: body.text,
        expectedLeafId,
      } as EngineAssistantEditInput);
    } catch (err) {
      // 同 navigate：CAS 跳（edit_assistant_message）同受冷引擎挂接漂移波及（缺陷 C）
      throw mapTreeStaleLeafError(err);
    }
    return c.json({
      sessionId: id,
      outcome: result.outcome,
      leafId: result.leafId,
      ...(result.entry !== undefined ? { entry: result.entry } : {}),
    });
  }));

  // 从当前叶无新 prompt 续跑（session-branching todo 9）：continue_from_leaf RPC
  //（适配层 continueFromLeaf）——编辑后的 assistant 副本就位后触发真实回合（引擎注入
  // continue-from-leaf system-notice，todo-1 实调 §3.4 语义）。SSE 完成检测以
  // agent_end/message_end wire 事件为准（无树推送，task-1 证据 §6）。回合进行中 409
  // already_processing；expectedLeafId 透传（引擎 wire 面暂不携带，宿主预留 CAS 通道）。
  app.post("/api/sessions/:id/continue", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const body = await parseJsonBody(c);
    let expectedLeafId: string | undefined;
    if (body.expectedLeafId !== undefined && body.expectedLeafId !== null) {
      if (typeof body.expectedLeafId !== "string" || !body.expectedLeafId) {
        throw new ApiError(400, "invalid_leaf", "expectedLeafId 需为非空字符串");
      }
      expectedLeafId = body.expectedLeafId;
    }
    if (!deps.engines.treeContinueFromLeaf) {
      throw new ApiError(501, "tree_unsupported", "当前网关未实现会话树续跑通道");
    }
    try {
      await deps.engines.treeContinueFromLeaf(id, { expectedLeafId });
    } catch (err) {
      // 引擎 wire 面暂不携带 expectedLeafId（适配层注释），stale 当前不可达；映射
      // 先行占位，引擎启用 CAS 后零改动受益（与 navigate/edit 同一映射）
      throw mapTreeStaleLeafError(err);
    }
    return c.json({ sessionId: id });
  }));

  // 会话 usage 统计（会话级累计，verification/05 P1-4：get_session_stats）；
  // A5：usage 内含可选 turnSpeed（运行时层内存速度环附加，engine-runtime usage() 取数口）
  app.get("/api/usage", route(async (c: Context) => {
    const id = c.req.query("session");
    if (!id) throw new ApiError(400, "invalid_request", "session 查询参数必填");
    const usage = await deps.engines.usage(id);
    return c.json({ sessionId: id, usage });
  }));

  // ---------- 附件临时区（docs08-r3 任务 17：大文本粘贴转附件） ----------
  // 文件落 DATA_DIR/attachments/<projectHash>/；prompt 只带绝对路径行由引擎按需
  // 读取，故 DELETE 仅挂用户显式移除 chip（发送成功后文件刻意留存，48h 清理兜底）。

  // 上传附件，双通道（content-type 分流）：
  // - application/json：既有文本通道（content ≤1MB UTF-8 字节，行为不变）
  // - 其他（建议 application/octet-stream）：通用二进制通道（任意格式，原始 body
  //   流式计数，≤10MB；文件名经 ?name= 查询参数，同样纯文件名白名单）。
  // B10 铁律：附件内容只落盘并返回绝对路径，绝不拼进 prompt（引擎按需读取）。
  // 响应 → { path 绝对路径, name, bytes }；二进制超限 413 attachment_too_large、
  // 非法 name/空载荷 400、落点越界 403。文件 48h 后被启动清扫，此后 GET 服务
  // 返回 410 attachment_expired（死链语义显式化）。
  app.post("/api/sessions/:id/attachments", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const project = await requireSessionProject(deps, id);
    const contentType = (c.req.header("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
    let data: string | Buffer;
    let name: string | undefined;
    let bytes: number;
    if (contentType === "application/json") {
      const body = await parseJsonBody(c);
      if (typeof body.content !== "string" || body.content.length === 0) {
        throw new ApiError(400, "invalid_content", "content 必填且不能为空");
      }
      bytes = Buffer.byteLength(body.content, "utf8");
      const textMaxBytes = textPasteMaxBytes(deps.meta);
      if (bytes > textMaxBytes) {
        throw new ApiError(
          400,
          "content_too_large",
          `content 超过 ${Math.round(textMaxBytes / 1024 / 1024)}MB 上限（${bytes} 字节）`,
        );
      }
      data = body.content;
      name = validateAttachmentName(body.name);
    } else {
      // 二进制通道：content-length 预检 + 流式计数（readAttachmentBinaryBody，笔记附件共用）
      data = await readAttachmentBinaryBody(c, fileAttachmentMaxBytes(deps.meta));
      bytes = data.byteLength;
      name = validateAttachmentName(c.req.query("name"));
    }
    const root = deps.attachmentsRoot ?? attachmentsRoot();
    const dir = projectAttachmentsDir(root, project);
    mkdirSync(dir, { recursive: true });
    // mkdir 后目录必存在；realpath 规范化防 DATA_DIR 自身经符号链接挂载
    const dirReal = realpathSync(dir);
    const filename = name ?? (contentType === "application/json" ? generatedAttachmentName() : generatedBinaryAttachmentName());
    // filename 已保证纯文件名（白名单/自生成），join 后落点必然在 dirReal 内
    const target = join(dirReal, filename);
    // 目录内预置同名符号链接会劫持 writeFileSync 跟随写出（外部文件被污染）——
    // lstat 不跟随，先查先拒绝，做到零写出；写入后 realpath 复核兜底 lstat→write
    // 窗口的 TOCTOU 残余
    try {
      if (lstatSync(target).isSymbolicLink()) {
        unlinkSync(target);
        throw new ApiError(403, "attachment_escape", "附件落点越界被拒绝");
      }
    } catch (err) {
      if (err instanceof ApiError) throw err;
      // ENOENT = 无预置文件，正常继续
    }
    writeFileSync(target, data);
    const real = realpathSync(target);
    if (real !== target || !real.startsWith(dirReal + "/")) {
      try {
        unlinkSync(target);
      } catch {
        // 尽力清理
      }
      throw new ApiError(403, "attachment_escape", "附件落点越界被拒绝");
    }
    return c.json({ path: target, name: filename, bytes }, 201);
  }));

  // 服务附件：?path= 必填；realpath 必须严格位于本项目 attachments/<projectHash>/ 内
  // （越界 403 同 DELETE）；存在 → 200 原始字节（application/octet-stream）；
  // 路径词法上在本项目附件目录内但解析失败（48h 清扫后/已删）→ 410 attachment_expired
  // （死链显式化）；其余缺失 404 attachment_not_found；非文件 400。
  app.get("/api/sessions/:id/attachments", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const project = await requireSessionProject(deps, id);
    const raw = c.req.query("path");
    if (typeof raw !== "string" || raw === "") {
      throw new ApiError(400, "invalid_request", "path 查询参数必填");
    }
    const root = deps.attachmentsRoot ?? attachmentsRoot();
    const dir = projectAttachmentsDir(root, project);
    let dirReal: string;
    try {
      dirReal = realpathSync(dir);
    } catch {
      throw new ApiError(404, "attachment_not_found", "附件不存在");
    }
    let real: string;
    try {
      real = realpathSync(raw);
    } catch {
      // 词法上在本项目附件目录内但解析失败 = 文件已被清扫/删除 → 死链 410
      if (raw === dir || raw === dirReal || raw.startsWith(dir + "/") || raw.startsWith(dirReal + "/")) {
        throw new ApiError(410, "attachment_expired", "附件已过期（48h 清理）或不存在");
      }
      throw new ApiError(404, "attachment_not_found", "附件不存在");
    }
    if (real === dirReal || !real.startsWith(dirReal + "/")) {
      throw new ApiError(403, "attachment_escape", "路径越界被拒绝");
    }
    if (!statSync(real).isFile()) {
      throw new ApiError(400, "invalid_path", "目标不是文件");
    }
    const bytes = readFileSync(real);
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(bytes.byteLength),
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(real.slice(dirReal.length + 1))}`,
      },
    });
  }));

  // 删除附件：?path= 必填；realpath 必须严格位于本会话所属项目的
  // attachments/<projectHash>/ 内（等于目录本身、其他项目临时文件、临时区外
  // 任意路径、符号链接逃逸一律 403）；目标不存在 404。
  app.delete("/api/sessions/:id/attachments", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const project = await requireSessionProject(deps, id);
    const raw = c.req.query("path");
    if (typeof raw !== "string" || raw === "") {
      throw new ApiError(400, "invalid_request", "path 查询参数必填");
    }
    const root = deps.attachmentsRoot ?? attachmentsRoot();
    const dir = projectAttachmentsDir(root, project);
    let dirReal: string;
    try {
      dirReal = realpathSync(dir);
    } catch {
      // 本项目附件目录不存在 = 不可能有属于本项目的附件
      throw new ApiError(404, "attachment_not_found", "附件不存在");
    }
    let real: string;
    try {
      real = realpathSync(raw);
    } catch {
      throw new ApiError(404, "attachment_not_found", "附件不存在");
    }
    if (real === dirReal || !real.startsWith(dirReal + "/")) {
      throw new ApiError(403, "attachment_escape", "路径越界被拒绝");
    }
    if (!statSync(real).isFile()) {
      throw new ApiError(400, "invalid_path", "目标不是文件");
    }
    unlinkSync(real);
    return c.json({ ok: true });
  }));

  return app;
}
