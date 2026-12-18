// 草稿钩子（todo 21）：输入防抖 1s PUT /api/sessions/:id/draft；会话打开时 GET 回填；
// 保存失败写 localStorage 兜底（输入不丢），恢复优先服务端草稿、失败用本地。
// 竞态防护：回填仅在「输入框为空或非焦点」时进行——用户已经开始打字的内容
// 永不被异步到达的服务端草稿覆盖（canRestoreRef 由组件按最新状态判定）。
// 收紧（task-10 attempt-7 侧发现 2）：「非焦点」支路会放行失焦后到达的迟到回填
// （QA 实录：编辑位导航 15s 冷启后 editorText 回填把用户已打草稿覆盖回旧交本），
// 回填再叠「空或用户未动过」门（userTouched：上次回填/清空后的任何 update 写入
// 均视为用户内容，迟到回填一律不覆盖）。
// 回填时机（session-branching todo 8 起）：①会话打开/切换重挂载 ②uiStore.draftRefill
// 信号（编辑重发/从此此处分支 putDraft 落库后触发重拉，单一回填源纪律 F20）。
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { api } from "@/lib/api";
import { useUiStore } from "@/stores/ui";
import {
  DRAFT_DEBOUNCE_MS,
  clearLocalDraft,
  readLocalDraft,
  resolveDraftSource,
  writeLocalDraft,
} from "./composer-logic";

export function useDraft(sessionId: string, canRestoreRef: RefObject<() => boolean>) {
  const [text, setText] = useState("");
  /** 组件事件（keydown 等）需要同步读最新文本，绕开 setState 闭包过期 */
  const textRef = useRef("");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 是否有未落库的修改（成功落库/清空后复位；卸载 flush 只在 dirty 时发 PUT） */
  const dirtyRef = useRef(false);
  /** 用户未动过标记（侧发现 2）：上次回填落地/清空后的任何 update 写入置位——迟到
   *  回填（编辑位导航冷启后到达的 editorText）对非空且已动过的输入一律不覆盖 */
  const userTouchedRef = useRef(false);

  const save = useCallback(
    async (content: string) => {
      try {
        await api.putDraft(sessionId, content);
        // 服务端已接住：本地兜底不再需要（保持「本地兜底 = 仅服务端保存失败期间存在」）
        clearLocalDraft(sessionId);
      } catch {
        // 保存失败输入不丢：localStorage 兜底，下次打开会话优先服务端、失败用本地
        writeLocalDraft(sessionId, content);
      } finally {
        dirtyRef.current = false;
      }
    },
    [sessionId],
  );

  const scheduleSave = useCallback(
    (content: string) => {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => void save(content), DRAFT_DEBOUNCE_MS);
    },
    [save],
  );

  /** 输入入口：更新状态 + 标脏 + 防抖落库；ifEmpty（2026-11-27）：仅输入框为空时写入
   *  （启动期排队失败退回原文，不覆盖用户新打的内容） */
  const update = useCallback(
    (content: string, opts?: { ifEmpty?: boolean }) => {
      if (opts?.ifEmpty && textRef.current.trim() !== "") return;
      textRef.current = content;
      userTouchedRef.current = true; // 侧发现 2：用户内容写入即钉住，迟到回填不覆盖
      dirtyRef.current = true;
      setText(content);
      scheduleSave(content);
    },
    [scheduleSave],
  );

  // 恢复（会话打开/切换/刷新后重挂载时执行一次 + todo 8 回填信号触发）：服务端优先，
  // 失败用本地。回填受 canRestoreRef 竞态防护约束（见文件头注释）。
  const restore = useCallback(async () => {
    const local = readLocalDraft(sessionId);
    const apply = (content: string, sync: boolean) => {
      if (!content) return;
      // 竞态防护：仅输入框为空或非焦点时回填，绝不覆盖用户正在输入的内容
      if (!canRestoreRef.current()) return;
      // 侧发现 2 空才回填收紧：非空且用户动过（上次回填/清空后有 update 写入）时迟
      // 到回填不覆盖——「非焦点」支路挡不住失焦后到达的迟到回填（QA 实录覆盖已打
      // 草稿）；空或未动过照常回填（首开恢复/编辑重发常规链不受影响）
      if (textRef.current.length > 0 && userTouchedRef.current) return;
      textRef.current = content;
      setText(content);
      userTouchedRef.current = false; // 本次回填成为新基准：其后用户写入才算「动过」
      if (sync) scheduleSave(content); // 本地兜底内容异步补同步到服务端
    };
    try {
      const res = await api.getDraft(sessionId);
      const resolved = resolveDraftSource(res.draft, local);
      // 本地兜底胜出（较新）时该内容尚未落服务端，恢复即补同步
      apply(resolved.content, resolved.source === "local");
    } catch {
      const localContent = local?.content ?? "";
      apply(localContent, Boolean(localContent)); // 服务端不可达 → 全靠本地兜底，恢复即补同步
    }
    // canRestoreRef 是 ref，不进依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, scheduleSave]);

  useEffect(() => {
    void restore();
  }, [restore]);

  // 输入框有字标记（2026-12-18 撤回回填前置）：树/页签点自己消息走 select 回填前先查此标记，
  // 非空则不写服务端草稿（现守卫只保可见输入，草稿已被覆盖会让刷新/他端恢复错文本）
  useEffect(() => {
    useUiStore.getState().setComposerHasText(sessionId, text.trim().length > 0);
  }, [sessionId, text]);

  // 回填信号（session-branching todo 8）：编辑重发/从此此处分支 putDraft 落库后
  // uiStore.draftRefill bump——本输入框按 sessionId 命中重拉服务端草稿回填。
  // 单一回填源纪律（F20）：信号只触发重拉，文本永远来自服务端草稿；canRestoreRef
  // 空才回填守卫同款生效（用户正在输入时不覆盖，草稿留在服务端下次打开可恢复）。
  useEffect(() => {
    const unsub = useUiStore.subscribe((s, prev) => {
      const cur = s.draftRefill;
      if (cur?.sessionId !== sessionId) return;
      if (cur.seq === prev.draftRefill?.seq) return;
      void restore();
    });
    return unsub;
  }, [sessionId, restore]);

  // 卸载（切会话）兜底 flush：未落库的修改立即直发，失败落 localStorage
  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      if (!dirtyRef.current) return;
      const pending = textRef.current;
      void api
        .putDraft(sessionId, pending)
        .then(() => clearLocalDraft(sessionId))
        .catch(() => writeLocalDraft(sessionId, pending));
    },
    [sessionId],
  );

  /** 发送成功后清空：组件状态、防抖定时、服务端草稿（空内容）与本地兜底一并清 */
  const clear = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    dirtyRef.current = false;
    userTouchedRef.current = false; // 发送清空即新基准（后续回填按空门放行）
    textRef.current = "";
    setText("");
    clearLocalDraft(sessionId);
    void api.putDraft(sessionId, "").catch(() => {});
  }, [sessionId]);

  return { text, textRef, update, clear };
}
