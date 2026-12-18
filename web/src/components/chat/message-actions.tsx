// 消息级操作菜单（todo 25 → session-branching todo 8/todo 9）：复制 markdown 原文 /
// 重试（treeNavigation=true 走 navigate+prompt 原会话路径，false 保留 fork 降级
// IS-8）/「从此此处分支」「编辑重发」（user 条目 + treeNavigation 门控，IS-4/IS-5）/
// assistant 侧「编辑回复」（editResend 能力位 true：edit+continue+刷新链，IS-6 主路径）
// 或降级「复制到新会话续跑」（能力位 false：fork at 含该回复另起会话，功能不砍）。
// 动作体在 message-actions-data（依赖注入，测试免 mock）；编辑回填单一源纪律
// （F20）：文本只走 api.putDraft 服务端草稿 + uiStore.draftRefill 信号触发输入框
// 重拉，putDraft 之后绝无内存 handoff（composerInject 通道不复用）。assistant 编辑
// 文本经 AssistantEditDialog 采集（CLI 编辑器同构），确认后两段链一次性走完。
// 2026-12-01：「从此处分支」不再回填原文（与编辑重发区分）；assistant 侧新增「从这里
// 继续」（resume 该条）；切换锁下的分支类项置灰但可点，点击由 store 前置门按原因出提示。
import { useMemo, useState } from "react";
import { Copy, GitBranch, Loader2, MoreVertical, PencilLine, RotateCcw, Split } from "lucide-react";
import { api } from "@/lib/api";
import type { WireMessage } from "@/lib/api";
import { capabilities } from "@/lib/capabilities";
import { copyText } from "@/lib/clipboard";
import { useMessagesStore } from "@/stores/messages";
import { useSessionsStore } from "@/stores/sessions";
import { useUiStore } from "@/stores/ui";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n/i18n";
import { apiErrorMessage } from "@/i18n/errors";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  entryRole,
  findForkTargetEntry,
  messageMenuItems,
  messageRawText,
  runBranchFromHere,
  runContinueFromHere,
  runCopyContinueNewSession,
  runEditReply,
  runEditResend,
  runRetry,
  type MessageActionDeps,
} from "./message-actions-data";
import { AssistantEditDialog } from "./assistant-edit-dialog";

export function MessageActions({
  sessionId,
  entryId,
  align = "start",
  switchDisabled,
}: {
  sessionId: string;
  entryId: string;
  align?: "start" | "end";
  /** 流式/运行/等待中锁定（todo 9 复用既有口径：chat-view branchSwitchLocked 下传）
   *  ——assistant 编辑/降级项菜单级禁用，与 store 侧前置门双层兑底 */
  switchDisabled?: boolean;
}) {
  const showToast = useUiStore((s) => s.showToast);
  const [busy, setBusy] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const entry = useMessagesStore((s) => {
    const entries = s.bySession[sessionId]?.entries;
    return entries?.find((e) => e.id === entryId) ?? null;
  });
  // 本地叶指针（F13 CAS）：edit_assistant_message 的 expectedLeafId 透传源
  const leafId = useMessagesStore((s) => s.bySession[sessionId]?.leafId ?? null);
  const t = useT();
  const role = entryRole(entry ?? undefined);
  // fork 目标与重发原文：本条为 user 取自身，assistant 就近向前取 user 条目
  const forkTarget = useMemo(() => {
    if (!entry || !role) return null;
    const entries = useMessagesStore.getState().bySession[sessionId]?.entries ?? [];
    const target = findForkTargetEntry(entries, entryId, role);
    if (!target?.id) return null;
    return { id: target.id, text: messageRawText(target.message as WireMessage) };
  }, [entry, role, sessionId, entryId]);

  if (!entry || (role !== "user" && role !== "assistant")) return null;

  const menuItems = messageMenuItems({
    role,
    treeNavigation: capabilities.treeNavigation,
    editResend: capabilities.editResend,
  });
  // 切换锁（2026-12-01 用户反馈「切换像不能用」）：被锁的分支类菜单项置灰但仍可点——
  // 点击进 store 前置门，按真实原因出轻提示（流式/回合在途/上次切换未落地），
  // 不做无声的死项；busy（动作在途）与目标缺席仍是真禁用
  const locked = switchDisabled === true;
  const lockedProps = locked ? { "aria-disabled": true, className: "opacity-50" } : {};

  // 真实依赖装配（chat-view onSwitchSibling 同款注入先例；动作体见 message-actions-data）
  const deps = (): MessageActionDeps => ({
    // A2 诊断：菜单动作一律标 menu（四个动作都从三点菜单发起，动作体不传 surface）
    switchLeaf: (sid, eid, d, intent, surface) =>
      useMessagesStore.getState().switchLeaf(sid, eid, d, intent, surface ?? "menu"),
    navigate: (body) => api.navigate(sessionId, body),
    fetchWindow: (o) => api.listMessages(sessionId, o),
    putDraft: (sid, content) => api.putDraft(sid, content),
    bumpDraftRefill: (sid) => useUiStore.getState().bumpDraftRefill(sid),
    prompt: (sid, body) => api.prompt(sid, body),
    forkSession: (sid, body) => api.forkSession(sid, body),
    selectSession: (sid) => useSessionsStore.getState().select(sid),
    refreshSessions: () => void useSessionsStore.getState().refreshSessions(),
    pushError: (sid, message) => useMessagesStore.getState().pushError(sid, message),
    showToast: (text) => showToast(text),
    retryFailedMessage: (err) => apiErrorMessage(err, "chat.messageActions.retryFailed"),
    actionFailedMessage: (err, fallbackKey) => apiErrorMessage(err, fallbackKey),
    editAssistant: (sid, body) => api.editAssistantMessage(sid, body),
    continueFromLeaf: (sid, body) => api.continueFromLeaf(sid, body),
    refreshAfterContinue: (sid, d) => useMessagesStore.getState().refreshAfterContinue(sid, d),
    recalibrateAfterStale: (sid, d) => useMessagesStore.getState().recalibrateAfterStale(sid, d),
    texts: {
      branchNavigateFailed: t("chat.messageActions.branchNavigateFailed"),
      retryResent: t("chat.messageActions.retryResent"),
      retryBranchCreated: t("chat.messageActions.retryBranchCreated"),
      copyContinueCreated: t("chat.messageActions.copyContinueCreated"),
      editRefreshFailed: t("chat.messageActions.editRefreshFailed"),
      branchFromHereDone: t("chat.messageActions.branchFromHereDone"),
      continueFromHereDone: t("chat.messageActions.continueFromHereDone"),
    },
  });

  const onCopy = async () => {
    const ok = await copyText(messageRawText(entry.message as WireMessage));
    showToast(ok ? t("chat.messageActions.copied") : t("chat.messageActions.copyFailed"), ok ? undefined : "error");
  };

  // 从此此处分支（IS-5）：select 该 user 条目 → switchLeaf 编排，不自动发送
  const onBranchFromHere = async () => {
    if (!forkTarget || busy) return;
    setBusy(true);
    try {
      await runBranchFromHere(sessionId, forkTarget.id, deps());
    } finally {
      setBusy(false);
    }
  };

  // 编辑重发（IS-4）：select → putDraft 单源回填 → 用户改后经既有 prompt 长新分支
  const onEditResend = async () => {
    if (!forkTarget || busy) return;
    setBusy(true);
    try {
      await runEditResend(sessionId, forkTarget.id, forkTarget.text, deps());
    } finally {
      setBusy(false);
    }
  };

  // 从这里继续（2026-12-01，assistant 条目）：resume 该条 → 叶停在这条回复上，输入框不动
  const onContinueFromHere = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await runContinueFromHere(sessionId, entryId, deps());
    } finally {
      setBusy(false);
    }
  };

  // 重试（IS-8 双路径）：treeNavigation=true 原会话 navigate+prompt；false fork 降级
  const onRetry = async () => {
    if (!forkTarget || busy) return;
    setBusy(true);
    try {
      await runRetry(sessionId, forkTarget.id, forkTarget.text, capabilities.treeNavigation, deps());
    } finally {
      setBusy(false);
    }
  };

  // 编辑回复（IS-6 主路径，todo 9）：对话框采集编辑文本（菜单只开窗不动作，
  // 流式锁定时入口禁用）；确认后 edit→continue→刷新两段链一次性走完，
  // expectedLeafId=本地叶指针透传（F13）
  const onEditReplyConfirm = async (text: string) => {
    if (!entry || busy) return;
    setEditOpen(false);
    setBusy(true);
    try {
      await runEditReply(sessionId, entryId, text, leafId ?? undefined, deps());
    } finally {
      setBusy(false);
    }
  };

  // 复制到新会话续跑（IS-6 降级路径）：fork at 含该回复另起会话，不自动发送
  const onCopyContinue = async () => {
    if (!entry || busy) return;
    setBusy(true);
    try {
      await runCopyContinueNewSession(sessionId, entryId, deps());
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {/* todo 26 走查修复：手机无 hover，opacity-0 使消息操作不可达——lg 以下常显；触控 44px */}
        <Button
          variant="ghost"
          size="icon"
          className="size-11 shrink-0 text-muted-foreground opacity-100 transition-opacity data-[state=open]:opacity-100 lg:size-5 lg:opacity-0 lg:group-hover:opacity-100"
          aria-label={t("chat.messageActions.menuLabel")}
        >
          {busy ? <Loader2 className="size-3.5 animate-spin" /> : <MoreVertical className="size-3.5" />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="w-48">
        <DropdownMenuItem data-testid="message-action-copy" onSelect={() => void onCopy()}>
          <Copy className="mr-2 size-4" />
          {t("chat.messageActions.copy")}
        </DropdownMenuItem>
        {menuItems.includes("branchFromHere") && (
          <DropdownMenuItem
            data-testid="message-action-branch-from-here"
            disabled={busy || !forkTarget}
            {...lockedProps}
            onSelect={() => void onBranchFromHere()}
          >
            <GitBranch className="mr-2 size-4" />
            {t("chat.messageActions.branchFromHere")}
          </DropdownMenuItem>
        )}
        {menuItems.includes("editResend") && (
          <DropdownMenuItem
            data-testid="message-action-edit-resend"
            disabled={busy || !forkTarget}
            {...lockedProps}
            onSelect={() => void onEditResend()}
          >
            <PencilLine className="mr-2 size-4" />
            {t("chat.messageActions.editResend")}
          </DropdownMenuItem>
        )}
        {menuItems.includes("continueFromHere") && (
          <DropdownMenuItem
            data-testid="message-action-continue-from-here"
            disabled={busy}
            {...lockedProps}
            onSelect={() => void onContinueFromHere()}
          >
            <GitBranch className="mr-2 size-4" />
            {t("chat.messageActions.continueFromHere")}
          </DropdownMenuItem>
        )}
        {menuItems.includes("editReply") && (
          <DropdownMenuItem
            data-testid="message-action-edit-reply"
            disabled={busy || switchDisabled === true}
            onSelect={() => {
              if (busy || switchDisabled === true) return;
              setEditOpen(true);
            }}
          >
            <PencilLine className="mr-2 size-4" />
            {t("chat.messageActions.editReply")}
          </DropdownMenuItem>
        )}
        {menuItems.includes("copyContinue") && (
          <DropdownMenuItem
            data-testid="message-action-copy-continue"
            disabled={busy || switchDisabled === true}
            onSelect={() => {
              if (busy || switchDisabled === true) return;
              void onCopyContinue();
            }}
          >
            <Split className="mr-2 size-4" />
            {t("chat.messageActions.copyContinue")}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          data-testid="message-action-retry"
          disabled={busy || !forkTarget}
          // treeNavigation=true 时重试走 navigate(select)+prompt 原会话链，同受切换锁；
          // fork 降级路径不导航，不置灰
          {...(capabilities.treeNavigation ? lockedProps : {})}
          onSelect={() => void onRetry()}
        >
          <RotateCcw className="mr-2 size-4" />
          {t("chat.messageActions.retry")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <AssistantEditDialog
      open={editOpen}
      onOpenChange={setEditOpen}
      initialText={messageRawText(entry.message as WireMessage)}
      locked={switchDisabled === true}
      onConfirm={(text) => void onEditReplyConfirm(text)}
    />
    </>
  );
}
