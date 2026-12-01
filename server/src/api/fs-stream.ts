// 文件字节流响应（2026-12-01 聊天路径预览）：GET /api/fs/download（项目内）与
// GET /api/fs/abs/raw（绝对路径）共用。职责：
//   1. 扩展名 → Content-Type 本地小表（原 routes-fs-write 的 DOWNLOAD_MIME_TYPES 迁入，
//      补齐音视频/字体/csv/yaml 等预览需要的类型）；
//   2. 单区间 Range（<video>/<audio> 拖进度条依赖 206；Safari 没有 206 直接拒播）：
//      合法区间 → 206 + Content-Range；越界 → 416 + Content-Range: bytes */size；
//      多区间/畸形头按 RFC 可忽略，回 200 全量；
//   3. inline 策略：调用方传 inline=true 且类型可内联（位图/音视频/PDF/纯文本）时
//      Content-Disposition: inline；其余一律 attachment，且 html/svg/xml 等可在应用
//      同源执行脚本的类型追加 CSP sandbox（口径同 note-attachments.ts：svg 的 <img>
//      渲染不受 attachment 影响，但直接导航打开不得在应用源下执行）。nosniff 恒带。
//   4. Content-Disposition 文件名：ASCII 兜底 + RFC 5987 filename*（非 ASCII 权威），
//      与原 download 端点字节级一致（既有测试断言该格式）。
// 流式 createReadStream 不整载大文件；content-length 取 stat 快照（调用方传入）。
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { basename, extname } from "node:path";
import type { Context } from "hono";

const MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".json": "application/json",
  ".map": "application/json",
  ".csv": "text/csv",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".toml": "text/plain",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".jsx": "text/javascript",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".css": "text/css",
  ".html": "text/html",
  ".htm": "text/html",
  ".xhtml": "application/xhtml+xml",
  ".xml": "application/xml",
  ".svgz": "image/svg+xml",
  ".wasm": "application/wasm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".opus": "audio/opus",
  ".weba": "audio/webm",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".ogv": "video/ogg",
  ".mkv": "video/x-matroska",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

/** 可内联类型：位图/音视频/PDF/纯文本。svg（可含脚本）与 html/xml 系列不在列，恒 attachment。 */
const INLINE_SAFE = /^(?:image\/(?!svg\+xml)|audio\/|video\/|application\/pdf$|text\/plain$)/;

export function mimeOf(fileName: string): string {
  return MIME_TYPES[extname(fileName).toLowerCase()] ?? "application/octet-stream";
}

export function isInlineSafe(mime: string): boolean {
  return INLINE_SAFE.test(mime);
}

export type RangeResult = { start: number; end: number } | "unsatisfiable" | null;

/**
 * 解析单区间 Range 头。null = 无头或畸形/多区间（按 RFC 可忽略，调用方回 200 全量）；
 * "unsatisfiable" = 形状合法但越界（416）。支持 bytes=a-b / bytes=a- / bytes=-n（末尾 n 字节）。
 */
export function parseRangeHeader(header: string | undefined, size: number): RangeResult {
  if (header === undefined) return null;
  const matched = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (matched === null || (matched[1] === "" && matched[2] === "")) return null;
  let start: number;
  let end: number;
  if (matched[1] === "") {
    const suffix = Number(matched[2]);
    if (suffix === 0) return "unsatisfiable";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(matched[1]);
    end = matched[2] === "" ? size - 1 : Math.min(Number(matched[2]), size - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) {
    return "unsatisfiable";
  }
  return { start, end };
}

/**
 * 文件字节流响应。real 为 realpath 后的常规文件路径（调用方已做 isFile 判定）；
 * size 为 stat 快照。inline=true 且类型可内联 → inline，否则 attachment（+ 可执行脚本类
 * 加 CSP sandbox）。
 */
export function fileStreamResponse(c: Context, real: string, size: number, opts: { inline: boolean }): Response {
  const name = basename(real);
  const mime = mimeOf(name);
  const inline = opts.inline && isInlineSafe(mime);
  const asciiSafe = name.replace(/[^\x20-\x7e]/g, "").replace(/"/g, "") || "download";
  const range = parseRangeHeader(c.req.header("range"), size);
  const baseHeaders: Record<string, string> = {
    "Content-Type": mime,
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${asciiSafe}"; filename*=UTF-8''${encodeURIComponent(name)}`,
  };
  if (!inline && /^(?:text\/html|application\/xhtml|image\/svg|application\/xml|text\/xml)/.test(mime)) {
    baseHeaders["Content-Security-Policy"] = "sandbox";
  }
  if (range === "unsatisfiable") {
    return c.body(null, 416, { ...baseHeaders, "Content-Range": `bytes */${size}` });
  }
  if (range === null) {
    const stream = Readable.toWeb(createReadStream(real)) as unknown as ReadableStream<Uint8Array>;
    return c.body(stream, 200, { ...baseHeaders, "Content-Length": String(size) });
  }
  const length = range.end - range.start + 1;
  const stream = Readable.toWeb(createReadStream(real, { start: range.start, end: range.end })) as unknown as ReadableStream<Uint8Array>;
  return c.body(stream, 206, {
    ...baseHeaders,
    "Content-Length": String(length),
    "Content-Range": `bytes ${range.start}-${range.end}/${size}`,
  });
}
