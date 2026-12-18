// 右栏「分支」页签面板（分支体验第三批 T2，2026-12-18）：会话树常驻可见、点任意行切到
// 该轮（走 lib/branch-switch 共享入口）、页签保持打开。数据源 = messages store 的树缓存
// （T3a loadTree 在途共享；切叶落地 / 压缩结束 / 回合结束三处自动失效后本面板重拉）。
// 列表复用 session-tree-list 的 panel 变体（缩进封顶 3 级，适配 320–384px 栏宽）。
import { useEffect, useState } from "react";
import { api } from "@/lib/api";
import { useT } from "@/i18n/i18n";
import { useMessagesStore } from "@/stores/messages";
import { switchSibling } from "@/lib/branch-switch";
import { SessionTreeList, type SessionTreeListState } from "@/components/chat/session-tree-list";

export function RailBranchesPanel({ sessionId }: { sessionId: string | null }) {
  const t = useT();
  const payload = useMessagesStore((s) => (sessionId ? s.treeBySession[sessionId] : undefined));
  // 三态派生：缓存命中=done；上次取数失败=error；否则 loading（渲染期派生，effect 内只起请求）
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!sessionId || useMessagesStore.getState().treeBySession[sessionId]) return;
    let cancelled = false;
    useMessagesStore
      .getState()
      .loadTree(sessionId, { fetchTree: (id) => api.getSessionTree(id) })
      .then(
        () => {
          if (!cancelled) setFailed(false);
        },
        () => {
          if (!cancelled) setFailed(true);
        },
      );
    return () => {
      cancelled = true;
    };
  }, [sessionId, payload, attempt]);
  const state: SessionTreeListState = payload ? "done" : failed ? "error" : "loading";
  if (!sessionId) {
    return <div className="p-4 text-sm text-muted-foreground">{t("chat.tree.empty")}</div>;
  }
  if (state === "error") {
    return (
      <div className="flex flex-col items-start gap-2 p-4 text-sm text-muted-foreground">
        <span>{t("chat.tree.loadFailed")}</span>
        <button
          type="button"
          data-testid="rail-branches-retry"
          onClick={() => {
            useMessagesStore.getState().invalidateTree(sessionId);
            setFailed(false);
            setAttempt((n) => n + 1);
          }}
          className="rounded-md border px-2 py-1 text-xs text-foreground hover:bg-muted"
        >
          {t("chat.tree.retry")}
        </button>
      </div>
    );
  }
  return (
    <SessionTreeList
      payload={payload ?? null}
      state={state}
      variant="panel"
      onPick={(node) => {
        // 意图随角色（R1，2026-12-18）：自己发的消息 select 撤回回填，AI 回复 resume 看分支
        void switchSibling(sessionId, node.id, "panel", undefined, {
          intent: node.role === "user" ? "select" : "resume",
        });
      }}
    />
  );
}
