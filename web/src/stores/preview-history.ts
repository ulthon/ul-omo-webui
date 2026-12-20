// 预览历史（2026-12-19）：按会话记“最后看过的那条”，浏览器本地持久化（ul-omo-webui:preview-history:<sessionId>），
// 刷新不丢、换会话互不影响；另持有三个本地偏好：右栏列表的“去重 / 只看正文”（管列表和从列表打开的预览框）、
// 预览框自己的“只看正文”（管从消息列表打开的预览框里的左右切换，与右栏开关独立）。
// 写入点唯一：快速预览框打开与左右切换时（PreviewModal effect），预览请求带 context（sessionId）才算——
// 笔记附件等非会话来源不记；文件面板里的预览不算（那是另一套选中状态）。
// 读取方：右栏路径列表顶部“上次看到”一行（一点回到那一条）、消息里路径链接的“最后看过”高亮（2026-12-20：
// 只标最后看的这一个，不维护看过集合——一条消息里十几个路径，来回切完回来一眼找到最后看的那个接着点）。
import { create } from "zustand";
import { targetKeyOf, type FileTarget, type QuickPreviewItem } from "@/lib/file-target";

const PREFIX = "ul-omo-webui:preview-history:";
const DEDUPE_KEY = "ul-omo-webui:session-paths-dedupe";
const TEXT_ONLY_KEY = "ul-omo-webui:session-paths-text-only";
const PREVIEW_TEXT_ONLY_KEY = "ul-omo-webui:quick-preview-text-only";

export interface SessionPreviewHistory {
  last: QuickPreviewItem | null;
}

interface PreviewHistoryState {
  bySession: Record<string, SessionPreviewHistory>;
  /** 记一次“看过”：更新最后一条 */
  record: (sessionId: string, item: QuickPreviewItem) => void;
  /** 右栏列表的“去重 / 只看正文”两个偏好（本地记忆） */
  dedupe: boolean;
  textOnly: boolean;
  setDedupe: (value: boolean) => void;
  setTextOnly: (value: boolean) => void;
  /** 预览框自己的“只看正文”（与右栏开关独立：只管从消息列表打开的预览框里的左右切换） */
  previewTextOnly: boolean;
  setPreviewTextOnly: (value: boolean) => void;
}

/** 本地记录的形状校验（旧数据 / 手改过的坏值一律丢，不让一条坏记录拖垮列表） */
function isItem(value: unknown): value is QuickPreviewItem {
  if (value === null || typeof value !== "object") return false;
  const it = value as Partial<QuickPreviewItem>;
  const target = it.target as Partial<FileTarget> | undefined;
  return Boolean(target && (target.kind === "project" || target.kind === "absolute") && typeof target.path === "string" && typeof it.display === "string");
}

function readAll(): Record<string, SessionPreviewHistory> {
  const out: Record<string, SessionPreviewHistory> = {};
  let count = 0;
  try {
    count = localStorage.length;
  } catch {
    return out;
  }
  for (let i = 0; i < count; i += 1) {
    // 逐条容错：一条坏记录只丢它自己，不拖垮其他会话的回读
    try {
      const key = localStorage.key(i);
      if (key === null || !key.startsWith(PREFIX)) continue;
      const raw = localStorage.getItem(key);
      if (raw === null) continue;
      const parsed = JSON.parse(raw) as Partial<SessionPreviewHistory> | null;
      if (parsed === null || typeof parsed !== "object") continue;
      out[key.slice(PREFIX.length)] = { last: isItem(parsed.last) ? parsed.last : null };
    } catch {
      // 坏 JSON / 存储读取失败：跳过这一条
    }
  }
  return out;
}

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
    return raw === null ? fallback : raw === "1";
  } catch {
    return fallback;
  }
}

function writeFlag(key: string, value: boolean): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value ? "1" : "0");
  } catch {
    // 存储不可用：仅本次有效
  }
}

function persist(sessionId: string, history: SessionPreviewHistory): void {
  try {
    localStorage.setItem(PREFIX + sessionId, JSON.stringify(history));
  } catch {
    // 隐私模式等存储不可用：仅本次有效
  }
}

export const usePreviewHistoryStore = create<PreviewHistoryState>((set) => ({
  bySession: typeof localStorage !== "undefined" ? readAll() : {},
  dedupe: readFlag(DEDUPE_KEY, true),
  textOnly: readFlag(TEXT_ONLY_KEY, false),
  previewTextOnly: readFlag(PREVIEW_TEXT_ONLY_KEY, false),
  setDedupe: (value) => {
    writeFlag(DEDUPE_KEY, value);
    set({ dedupe: value });
  },
  setTextOnly: (value) => {
    writeFlag(TEXT_ONLY_KEY, value);
    set({ textOnly: value });
  },
  setPreviewTextOnly: (value) => {
    writeFlag(PREVIEW_TEXT_ONLY_KEY, value);
    set({ previewTextOnly: value });
  },
  record: (sessionId, item) =>
    set((s) => {
      const next: SessionPreviewHistory = { last: item };
      persist(sessionId, next);
      return { bySession: { ...s.bySession, [sessionId]: next } };
    }),
}));

/** 链接渲染用：这个目标是不是该会话里最后看过的那一个（订阅变化，换了一条高亮就跟着挪） */
export function useViewedPath(sessionId: string | null, target: FileTarget | null): boolean {
  const key = target === null ? null : targetKeyOf(target);
  return usePreviewHistoryStore((s) => {
    if (sessionId === null || key === null) return false;
    const last = s.bySession[sessionId]?.last;
    return last !== null && last !== undefined && targetKeyOf(last.target) === key;
  });
}
