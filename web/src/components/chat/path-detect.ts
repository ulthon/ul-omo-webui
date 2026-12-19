// 聊天文本里的文件路径识别（2026-12-01 聊天路径可点 + 快速预览）。纯函数、无 DOM 依赖。
//
// 两类来源：裸文本节点（markdown 管线 transformTree 切分）与行内代码片段（反引号整体内容）。
// 形态：
//   windows  C:\dir\file.ext / D:/x/y（任何平台都按形态识别，解析交给服务端按平台判定）
//   home     ~/dir/file.ext（服务端展开 homedir）
//   absolute /a/b、/a/b/（POSIX 绝对；至少两段，或单段带尾斜杠——/api 这种单词段太歧义不认）
//   relative ./x、../x、dir/sub/file.ext
// 末段判定：以 / 结尾 → directory；末段有扩展名（至少含一个字母，防 v1.2 之类）→ file；否则 unknown。
// 图标档位（preview）：位图/svg → image，音频 → audio，视频 → video，pdf → pdf，其他有扩展名 → text，
// directory/unknown → null（不追加图标，只有链接）。
// 渲染期不发请求探测存在：不存在或类型不符由点击后的面板/预览层提示。
// 排除：含 "://"（URL）、含 ":"（Windows 盘符除外；路由参数 /api/sessions/:id、host:port）、
// 以 // 开头（协议相对 URL）、~ 单独出现、裸相对路径末段无扩展名且无尾斜杠（and/or 之类）。
import { mediaKindOf } from "@/components/file-tree/file-tree-logic";

export type PathKind = "windows" | "home" | "absolute" | "relative";
export type PathPreview = "image" | "audio" | "video" | "pdf" | "text";

export interface DetectedPath {
  /** 清理尾部标点后的路径文本 */
  raw: string;
  kind: PathKind;
  target: "file" | "directory" | "unknown";
  /** null = 不追加图标 */
  preview: PathPreview | null;
}

export type TextSegment =
  | { type: "text"; value: string }
  | { type: "path"; value: string; info: DetectedPath };

/** 末段扩展名：点后 1-16 个 [A-Za-z0-9_+-] 且至少一个字母 */
const EXT_RE = /\.([A-Za-z0-9_+-]*[A-Za-z][A-Za-z0-9_+-]{0,15})$/;
const WINDOWS_RE = /^[A-Za-z]:[\\/][^\s/\\]+(?:[\\/][^\s/\\]+)*[\\/]?$/;
const HOME_RE = /^~\/[^\s]+$/;
/** POSIX 绝对：/seg/seg... 或 /seg/ （至少两段，或单段带尾斜杠） */
const ABSOLUTE_RE = /^\/[^\s/]+\/(?:[^\s/]+\/)*[^\s/]*$/;
/** 显式相对前缀 ./ ../ ：形态本身就是路径，末段无扩展名也认 */
const DOT_PREFIX_RE = /^(?:\.\.\/|\.\/)+(?:[^\s/]+\/)*[^\s/]*$/;
/** 裸相对 dir/sub/...：末段必须有扩展名或尾斜杠（and/or、v1/beta 之类不认） */
const BARE_RELATIVE_RE = /^[^\s~/][^\s/]*\/(?:[^\s/]+\/)*[^\s/]*$/;

function previewOf(ext: string): PathPreview {
  return mediaKindOf(`x.${ext}`) ?? "text";
}

/** 去掉句子收尾标点（ASCII . , ; : ! ?；全角标点已是切分边界不进 token） */
function trimTrailingPunct(token: string): string {
  return token.replace(/[.,;:!?]+$/, "");
}

function finalize(raw: string, kind: PathKind): DetectedPath {
  let target: DetectedPath["target"];
  let preview: PathPreview | null = null;
  if (raw.endsWith("/") || raw.endsWith("\\")) {
    target = "directory";
  } else {
    const lastSeg = raw.slice(Math.max(raw.lastIndexOf("/"), raw.lastIndexOf("\\")) + 1);
    const ext = EXT_RE.exec(lastSeg);
    if (ext !== null) {
      target = "file";
      preview = previewOf(ext[1].toLowerCase());
    } else {
      target = "unknown";
    }
  }
  return { raw, kind, target, preview };
}

/**
 * 判定一个无空白 token 是否为路径形态。返回 null = 不是路径。
 * 入参须已去掉首尾空白；内部会剥尾部标点再判定。
 */
export function detectPath(token: string): DetectedPath | null {
  const raw = trimTrailingPunct(token.trim());
  if (raw.length < 2) return null;
  if (raw.includes("://") || raw.startsWith("//")) return null;
  if (WINDOWS_RE.test(raw)) return finalize(raw, "windows");
  // 含冒号（ASCII 路由参数/host:port；全角则说明前面并进了中文句子）一律不认
  if (raw.includes(":") || raw.includes("：")) return null;
  if (HOME_RE.test(raw)) return finalize(raw, "home");
  if (ABSOLUTE_RE.test(raw)) return finalize(raw, "absolute");
  if (DOT_PREFIX_RE.test(raw)) return finalize(raw, "relative");
  if (BARE_RELATIVE_RE.test(raw)) {
    const info = finalize(raw, "relative");
    return info.target === "unknown" ? null : info;
  }
  return null;
}

/**
 * 宽松形态判定（2026-12-18 工具卡片路径）：工具参数里的 path 字段本身就是路径，不走裸文本的
 * 歧义排除（单段 package.json、无扩展名的中间目录等都认）；只排除空白与 URL，按前缀定 kind。
 */
export function detectLoosePath(raw: string): DetectedPath | null {
  const token = raw.trim();
  if (token === "" || /\s/.test(token) || token.includes("://")) return null;
  if (WINDOWS_RE.test(token)) return finalize(token, "windows");
  if (HOME_RE.test(token)) return finalize(token, "home");
  if (token.startsWith("/")) return finalize(token, "absolute");
  return finalize(token, "relative");
}

/** 路径 token 切分边界：空白 + 引号/括号/中英文标点（ASCII 冒号不是边界：Windows 盘符需要它；
 *  全角冒号“：”必须是边界——中文句子“见下列文件：/root/x.jpg”无空格直接接路径时不能被并进 token） */
const DELIMITER_CLASS = "\\s`\"'()<>\\[\\]{},，。;；！？、「」『』【】《》（）“”‘’…|：—～";
const TOKEN_RE = new RegExp(`[^${DELIMITER_CLASS}]+`, "g");

/**
 * 把一段文本切成 文本 / 路径 交替的片段。不改动原文字符（尾部标点归回文本片段），
 * 拼接所有片段的 value 必须等于输入。
 */
export function splitFilePaths(text: string): TextSegment[] {
  const out: TextSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(TOKEN_RE)) {
    const token = match[0];
    const start = match.index ?? 0;
    const info = detectPath(token);
    if (info === null) continue;
    const rawLength = info.raw.length;
    // 尾部标点剥在末尾：路径从 token 起点开始，被剥的标点归下一段文本
    const pathStart = start;
    if (pathStart > cursor) out.push({ type: "text", value: text.slice(cursor, pathStart) });
    out.push({ type: "path", value: info.raw, info });
    cursor = pathStart + rawLength;
  }
  if (cursor < text.length) out.push({ type: "text", value: text.slice(cursor) });
  return out;
}
