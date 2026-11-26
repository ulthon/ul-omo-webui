// 笔记 REST 封装（todo 15）。
// api.ts（lib）在本任务禁改名单内，故在此自建 request——错误形状与 401 跳转
// 复用 lib/api 已导出的 ApiError / redirectToLogin，行为与其 request 一致
// （网络错 code=network、401 跳 /login、{error:{code,message}} 解析、非 JSON 保留 HTTP 文案）。
// 端点契约见 server/src/api/routes-notes.ts（todo 5）：列表 {notes:[...]} 含 content 全文
// （2026-11-07 平铺直编批）、创建 201、详情 {note:{...}}（projectPath 以 project 键输出）、
// 手动排序 PUT /api/notes/reorder；updatedAt/createdAt 可 null。
// 笔记附件（2026-11-26）：POST /api/notes/attachments?project=&name= 按项目上传（不依赖
// 笔记 id），GET 同路径 ?project=&path= 服务字节（登录态 cookie，新标签页直接导航）。
import { ApiError, redirectToLogin } from "@/lib/api";
import { t } from "@/i18n/i18n";

/** 笔记附件清单条目（服务端形状）：path 为服务器磁盘绝对路径（「复制路径」值，智能体
 * 按需读取），name 原始文件名，bytes 字节数 */
export interface NoteAttachment {
  path: string;
  name: string;
  bytes: number;
}

export interface NoteListItem {
  id: string;
  title: string;
  /** 首行摘要（r11 todo7，服务端列表输出）：空标题行的展示兜底数据源，不含全文 */
  preview: string;
  /** 全文（2026-11-07 平铺直编批：列表即全文的数据源，单条 64KB 上限不变） */
  content: string;
  tags: string[];
  attachments: NoteAttachment[];
  updatedAt: string | null;
  deletedAt: string | null;
}

export interface NoteData {
  id: string;
  project: string;
  title: string;
  content: string;
  tags: string[];
  attachments: NoteAttachment[];
  deletedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface NoteVersionInfo {
  id: string;
  savedAt: string;
  preview: string;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch (err) {
    throw new ApiError(0, "network", err instanceof Error ? err.message : String(err));
  }
  if (res.status === 401) {
    redirectToLogin();
    throw new ApiError(401, "unauthorized", t("common.lib.unauthorized"));
  }
  if (!res.ok) {
    let code = "unknown";
    let message = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { error?: { code?: string; message?: string } | string };
      if (typeof body.error === "string") {
        code = body.error;
        message = body.error;
      } else if (body.error && typeof body.error === "object") {
        code = body.error.code ?? code;
        message = body.error.message ?? message;
      }
    } catch {
      // 非 JSON 错误体，保留 HTTP 状态默认文案
    }
    throw new ApiError(res.status, code, message);
  }
  return (await res.json()) as T;
}

function jsonInit(method: string, body: unknown): RequestInit {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

export const notesApi = {
  /** 列表（无 content）：deleted=0 活动 |1 回收站；tag 服务端包含过滤 */
  async list(project: string, opts?: { deleted?: boolean; tag?: string }): Promise<{ notes: NoteListItem[] }> {
    const q = new URLSearchParams({ project });
    if (opts?.deleted) q.set("deleted", "1");
    if (opts?.tag) q.set("tag", opts.tag);
    return request(`/api/notes?${q.toString()}`);
  },
  async get(id: string): Promise<{ note: NoteData }> {
    return request(`/api/notes/${encodeURIComponent(id)}`);
  },
  async create(body: { project: string; title: string; content: string; tags?: string[]; attachments?: NoteAttachment[] }): Promise<{ note: NoteData }> {
    return request("/api/notes", jsonInit("POST", body));
  },
  async update(
    id: string,
    patch: { title?: string; content?: string; tags?: string[]; attachments?: NoteAttachment[] },
  ): Promise<{ note: NoteData }> {
    return request(`/api/notes/${encodeURIComponent(id)}`, jsonInit("PUT", patch));
  },
  /** 上传附件（按项目，不依赖笔记 id；新建笔记先传后存）：原始二进制 body + ?name= 原始
   * 文件名；大小上限与 composer 同档（服务端是唯一真相，超限 413 attachment_too_large）。 */
  async uploadAttachment(project: string, file: Blob, name: string): Promise<NoteAttachment> {
    const qs = new URLSearchParams({ project, name });
    const { attachment } = await request<{ attachment: NoteAttachment }>(`/api/notes/attachments?${qs.toString()}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: file,
    });
    return attachment;
  },
  /** 附件服务地址：新标签页打开（位图图片/PDF 浏览器预览，其余下载）。登录态走 cookie，
   * 直接导航即带鉴权，无需 fetch 转 objectURL。 */
  attachmentUrl(project: string, path: string): string {
    return `/api/notes/attachments?${new URLSearchParams({ project, path }).toString()}`;
  },
  /** 手动排序落库（2026-11-07 平铺直编批）：按数组位置写 sort，未列出条目不动 */
  async reorder(project: string, ids: string[]): Promise<{ ok: boolean; count: number }> {
    return request("/api/notes/reorder", jsonInit("PUT", { project, ids }));
  },
  /** 删除：缺省软删；purge=true 彻底删除（仅软删状态允许，否则 409） */
  async remove(id: string, purge?: boolean): Promise<{ ok: boolean; deleted?: string; purged?: string }> {
    const qs = purge ? "?purge=1" : "";
    return request(`/api/notes/${encodeURIComponent(id)}${qs}`, { method: "DELETE" });
  },
  async restore(id: string): Promise<{ note: NoteData }> {
    return request(`/api/notes/${encodeURIComponent(id)}/restore`, jsonInit("POST", {}));
  },
  async versions(id: string): Promise<{ versions: NoteVersionInfo[] }> {
    return request(`/api/notes/${encodeURIComponent(id)}/versions`);
  },
  async restoreVersion(id: string, versionId: string): Promise<{ note: NoteData }> {
    return request(`/api/notes/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/restore`, jsonInit("POST", {}));
  },
};
