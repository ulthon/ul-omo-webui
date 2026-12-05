// 笔记页签纯逻辑（todo 15）：标签解析、标签聚合、本地过滤、相对时间。
import { formatRelativeTime } from "@/i18n/i18n";
import { formatPasteKb } from "@/components/composer/composer-logic";
import { mediaKindOf } from "@/components/file-tree/file-tree-logic";
import type { QuickPreviewItem } from "@/lib/file-target";
import type { NoteAttachment } from "./notes-api";
// 全部无副作用，供 notes-view / note-inline-editor 与单测直接消费。
// 约定：updatedAt/createdAt/deletedAt 服务端可为 null（库层可空），展示一律容错为 "—"。

/**
 * 编辑态标签解析（2026-12-03 改空格分隔）：按空白与中英文逗号切分（兼容旧的逗号写法）
 * → 丢弃空段 → 去重（保首次出现序）。标签因此不能再含空格：存量带空格的标签编辑那条
 * 笔记时会被拆开，老数据不动。自由输入不做两级选择（计划钉死：笔记标签是内容分类向，轻量），
 * 已有标签只作为输入时的候选提示（编辑器下拉）。
 */
export function parseTagInput(raw: string): string[] {
  const seen = new Set<string>();
  for (const part of raw.split(/[\s,，]+/)) {
    if (part.length > 0) seen.add(part);
  }
  return [...seen];
}

/** 草稿里的最终标签 = 已确认 chips + 输入框里尚未确认的文本（保存时一并解析，点外部收起
 *  不丢正在打的那个标签）。标签不含空白，拼成一串再解析即去重。 */
export function resolveDraftTags(tags: ReadonlyArray<string>, input: string): string[] {
  return parseTagInput([...tags, input].join(" "));
}

/** 附件快速预览档位（2026-12-03）：按磁盘文件名扩展名分 image/audio/video/pdf（与聊天
 *  路径预览同一事实源 mediaKindOf），其余有扩展名按文本（预览层自己判二进制），无扩展名
 *  不可预览（null → 条目退回下载链接）。 */
export function attachmentPreviewKind(path: string): QuickPreviewItem["preview"] | null {
  const media = mediaKindOf(path);
  if (media !== null) return media;
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 && /[A-Za-z]/.test(name.slice(dot + 1)) ? "text" : null;
}

/**
 * 附件体积文案：不足 1KB 显示字节数（"5 B"，粘贴的小文本文件常见），否则沿用 composer
 * 的 KB 口径（一位小数，≥100 KB 取整）。
 */
export function formatAttachmentBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : formatPasteKb(bytes);
}

/**
 * 正文后追加附件路径行（复制/导出文本共用，与展示同源）：每附件一行
 * `[附件：<name> <服务器绝对路径>]`，粘到对话框智能体按路径按需读取；正文为空时只有路径行。
 */
export function appendNoteAttachmentLines(text: string, attachments: ReadonlyArray<NoteAttachment>): string {
  if (attachments.length === 0) return text;
  const lines = attachments.map((a) => `[附件：${a.name} ${a.path}]`).join("\n");
  return text.trim().length > 0 ? `${text}\n\n${lines}` : lines;
}

/**
 * 列表态标签 chips 数据源：全部笔记 tags 并集，去重 + 稳定排序（代码单元序）。
 * 服务端无"全部标签"端点，chips 由当前项目全量列表派生。
 */
export function collectTags(notes: ReadonlyArray<{ tags: string[] }>): string[] {
  const seen = new Set<string>();
  for (const note of notes) {
    for (const tag of note.tags) seen.add(tag);
  }
  return [...seen].sort();
}

/**
 * 最近使用的标签（2026-12-03）：按携带该标签的最新笔记 updatedAt 倒序（同时间按代码单元序）。
 * 编辑器空输入时候选下拉的数据源（宿主透传 knownTags 用它，不用 collectTags 的字母序）；
 * 列表页筛选 chips 仍用 collectTags。updatedAt 为 null / 非法按 0 计（沉底）。
 */
export function recentTags(notes: ReadonlyArray<{ tags: string[]; updatedAt?: string | null }>): string[] {
  const latest = new Map<string, number>();
  for (const note of notes) {
    const parsed = note.updatedAt ? Date.parse(note.updatedAt) : 0;
    const at = Number.isNaN(parsed) ? 0 : parsed;
    for (const tag of note.tags) latest.set(tag, Math.max(latest.get(tag) ?? 0, at));
  }
  return [...latest.keys()].sort(
    (a, b) => (latest.get(b) ?? 0) - (latest.get(a) ?? 0) || (a < b ? -1 : a > b ? 1 : 0),
  );
}

/**
 * 列表过滤：tag 为 null 不过滤（全量）；否则保留 tags 含该标签的行。
 * 服务端 ?tag= 是权威过滤；本函数在响应落地后再按当前激活 chip 过滤一次，
 * 防快速切换 chips 时的响应竞态把旧结果混入新筛选态的展示。
 */
export function filterNotesByTag<T extends { tags: string[] }>(
  notes: ReadonlyArray<T>,
  tag: string | null,
): T[] {
  if (tag === null) return [...notes];
  return notes.filter((n) => n.tags.includes(tag));
}

/**
 * 列表行标题兜底：标题非空原样返回；空标题一律回退「未命名笔记」标签（不做正文首行
 * 抽取——原首行截断兜底已定调废除：服务端 preview 字段只作正文预览，不进标题）。
 */
export function deriveDisplayTitle(
  title: string,
  _content: string | undefined,
  untitledLabel: string,
): string {
  const trimmed = title.trim();
  return trimmed.length > 0 ? trimmed : untitledLabel;
}

/** 相对时间：30 天内走统一 i18n 实现；超过 30 天保持本页签既有 YYYY-MM-DD 契约；null/非法 → "—" */
export function relTime(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "—";
  if (now - t < 30 * 86_400_000) return formatRelativeTime(iso, now);
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
