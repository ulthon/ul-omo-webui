// 笔记 REST 路由（todo 5）：CRUD + 回收站（软删）+ 版本历史。
// 存储行为全部在 db/meta.ts（todo 2），本层只做 HTTP 语义：输入校验
// （title/content/tags 形状、64KB 上限）、已注册项目校验（POST，同
// routes-snippets PUT 模式）、「content 与最新版本不同才追加版本」的
// 去重判断（库层注释明确该判断归 REST 层，latestNoteVersion 供此用）。
// NoteMeta.createdAt/updatedAt 类型 string|null（库层可空），序列化如实输出。
// 笔记附件（2026-11-26）：POST/GET /api/notes/attachments 按项目上传/服务，文件落
// DATA_DIR/note-attachments/<projectHash>/（api/note-attachments.ts）；创建/更新接受
// attachments 清单，更新时删除被移除的文件，彻底删除时清全部文件。
import { Hono, type Context } from "hono";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import type { NoteAttachment, NoteMeta } from "../db/meta";
import { ApiError, parseJsonBody, requireParam, route } from "./http";
import type { ApiDeps } from "./deps";
import { validateProjectInput } from "./paths";
import { fileAttachmentMaxBytes, readAttachmentBinaryBody } from "./attachments";
import {
  NOTE_ATTACHMENT_PREFIX,
  noteAttachmentResponse,
  noteAttachmentsDir,
  noteAttachmentsRoot,
  removeNoteAttachment,
  resolveNoteAttachment,
  writeNoteAttachment,
} from "./note-attachments";

/** 单条 content 上限 64KB（UTF-8 字节数） */
const NOTE_MAX_BYTES = 64 * 1024;

/** 列表读的 project 键规范化：绝对路径 + 去尾斜杠；目录可不存在（库数据仍可读） */
function normalizeProjectKey(raw: unknown): string {
  if (typeof raw !== "string" || raw.length === 0 || !raw.startsWith("/")) {
    throw new ApiError(400, "invalid_project", "project 必须是绝对路径");
  }
  return raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
}

/** tags 校验：缺省 undefined（创建时库层默认空数组）；提供时必须是字符串数组 */
function parseTags(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((t) => typeof t !== "string")) {
    throw new ApiError(400, "invalid_tags", "tags 必须是字符串数组");
  }
  return raw as string[];
}

/** content 校验：字符串且 ≤64KB（UTF-8 字节数，同 snippets 4KB 模式） */
function parseContent(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new ApiError(400, "invalid_content", "content 必须是字符串");
  }
  if (Buffer.byteLength(raw, "utf8") > NOTE_MAX_BYTES) {
    throw new ApiError(400, "content_too_large", `content 超过 ${NOTE_MAX_BYTES} 字节上限`);
  }
  return raw;
}

/** 详情载荷（计划逐字形状）：projectPath 以 project 键输出 */
function toNotePayload(note: NoteMeta) {
  return {
    id: note.id,
    project: note.projectPath,
    title: note.title,
    content: note.content,
    tags: note.tags,
    attachments: note.attachments,
    deletedAt: note.deletedAt,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
  };
}

/** 列表行首行摘要：正文首个非空行截断到 80 字（空标题行的展示兑底数据源；不含全文） */
function firstLinePreview(content: string): string {
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      return trimmed.length > 80 ? `${trimmed.slice(0, 80)}…` : trimmed;
    }
  }
  return "";
}

/** 列表排序：sort 升序（null 最后）+ updated_at 降序（计划 129 行语义，测试锁定） */
function bySortThenUpdated(a: NoteMeta, b: NoteMeta): number {
  const sa = a.sort ?? Number.POSITIVE_INFINITY;
  const sb = b.sort ?? Number.POSITIVE_INFINITY;
  return sa - sb || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
}

/** 回收站排序（2026-11-28）：删除时间倒序，最近删的在前便于找回；手动 sort 与 updated_at
 * 不参与。同毫秒并列时稳定排序保留库层 rowid 倒序，结论仍是后删在前。 */
function byDeletedAtDesc(a: NoteMeta, b: NoteMeta): number {
  return (b.deletedAt ?? "").localeCompare(a.deletedAt ?? "");
}

export function createNotesRoutes(deps: ApiDeps): Hono {
  const app = new Hono();
  const noteRoot = () => deps.noteAttachmentsRoot ?? noteAttachmentsRoot();

  function requireNote(id: string): NoteMeta {
    const note = deps.meta.getNote(id);
    if (!note) throw new ApiError(404, "note_not_found", `笔记不存在：${id}`);
    return note;
  }

  /** 附件清单校验（POST/PUT 共用）：形状 {path,name,bytes}；path 词法上必须位于本项目
   * 附件目录的 realpath 之内且文件名带 note- 前缀（伪造/越界路径 400，不写进笔记）；
   * 新引入的附件文件必须存在（已被清扫/从未上传 → 400 attachment_missing），已在笔记
   * 清单里的不重复检查（文件随笔记长期存活，不做存在性回查）。 */
  function parseAttachments(raw: unknown, project: string, current: ReadonlySet<string>): NoteAttachment[] {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) throw new ApiError(400, "invalid_attachments", "attachments 必须是数组");
    let dirReal: string;
    try {
      dirReal = realpathSync(noteAttachmentsDir(noteRoot(), project));
    } catch {
      dirReal = "";
    }
    return raw.map((a) => {
      if (typeof a !== "object" || a === null) {
        throw new ApiError(400, "invalid_attachments", "attachments 条目必须是对象");
      }
      const { path, name, bytes } = a as Record<string, unknown>;
      if (typeof path !== "string" || typeof name !== "string" || typeof bytes !== "number") {
        throw new ApiError(400, "invalid_attachments", "attachments 条目需含 path/name/bytes");
      }
      if (dirReal === "" || !path.startsWith(dirReal + "/") || !basename(path).startsWith(NOTE_ATTACHMENT_PREFIX)) {
        throw new ApiError(400, "invalid_attachments", `附件路径不属于本项目附件区：${name}`);
      }
      if (!current.has(path) && !existsSync(path)) {
        throw new ApiError(400, "attachment_missing", `附件文件不存在（可能已被清理）：${name}`);
      }
      return { path, name, bytes };
    });
  }

  // 列表：project 必填（读不要求已注册）；deleted=0 活动 |1 回收站（其他值 400）；
  // tag 可选包含过滤；列表项含 content 全文（2026-11-07 平铺直编批：列表即全文的
  // 数据源；单条 64KB 上限不变，项目内条数有限可接受，preview 保留兼容既有展示）。
  // 回收站与活动列表同形，仅排序不同：活动按 sort/updated_at，回收站按删除时间倒序。
  app.get("/api/notes", route(async (c: Context) => {
    const project = normalizeProjectKey(c.req.query("project"));
    const deleted = c.req.query("deleted") ?? "0";
    if (deleted !== "0" && deleted !== "1") {
      throw new ApiError(400, "invalid_deleted", "deleted 仅支持 0|1");
    }
    const tag = c.req.query("tag");
    const notes = (deleted === "1" ? deps.meta.listTrashedNotes(project) : deps.meta.listNotes(project))
      .filter((n) => (tag ? n.tags.includes(tag) : true))
      .sort(deleted === "1" ? byDeletedAtDesc : bySortThenUpdated);
    return c.json({
      notes: notes.map((n) => ({
        id: n.id,
        title: n.title,
        preview: firstLinePreview(n.content),
        content: n.content,
        tags: n.tags,
        attachments: n.attachments,
        updatedAt: n.updatedAt,
        deletedAt: n.deletedAt,
      })),
    });
  }));

  // 创建：project 必须已注册（validateProjectInput 要求目录存在 + meta 注册）；
  // 首个版本快照入 meta_note_version（与正文同内容）。
  app.post("/api/notes", route(async (c: Context) => {
    const body = await parseJsonBody(c);
    const project = validateProjectInput(body.project);
    if (!deps.meta.getProjectMeta(project)) {
      throw new ApiError(400, "project_not_found", `项目未注册：${project}`);
    }
    // 标题可选（r11 todo7）：仅校验字符串形状，空串合法（列表端展示首行兑底/「无标题」）
    if (typeof body.title !== "string") {
      throw new ApiError(400, "invalid_title", "title 必须是字符串（可为空串）");
    }
    const content = parseContent(body.content);
    const tags = parseTags(body.tags);
    const note = deps.meta.createNote({
      id: randomUUID(),
      projectPath: project,
      title: body.title,
      content,
      attachments: parseAttachments(body.attachments, project, new Set()),
      ...(tags !== undefined ? { tags } : {}),
    });
    deps.meta.appendNoteVersion(note.id, content);
    return c.json({ note: toNotePayload(note) }, 201);
  }));

  // ---------- 笔记附件（2026-11-26）----------
  // 上传按项目走（不依赖笔记 id）：新建笔记尚无 id 也能先传，保存笔记时清单写入
  // attachments 列；未被任何笔记引用的文件由启动清扫兜底。二进制通道口径同
  // /api/sessions/:id/attachments：原始 body、上限 composer.fileAttachmentMaxMb、超限
  // 413；?name= 为原始文件名（进磁盘文件名尾部与下载时的 Content-Disposition）。
  // 注册序必须在 /api/notes/:id 之前（Hono 按注册序匹配，:id 会吞掉字面量 attachments）。
  app.post("/api/notes/attachments", route(async (c: Context) => {
    const project = validateProjectInput(c.req.query("project"));
    if (!deps.meta.getProjectMeta(project)) {
      throw new ApiError(400, "project_not_found", `项目未注册：${project}`);
    }
    const name = c.req.query("name");
    if (typeof name !== "string" || name.trim() === "" || name.length > 255) {
      throw new ApiError(400, "invalid_name", "name 查询参数必填（原始文件名，最长 255 字符）");
    }
    const data = await readAttachmentBinaryBody(c, fileAttachmentMaxBytes(deps.meta));
    return c.json({ attachment: writeNoteAttachment(noteRoot(), project, data, name) }, 201);
  }));

  // 服务附件：?project=&path= 必填；路径须严格位于本项目 note-attachments/<projectHash>/ 内
  //（越界 403）；位图图片/PDF inline 预览，其余 attachment 下载（CSP sandbox）。读不要求
  // 项目已注册（同列表读口径：目录可不存在，库数据仍可读）。
  app.get("/api/notes/attachments", route(async (c: Context) => {
    const project = normalizeProjectKey(c.req.query("project"));
    const rawPath = c.req.query("path");
    if (typeof rawPath !== "string" || rawPath === "") {
      throw new ApiError(400, "invalid_request", "path 查询参数必填");
    }
    return noteAttachmentResponse(resolveNoteAttachment(noteRoot(), project, rawPath));
  }));

  // 手动排序落库（2026-11-07 平铺直编批）：PUT body {project, ids}——按数组位置写
  // sort（0 起），未列出的活动笔记不动。ids 必须非空、不重复、均属该项目的活动笔记；
  // 部分列表合法（标签过滤视图局部重排），完整顺序应传全量 ids。
  // 注册序必须在 PUT /api/notes/:id 之前（Hono 按注册序匹配，:id 会吞掉字面量 reorder）。
  app.put("/api/notes/reorder", route(async (c: Context) => {
    const body = await parseJsonBody(c);
    const project = normalizeProjectKey(body.project);
    if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.some((id: unknown) => typeof id !== "string")) {
      throw new ApiError(400, "invalid_ids", "ids 必须是非空字符串数组");
    }
    const ids = body.ids as string[];
    if (new Set(ids).size !== ids.length) {
      throw new ApiError(400, "duplicate_ids", "ids 不得重复");
    }
    const known = new Set(deps.meta.listNotes(project).map((n) => n.id));
    for (const id of ids) {
      if (!known.has(id)) {
        throw new ApiError(404, "note_not_found", `笔记不存在或不属于该项目：${id}`);
      }
    }
    deps.meta.reorderNotes(project, ids);
    return c.json({ ok: true, count: ids.length });
  }));

  app.get("/api/notes/:id", route(async (c: Context) => {
    return c.json({ note: toNotePayload(requireNote(requireParam(c, "id"))) });
  }));

  // 更新：部分更新；content 与最新版本不同才追加新版本快照（同内容重复保存不产生冗余版本）。
  // attachments 提供即整清单替换：被移除的附件文件 best-effort 删除（文件系统失败不影响
  // 已落库的更新）。
  app.put("/api/notes/:id", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const existing = requireNote(id);
    const body = await parseJsonBody(c);
    const patch: { title?: string; content?: string; tags?: string[]; attachments?: NoteAttachment[] } = {};
    if (body.title !== undefined) {
      // 标题可选：仅校验字符串形状，空串合法（语义与 POST 一致）
      if (typeof body.title !== "string") throw new ApiError(400, "invalid_title", "title 必须是字符串（可为空串）");
      patch.title = body.title;
    }
    if (body.content !== undefined) patch.content = parseContent(body.content);
    const tags = parseTags(body.tags);
    if (tags !== undefined) patch.tags = tags;
    if (body.attachments !== undefined) {
      patch.attachments = parseAttachments(body.attachments, existing.projectPath, new Set(existing.attachments.map((a) => a.path)));
    }
    if (Object.keys(patch).length === 0) {
      throw new ApiError(400, "invalid_request", "需要 title/content/tags/attachments 至少一项");
    }
    const note = deps.meta.updateNote(id, patch);
    if (patch.content !== undefined) {
      const latest = deps.meta.latestNoteVersion(id);
      if (!latest || latest.content !== patch.content) {
        deps.meta.appendNoteVersion(id, patch.content);
      }
    }
    if (patch.attachments !== undefined) {
      const kept = new Set(patch.attachments.map((a) => a.path));
      for (const a of existing.attachments) {
        if (!kept.has(a.path)) removeNoteAttachment(noteRoot(), existing.projectPath, a.path);
      }
    }
    return c.json({ note: toNotePayload(note) });
  }));

  // 删除：缺省软删（deleted_at=now）；purge=1 硬删（连版本与附件文件），仅软删状态
  // 允许，未软删先 409（防误删——静默成功会掩盖用户对回收站语义的误解）。
  app.delete("/api/notes/:id", route(async (c: Context) => {
    const id = requireParam(c, "id");
    const note = requireNote(id);
    const purge = c.req.query("purge") ?? "0";
    if (purge !== "0" && purge !== "1") {
      throw new ApiError(400, "invalid_purge", "purge 仅支持 0|1");
    }
    if (purge === "1") {
      if (note.deletedAt === null) {
        throw new ApiError(409, "purge_requires_deleted", "仅软删除状态的笔记可永久删除，请先软删");
      }
      deps.meta.hardDeleteNote(id);
      for (const a of note.attachments) removeNoteAttachment(noteRoot(), note.projectPath, a.path);
      return c.json({ ok: true, purged: id });
    }
    deps.meta.softDeleteNote(id);
    return c.json({ ok: true, deleted: id });
  }));

  // 软删恢复：deleted_at 置 null
  app.post("/api/notes/:id/restore", route(async (c: Context) => {
    const id = requireParam(c, "id");
    requireNote(id);
    deps.meta.restoreNote(id);
    return c.json({ note: toNotePayload(requireNote(id)) });
  }));

  // 版本列表：新在前（库层 saved_at DESC），preview 取前 100 字符，不带全文
  app.get("/api/notes/:id/versions", route(async (c: Context) => {
    const id = requireParam(c, "id");
    requireNote(id);
    return c.json({
      versions: deps.meta.listNoteVersions(id).map((v) => ({
        id: v.id,
        savedAt: v.savedAt,
        preview: v.content.slice(0, 100),
      })),
    });
  }));

  // 恢复到指定版本：正文写回该版本内容，恢复结果作为新版本追加（历史不可变）。
  // 版本必须存在且属于该笔记（跨笔记版本 id 一律 404）。
  app.post("/api/notes/:id/versions/:vid/restore", route(async (c: Context) => {
    const id = requireParam(c, "id");
    requireNote(id);
    const vid = requireParam(c, "vid");
    const version = deps.meta.getNoteVersion(vid);
    if (!version || version.noteId !== id) {
      throw new ApiError(404, "version_not_found", `版本不存在：${vid}`);
    }
    deps.meta.updateNote(id, { content: version.content });
    deps.meta.appendNoteVersion(id, version.content);
    return c.json({ note: toNotePayload(requireNote(id)) });
  }));

  return app;
}
