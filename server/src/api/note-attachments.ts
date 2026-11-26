// 笔记附件区（2026-11-26）：落点 DATA_DIR/note-attachments/<projectHash>/，与 composer
// 的附件临时区（attachments/，48h 按龄清扫）分开——笔记附件随笔记长期存活，只有三条
// 删除路径：笔记更新时被移除的附件、笔记彻底删除、启动时清扫未被任何笔记引用且超
// 48h 的孤儿（新建笔记上传后直接放弃等）。磁盘文件名 = note-<时间戳>-<随机>-<原始
// 文件名>：原始文件名留在路径里，「复制路径」粘给智能体时自解释。
// 安全口径沿用 attachments.ts：mkdir 后 realpath 目录、写入前 lstat 拒预置符号链接、
// 写入后 realpath 复核；读取/删除严格限定在本项目目录内。
// 预览白名单：位图图片与 PDF 按 inline 响应（浏览器直接预览）；其余（含 svg/html，
// 内联会在应用同源下执行脚本）一律 attachment 下载 + CSP sandbox。
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DATA_DIR } from "../config";
import type { MetaDb, NoteAttachment } from "../db/meta";
import { ApiError } from "./http";
import { ATTACHMENT_MAX_AGE_MS, projectAttachmentsHash } from "./attachments";

/** 附件区根：DATA_DIR/note-attachments（测试经 deps.noteAttachmentsRoot 注入临时目录） */
export function noteAttachmentsRoot(): string {
  return join(DATA_DIR, "note-attachments");
}

/** 项目路径 → 附件子目录名：与 composer 附件区同一哈希函数（sha256 前 16 hex），根不同 */
export function noteAttachmentsDir(root: string, projectPath: string): string {
  return join(root, projectAttachmentsHash(projectPath));
}

/** 磁盘文件名前缀：项目目录内全部文件都是笔记附件，前缀让路径一眼可辨来源 */
export const NOTE_ATTACHMENT_PREFIX = "note-";

/** 磁盘文件名形态：note-<毫秒时间戳>-<10 hex 随机>-<净化后的原始文件名> */
const NOTE_ATTACHMENT_NAME = /^note-\d+-[0-9a-f]{10}-(.+)$/;

/** 原始文件名进磁盘文件名的字节上限（UTF-8）：文件系统单段通常 255 字节，前缀与
 * 随机段之外留足余量；截断不切断多字节字符 */
const DISPLAY_NAME_MAX_BYTES = 100;

/** 扩展名（含点）最多保留的字符数：超过视为无扩展名（如把一长串误当扩展名） */
const EXT_MAX_CHARS = 11;

/** 原始文件名净化：路径分隔符换下划线、控制字符剔除、首尾空白去掉、按 UTF-8 字节
 * 截断（保留扩展名——预览类型靠它，只截主干）；"."/".."/空串回退 file。不要求扩展名
 * （无扩展名 → 未知类型 → 走下载）。 */
export function sanitizeNoteAttachmentName(raw: string): string {
  let name = raw.replace(/[\\/]/g, "_").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (name === "." || name === "..") name = "file";
  if (Buffer.byteLength(name, "utf8") > DISPLAY_NAME_MAX_BYTES) {
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot <= EXT_MAX_CHARS ? name.slice(dot) : "";
    const stem = truncateUtf8(name.slice(0, name.length - ext.length), DISPLAY_NAME_MAX_BYTES - Buffer.byteLength(ext, "utf8"));
    name = `${stem}${ext}`;
  }
  return name.length > 0 ? name : "file";
}

/** 按 UTF-8 字节截断，不切断多字节字符（bytes[cut] 为续字节时回退到字符边界） */
function truncateUtf8(s: string, maxBytes: number): string {
  const bytes = Buffer.from(s, "utf8");
  if (bytes.length <= maxBytes) return s;
  let cut = Math.max(0, maxBytes);
  while (cut > 0 && (bytes[cut] & 0xc0) === 0x80) cut -= 1;
  return bytes.subarray(0, cut).toString("utf8");
}

export function generatedNoteAttachmentName(displayName: string): string {
  return `${NOTE_ATTACHMENT_PREFIX}${Date.now()}-${randomBytes(5).toString("hex")}-${sanitizeNoteAttachmentName(displayName)}`;
}

/** 写入附件，返回笔记 attachments 清单条目（path 绝对路径 / name 原始文件名 / bytes）。
 * 越界（目录内预置同名符号链接劫持写入、写后 realpath 不在目录内）→ 403 并清理。 */
export function writeNoteAttachment(
  root: string,
  projectPath: string,
  data: Buffer,
  displayName: string,
): NoteAttachment {
  const dir = noteAttachmentsDir(root, projectPath);
  mkdirSync(dir, { recursive: true });
  // mkdir 后目录必存在；realpath 规范化防 DATA_DIR 自身经符号链接挂载
  const dirReal = realpathSync(dir);
  const target = join(dirReal, generatedNoteAttachmentName(displayName));
  // lstat 不跟随：目录内预置同名符号链接会劫持 writeFileSync 跟随写出，先查先拒绝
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
  return { path: target, name: displayName, bytes: data.byteLength };
}

/** 解析待读取的附件：词法上须位于本项目目录内（越界 403，不触碰文件系统），再 realpath
 * 复核（符号链接逃逸 403）；项目目录不存在 / 文件不存在 / 非文件 → 404。 */
export function resolveNoteAttachment(root: string, projectPath: string, rawPath: string): string {
  const dirReal = (() => {
    try {
      return realpathSync(noteAttachmentsDir(root, projectPath));
    } catch {
      throw new ApiError(404, "note_attachment_not_found", "附件不存在");
    }
  })();
  if (rawPath === dirReal || !rawPath.startsWith(dirReal + "/")) {
    throw new ApiError(403, "attachment_escape", "附件路径越界被拒绝");
  }
  let real: string;
  try {
    real = realpathSync(rawPath);
  } catch {
    throw new ApiError(404, "note_attachment_not_found", "附件不存在");
  }
  if (real === dirReal || !real.startsWith(dirReal + "/")) {
    throw new ApiError(403, "attachment_escape", "附件路径越界被拒绝");
  }
  if (!statSync(real).isFile()) {
    throw new ApiError(404, "note_attachment_not_found", "附件不存在");
  }
  return real;
}

/** 删除附件文件（笔记更新移除 / 彻底删除）：仅限本项目目录内；文件已不存在或路径越界
 * 均返回 false 不抛（调用方是 best-effort 清理，不让文件系统状态拖垮已落库的笔记操作）。 */
export function removeNoteAttachment(root: string, projectPath: string, rawPath: string): boolean {
  let real: string;
  try {
    real = resolveNoteAttachment(root, projectPath, rawPath);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 403)) return false;
    throw err;
  }
  unlinkSync(real);
  return true;
}

/** 浏览器可直接预览的类型（按磁盘文件名扩展名）：位图图片 + PDF。svg 不在内——内联
 * svg 文档可执行脚本，走下载。 */
const INLINE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  pdf: "application/pdf",
};

/** 下载/预览时呈现的文件名：磁盘文件名去掉 note-<时间戳>-<随机>- 前缀后的原始文件名 */
export function noteAttachmentDisplayName(diskName: string): string {
  const matched = NOTE_ATTACHMENT_NAME.exec(diskName);
  return matched !== null ? matched[1] : diskName;
}

/** 附件字节响应：白名单类型 inline（浏览器直接预览），其余 attachment 下载并带
 * CSP sandbox（上传的 html/svg 等绝不在应用同源下执行）。两者都带 nosniff。 */
export function noteAttachmentResponse(real: string): Response {
  const diskName = basename(real);
  const ext = diskName.includes(".") ? (diskName.split(".").pop() as string).toLowerCase() : "";
  const inlineType = INLINE_TYPES[ext];
  const bytes = readFileSync(real);
  const headers: Record<string, string> = {
    "content-type": inlineType ?? "application/octet-stream",
    "content-length": String(bytes.byteLength),
    "x-content-type-options": "nosniff",
    "content-disposition": `${inlineType !== undefined ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(noteAttachmentDisplayName(diskName))}`,
  };
  if (inlineType === undefined) headers["content-security-policy"] = "sandbox";
  return new Response(new Uint8Array(bytes), { status: 200, headers });
}

/** 启动清扫：删除超龄且未被任何笔记（含回收站）引用的附件文件。引用集 = 全部笔记
 * attachments 清单的 path（写入时即 realpath 形态，此处对文件再取 realpath 比对）。
 * 单文件失败（竞态删除/权限）跳过不阻塞启动；root 不存在 = 从未有附件，返回 0。 */
export function purgeOrphanNoteAttachments(
  root: string,
  meta: MetaDb,
  maxAgeMs = ATTACHMENT_MAX_AGE_MS,
  now = Date.now(),
): number {
  const referenced = new Set(meta.listAllNotes().flatMap((n) => n.attachments.map((a) => a.path)));
  let hashes: string[];
  try {
    hashes = readdirSync(root);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const hash of hashes) {
    let entries: string[];
    try {
      entries = readdirSync(join(root, hash));
    } catch {
      continue; // 非目录/权限问题：跳过
    }
    for (const name of entries) {
      const file = join(root, hash, name);
      try {
        const stat = statSync(file);
        if (!stat.isFile()) continue;
        if (now - stat.mtimeMs <= maxAgeMs) continue;
        if (referenced.has(realpathSync(file))) continue;
        unlinkSync(file);
        removed++;
      } catch {
        continue;
      }
    }
  }
  return removed;
}
