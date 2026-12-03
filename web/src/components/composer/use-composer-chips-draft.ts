// 输入框 chip 草稿（2026-12-03）：把 composer-chips store 里本会话的就绪 chip 同步到服务端
// （PUT /api/sessions/:id/composer-chips，与文字草稿分开存——打字只写文字，chip 变化才写这里），
// 挂载时读回并合并进槽：刷新 / 换设备后未发送的图片、大段文本 chip、文件 chip 原位恢复。
// - 只同步就绪态：上传中的文件 chip / 大段文本 chip 不入快照（原始 File 过不了刷新，不续传）。
// - 回填去重：路径已在本会话槽内的大段文本 / 文件 chip、data 已在槽内的图片不重复入列
//   （切会话重挂时槽里本来就有，不能翻倍）；回填条目重新发号（计数器刷新归零，防 key 撞车）。
// - 挂载对账：读回后本会话槽与服务端快照内容不一致（如在途上传在卸载期间落定、服务端无记录）
//   立即整份写入，服务端记录不滞后。
// - 回填 / 保存失败均静默：内存态照常可用，下次变更再试（图片与路径不适合 localStorage 兜底）。
import { useCallback, useEffect, useRef } from "react";
import { api, type ComposerChipsSnapshot } from "@/lib/api";
import { DRAFT_DEBOUNCE_MS, nextFileChipId, nextImageId, nextPasteChipId } from "./composer-logic";
import { useComposerChipsStore } from "@/stores/composer-chips";

/** 本会话槽里可持久化的部分（就绪态三类；id 原样，仅为前端列表 key） */
export function snapshotComposerChips(sessionId: string): ComposerChipsSnapshot {
  const slot = useComposerChipsStore.getState().slot(sessionId);
  return {
    images: slot.images.map(({ id, data, mimeType }) => ({ id, data, mimeType })),
    attachments: slot.attachments
      .filter((a) => a.stage === "ready" && a.path !== "")
      .map(({ id, name, path, content, bytes }) => ({ id, name, path, content, bytes })),
    fileChips: slot.fileChips
      .filter((f) => f.stage === "ready" && f.path !== "")
      .map(({ id, name, bytes, path }) => ({ id, name, bytes, path })),
  };
}

/** 内容等价（忽略 id 与 updatedAt）：图片按 data、文件类按路径的多重集相等 */
export function sameComposerChips(a: ComposerChipsSnapshot, b: ComposerChipsSnapshot): boolean {
  const bag = (xs: string[]) => {
    const m = new Map<string, number>();
    for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
    return m;
  };
  const eq = (xs: string[], ys: string[]) => {
    const bx = bag(xs);
    const by = bag(ys);
    if (bx.size !== by.size) return false;
    for (const [k, n] of bx) if (by.get(k) !== n) return false;
    return true;
  };
  return (
    eq(a.images.map((i) => i.data), b.images.map((i) => i.data)) &&
    eq(a.attachments.map((x) => x.path), b.attachments.map((x) => x.path)) &&
    eq(a.fileChips.map((x) => x.path), b.fileChips.map((x) => x.path))
  );
}

/** 把服务端快照合并进本会话的槽：按路径 / 图片 data 去重，回填条目重新发号。
 * 返回是否有条目入列（无则不触碰槽）。 */
export function mergeRestoredComposerChips(sessionId: string, snapshot: ComposerChipsSnapshot): boolean {
  const store = useComposerChipsStore.getState();
  const slot = store.slot(sessionId);
  const paths = new Set([...slot.attachments.map((a) => a.path), ...slot.fileChips.map((f) => f.path)]);
  const datas = new Set(slot.images.map((i) => i.data));
  const images = snapshot.images.filter((i) => !datas.has(i.data)).map((i) => ({ ...i, id: nextImageId() }));
  const attachments = snapshot.attachments
    .filter((a) => !paths.has(a.path))
    .map((a) => ({ id: nextPasteChipId(), name: a.name, path: a.path, content: a.content, bytes: a.bytes, stage: "ready" as const }));
  const fileChips = snapshot.fileChips
    .filter((f) => !paths.has(f.path))
    .map((f) => ({ id: nextFileChipId(), name: f.name, bytes: f.bytes, path: f.path, stage: "ready" as const, error: "" }));
  if (images.length === 0 && attachments.length === 0 && fileChips.length === 0) return false;
  store.patch(sessionId, {
    images: [...slot.images, ...images],
    attachments: [...slot.attachments, ...attachments],
    fileChips: [...slot.fileChips, ...fileChips],
  });
  return true;
}

const hasAny = (s: ComposerChipsSnapshot): boolean => s.images.length > 0 || s.attachments.length > 0 || s.fileChips.length > 0;

export function useComposerChipsDraft(sessionId: string): void {
  const lastSavedRef = useRef<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const save = useCallback(
    async (force = false) => {
      timerRef.current = null;
      const snapshot = snapshotComposerChips(sessionId);
      const serialized = JSON.stringify(snapshot);
      if (!force && serialized === lastSavedRef.current) return;
      try {
        await api.putComposerChips(sessionId, snapshot);
        lastSavedRef.current = serialized;
      } catch {
        // 保存失败静默：内存态照常可用，下次变更再试
      }
    },
    [sessionId],
  );

  // 挂载读回（与文字草稿同口径：服务端是唯一存储；无记录 / 不可达 → 不恢复），随后对账：
  // 与服务端内容一致 → 记为已保存（回填触发的槽变更不回写）；不一致（在途上传在卸载期间
  // 落定、服务端无记录、服务端已过滤死链）→ 立即整份写入
  useEffect(() => {
    let cancelled = false;
    void api
      .getComposerChips(sessionId)
      .then((res) => {
        if (cancelled) return;
        if (res.chips) mergeRestoredComposerChips(sessionId, res.chips);
        const current = snapshotComposerChips(sessionId);
        if (res.chips && sameComposerChips(current, res.chips)) {
          lastSavedRef.current = JSON.stringify(current);
          return;
        }
        // 服务端无记录且本地也空：不写（避免每开一个会话就落一条空记录）
        if (res.chips || hasAny(current)) void save(true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sessionId, save]);

  // 槽变更 → 防抖整份写入（就绪态快照）；卸载 flush 在途变更
  useEffect(() => {
    const schedule = () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => void save(), DRAFT_DEBOUNCE_MS);
    };
    const unsub = useComposerChipsStore.subscribe((s, prev) => {
      if (s.bySession[sessionId] !== prev.bySession[sessionId]) schedule();
    });
    return () => {
      unsub();
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        void save();
      }
    };
  }, [sessionId, save]);
}
