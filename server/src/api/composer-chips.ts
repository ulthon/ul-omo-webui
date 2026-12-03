// 输入框 chip 草稿（2026-12-03）：图片（base64）/ 大段文本 chip / 就绪文件 chip 的快照，
// 与文字草稿（meta_draft）分开存——打字只写文字，chip 变化才写这里。上传中的 chip 不入
// 快照（原始 File 过不了刷新，不续传）。本模块只管快照的形状校验与文件路径存活性，
// 存取由 routes-session 经 meta.getComposerChips/setComposerChips 落 meta_composer_chips。
import { realpathSync, statSync } from "node:fs";
import { ApiError } from "./http";

/** 图片条目（随 prompt 发 body.images 的形态，id 仅前端列表 key 用） */
export interface ComposerChipImage {
  id: string;
  data: string;
  mimeType: string;
}
/** 大段文本 chip（就绪态：文件已落附件区，content 回插用） */
export interface ComposerChipPaste {
  id: string;
  name: string;
  path: string;
  content: string;
  bytes: number;
}
/** 文件 chip（就绪态：只需路径行即可发送；原始 File 不在快照内） */
export interface ComposerChipFile {
  id: string;
  name: string;
  bytes: number;
  path: string;
}
export interface ComposerChipsSnapshot {
  images: ComposerChipImage[];
  attachments: ComposerChipPaste[];
  fileChips: ComposerChipFile[];
}

/** 每类条目数上限（前端图片条 MAX_IMAGES=8，其余按实际用量放宽；超限整批 400） */
export const COMPOSER_CHIPS_MAX_PER_KIND = 64;

const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function parseList<T>(raw: unknown, label: string, parseItem: (v: unknown) => T | null): T[] {
  if (!Array.isArray(raw)) throw new ApiError(400, "invalid_chips", `${label} 必须是数组`);
  if (raw.length > COMPOSER_CHIPS_MAX_PER_KIND) {
    throw new ApiError(400, "invalid_chips", `${label} 条目过多（上限 ${COMPOSER_CHIPS_MAX_PER_KIND}）`);
  }
  const out: T[] = [];
  for (const item of raw) {
    const parsed = parseItem(item);
    if (!parsed) throw new ApiError(400, "invalid_chips", `${label} 条目形状不合法`);
    out.push(parsed);
  }
  return out;
}

/** PUT 体形状校验：三类数组逐条校验；文件类条目 path 必填非空（就绪态才有路径） */
export function parseComposerChips(body: unknown): ComposerChipsSnapshot {
  if (typeof body !== "object" || body === null) throw new ApiError(400, "invalid_chips", "请求体必须是对象");
  const b = body as Record<string, unknown>;
  return {
    images: parseList(b.images ?? [], "images", (v) => {
      if (typeof v !== "object" || v === null) return null;
      const o = v as Record<string, unknown>;
      return isStr(o.id) && isStr(o.data) && isStr(o.mimeType) ? { id: o.id, data: o.data, mimeType: o.mimeType } : null;
    }),
    attachments: parseList(b.attachments ?? [], "attachments", (v) => {
      if (typeof v !== "object" || v === null) return null;
      const o = v as Record<string, unknown>;
      return isStr(o.id) && isStr(o.name) && isStr(o.path) && o.path !== "" && isStr(o.content) && isNum(o.bytes)
        ? { id: o.id, name: o.name, path: o.path, content: o.content, bytes: o.bytes }
        : null;
    }),
    fileChips: parseList(b.fileChips ?? [], "fileChips", (v) => {
      if (typeof v !== "object" || v === null) return null;
      const o = v as Record<string, unknown>;
      return isStr(o.id) && isStr(o.name) && isNum(o.bytes) && isStr(o.path) && o.path !== ""
        ? { id: o.id, name: o.name, bytes: o.bytes, path: o.path }
        : null;
    }),
  };
}

/** 读回存量快照：非法 JSON / 非对象 → null（容错同 meta_note.attachments 口径） */
export function parseStoredComposerChips(raw: string | null): ComposerChipsSnapshot | null {
  if (raw === null) return null;
  try {
    return parseComposerChips(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** 文件类 chip 路径存活性：词法上在本项目附件目录内 + realpath 落在目录内 + 是文件。
 * 目录不存在（从未有过附件）一律不存活；任一步失败即不存活（已清扫 / 越界 / 符号链接）。 */
export function chipPathAlive(dir: string, dirReal: string | null, raw: string): boolean {
  if (!dirReal || !raw.startsWith(dir + "/")) return false;
  try {
    const real = realpathSync(raw);
    return real.startsWith(dirReal + "/") && statSync(real).isFile();
  } catch {
    return false;
  }
}

/** 读回时按存活性过滤：图片无文件依赖原样保留；大段文本 / 文件 chip 只留文件仍在的 */
export function filterAliveChips(
  snapshot: ComposerChipsSnapshot,
  dir: string,
  dirReal: string | null,
): ComposerChipsSnapshot {
  return {
    images: snapshot.images,
    attachments: snapshot.attachments.filter((a) => chipPathAlive(dir, dirReal, a.path)),
    fileChips: snapshot.fileChips.filter((f) => chipPathAlive(dir, dirReal, f.path)),
  };
}
