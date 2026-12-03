// 输入框 chip 槽（2026-12-03）：图片 / 大段文本 / 文件三类 chip 与原始 File 按会话 id
// 分槽常驻内存。此前它们是 Composer 组件的 useState，而 ChatView 以 key={sessionId}
// 整体重挂会话子树，切会话即丢——上传在途时后台 POST 完成，结果也只能写回已销毁的
// 组件（文件成孤儿，48h 清扫）。
// 口径：组件只读写自己会话的槽；异步回写按发起时捕获的 sessionId 入槽，人在哪个会话
// 无关。仅内存（File 与 base64 不做持久化），刷新即丢与此前一致；发送成功 / 会话删除
// 整槽清空；临时会话 id 换成持久 id 时整槽随迁（adoptDurableId，与 messages 域同名）。
import { create } from "zustand";
import type { FileChip, ImageAttachment, PasteChip } from "@/components/composer/composer-logic";

export interface ComposerChipSlot {
  images: ImageAttachment[];
  attachments: PasteChip[];
  fileChips: FileChip[];
  /** 原始 File：失败重试重新 POST 用；键为 fileChips 条目 id */
  fileSources: Map<string, File>;
}

const EMPTY_SLOT: ComposerChipSlot = { images: [], attachments: [], fileChips: [], fileSources: new Map() };
/** 组件订阅槽缺失时的稳定空槽（避免每次渲染新数组触发重渲染） */
export const EMPTY_COMPOSER_CHIP_SLOT = EMPTY_SLOT;

interface ComposerChipsState {
  bySession: Record<string, ComposerChipSlot>;
  /** 读槽：缺失返回共享空槽（只读；写入走 patch / setFileSource） */
  slot(sessionId: string): ComposerChipSlot;
  /** 浅合并改槽（未给字段原样；Map 类字段由调用方给新实例）；槽缺失即建 */
  patch(sessionId: string, patch: Partial<ComposerChipSlot>): void;
  /** 整槽清空并移除 */
  clear(sessionId: string): void;
  setFileSource(sessionId: string, chipId: string, file: File): void;
  deleteFileSource(sessionId: string, chipId: string): void;
  /** 临时会话 id → 持久 id：槽随迁（旧键删除；新键已有槽时不覆盖） */
  adoptDurableId(oldId: string, newId: string): void;
}

export const useComposerChipsStore = create<ComposerChipsState>()((set, get) => ({
  bySession: {},

  slot: (sessionId) => get().bySession[sessionId] ?? EMPTY_SLOT,

  patch: (sessionId, patch) =>
    set((s) => ({
      bySession: { ...s.bySession, [sessionId]: { ...(s.bySession[sessionId] ?? EMPTY_SLOT), ...patch } },
    })),

  clear: (sessionId) =>
    set((s) => {
      if (!(sessionId in s.bySession)) return s;
      const bySession = { ...s.bySession };
      delete bySession[sessionId];
      return { bySession };
    }),

  setFileSource: (sessionId, chipId, file) =>
    set((s) => {
      const prev = s.bySession[sessionId] ?? EMPTY_SLOT;
      const fileSources = new Map(prev.fileSources);
      fileSources.set(chipId, file);
      return { bySession: { ...s.bySession, [sessionId]: { ...prev, fileSources } } };
    }),

  deleteFileSource: (sessionId, chipId) =>
    set((s) => {
      const prev = s.bySession[sessionId];
      if (!prev || !prev.fileSources.has(chipId)) return s;
      const fileSources = new Map(prev.fileSources);
      fileSources.delete(chipId);
      return { bySession: { ...s.bySession, [sessionId]: { ...prev, fileSources } } };
    }),

  adoptDurableId: (oldId, newId) =>
    set((s) => {
      if (oldId === newId || !(oldId in s.bySession) || newId in s.bySession) return s;
      const bySession = { ...s.bySession };
      bySession[newId] = bySession[oldId];
      delete bySession[oldId];
      return { bySession };
    }),
}));
