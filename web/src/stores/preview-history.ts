// 预览历史（2026-12-19）：按会话记“最后看过的那条”与“看过的路径集合”，浏览器本地持久化
// （ul-omo-webui:preview-history:<sessionId>），刷新不丢、换会话互不影响；另持有三个本地偏好：右栏列表的
// “去重 / 只看正文”（管右栏列表范围，从右栏点开预览框时带的范围）、预览框自己的“只看正文”（管预览框里的
// 左右切换，与右栏开关独立）。
// 写入点唯一：快速预览框打开与左右切换时（PreviewModal effect），预览请求带 context（sessionId）才算——
// 笔记附件等非会话来源不记；文件面板里的预览不算（那是另一套选中状态，混进来“上次看到”含义就乱了）。
// 读取方：右栏路径列表顶部“上次看到”一行（一点回到那一条）、聊天链接与工具卡片路径的“看过”底色。
import { create } from "zustand";
import { targetKeyOf, type FileTarget, type QuickPreviewItem } from "@/lib/file-target";

const PREFIX = "ul-omo-webui:preview-history:";
/** 看过集合上限（最近在前） */
const VIEWED_LIMIT = 200;

export interface SessionPreviewHistory {
  last: QuickPreviewItem | null;
  /** 看过的路径身份（targetKeyOf），最近在前，有上限 */
  viewed: string[];
}

interface PreviewHistoryState {
  bySession: Record<string, SessionPreviewHistory>;
  /** 记一次“看过”：更新最后一条，并把该路径提到看过集合最前 */
  record: (sessionId: string, item: QuickPreviewItem) => void;
  /** 右栏列表的“去重 / 只看正文”两个偏好（本地记忆） */
  dedupe: boolean;
  textOnly: boolean;
  setDedupe: (value: boolean) => void;
  setTextOnly: (value: boolean) => void;
  /** 预览框自己的“只看正文”（2026-12-19，与右栏开关独立：预览框里的只管预览框里的左右切换） */
  previewTextOnly: boolean;
  setPreviewTextOnly: (value: boolean) => void;
}

const DEDUPE_KEY = "ul-omo-webui:session-paths-dedupe";
const TEXT_ONLY_KEY = "ul-omo-webui:session-paths-text-only";
const PREVIEW_TEXT_ONLY_KEY = "ul-omo-webui:quick-preview-text-only";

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

/** 本地记录的形状校验（旧数据 / 手改过的坏值一律丢，不让一条坏记录拖垮列表） */
function isItem(value: unknown): value is QuickPreviewItem {
  if (value === null || typeof value !== "object") return false;
  const it = value as Partial<QuickPreviewItem>;
  const target = it.target as Partial<FileTarget> | undefined;
  return Boolean(target && (target.kind === "project" || target.kind === "absolute") && typeof target.path === "string" && typeof it.display === "string");
}

function empty(): SessionPreviewHistory {
  return { last: null, viewed: [] };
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
    // 逐条客错：一条坏记录只丢它自己，不拖垮其他会话的回读
    try {
      const key = localStorage.key(i);
      if (key === null || !key.startsWith(PREFIX)) continue;
      const raw = localStorage.getItem(key);
      if (raw === null) continue;
      const parsed = JSON.parse(raw) as Partial<SessionPreviewHistory> | null;
      if (parsed === null || typeof parsed !== "object") continue;
      out[key.slice(PREFIX.length)] = {
        last: isItem(parsed.last) ? parsed.last : null,
        viewed: Array.isArray(parsed.viewed) ? parsed.viewed.filter((k): k is string => typeof k === "string") : [],
      };
    } catch {
      // 坏 JSON / 存储读取失败：跳过这一条
    }
  }
  return out;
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
  setDedupe: (value) => {
    writeFlag(DEDUPE_KEY, value);
    set({ dedupe: value });
  },
  setTextOnly: (value) => {
    writeFlag(TEXT_ONLY_KEY, value);
    set({ textOnly: value });
  },
  previewTextOnly: readFlag(PREVIEW_TEXT_ONLY_KEY, false),
  setPreviewTextOnly: (value) => {
    writeFlag(PREVIEW_TEXT_ONLY_KEY, value);
    set({ previewTextOnly: value });
  },
  record: (sessionId, item) =>
    set((s) => {
      const prev = s.bySession[sessionId] ?? empty();
      const key = targetKeyOf(item.target);
      const next: SessionPreviewHistory = { last: item, viewed: [key, ...prev.viewed.filter((k) => k !== key)].slice(0, VIEWED_LIMIT) };
      persist(sessionId, next);
      return { bySession: { ...s.bySession, [sessionId]: next } };
    }),
}));

/** 链接渲染用：这个目标在该会话里是否看过（订阅变化，看过即重渲染出底色） */
export function useViewedPath(sessionId: string | null, target: FileTarget | null): boolean {
  const key = target === null ? null : targetKeyOf(target);
  return usePreviewHistoryStore((s) => sessionId !== null && key !== null && (s.bySession[sessionId]?.viewed.includes(key) ?? false));
}
