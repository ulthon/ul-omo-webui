// 提问记录卡（2026-11-28）：ask_user_question 工具条目的只读回看卡，替代该工具的通用
// ToolCard（parts.tsx 分支）。数据从会话落盘条目派生（question-history-data），刷新与翻
// 历史都在；题目、选项、所选、自定义文本与补充说明沿用交互卡视觉（不可交互）。
// 让位规则：提问仍在 questions store 待答队列（交互卡在流内锚点渲染）、或尚未落定（无
// 工具结果且消息仍在流式 / 瞬态摘要行已在报"提问已回答"）时不渲染，避免与交互卡、摘要
// 行重复；工具结果条目到达后摘要行由 mergeQuestionCards 过滤、本卡接管。
import { useMemo, useState } from "react";
import { Check, ChevronDown, CircleHelp } from "lucide-react";
import { useT, type MessageKey } from "@/i18n/i18n";
import { useMessagesStore } from "@/stores/messages";
import { useQuestionsStore } from "@/stores/questions";
import { deriveQuestionHistory, type QuestionHistoryStatus } from "./question-history-data";

const STATUS_KEY: Record<QuestionHistoryStatus, MessageKey> = {
  answered: "chat.questionCard.historyAnswered",
  timed_out: "chat.questionCard.historyTimedOut",
  cancelled: "chat.questionCard.historyCancelled",
  pending: "chat.questionCard.historyPending",
  none: "chat.questionCard.historyNoResult",
};

export function QuestionHistoryCard({
  sessionId,
  toolCallId,
  args,
  live,
}: {
  sessionId: string;
  toolCallId: string;
  /** toolCall part 的 arguments 原值（题目与选项来源） */
  args: unknown;
  /** 所在消息仍在流式（无结果时视为尚未落定，让位交互卡） */
  live: boolean;
}) {
  const entries = useMessagesStore((s) => s.bySession[sessionId]?.entries);
  // 桥 id 与 toolCallId 都比：帧 id 是 RPC 桥自生成 uuid，toolCallId 才能对上工具调用；
  // 老引擎帧缺 toolCallId 时退回 id 直接比
  const pending = useQuestionsStore((s) =>
    (s.bySession[sessionId] ?? []).some((r) => r.toolCallId === toolCallId || r.id === toolCallId),
  );
  const summaryShown = useQuestionsStore((s) =>
    (s.resolvedSummaries[sessionId] ?? []).some((l) => l.toolCallId === toolCallId || l.id === toolCallId),
  );
  const history = useMemo(() => deriveQuestionHistory(args, entries, toolCallId), [args, entries, toolCallId]);
  const [open, setOpen] = useState(true);
  const t = useT();

  if (pending || (!history.hasResult && (live || summaryShown))) return null;

  const multi = history.questions.length > 1;
  return (
    <div
      data-testid="question-history-card"
      data-question-id={toolCallId}
      data-status={history.status}
      className="my-1.5 overflow-hidden rounded-xl border bg-card shadow-sm"
    >
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <CircleHelp className="size-4 shrink-0 text-primary" aria-hidden />
        <span className="text-sm font-medium">{t("chat.questionCard.title")}</span>
        <span
          data-testid="question-history-status"
          className={`rounded-full border px-1.5 py-0.5 text-xs ${
            history.status === "answered" ? "border-primary/30 text-primary" : "border-border text-muted-foreground"
          }`}
        >
          {t(STATUS_KEY[history.status])}
        </span>
        <button
          type="button"
          data-testid="question-history-toggle"
          aria-expanded={open}
          aria-label={open ? t("chat.questionCard.historyCollapse") : t("chat.questionCard.historyExpand")}
          onClick={() => setOpen((v) => !v)}
          className="ml-auto flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
        >
          <ChevronDown className={`size-4 transition-transform ${open ? "" : "-rotate-90"}`} aria-hidden />
        </button>
      </div>
      {open && (
        <div className="space-y-3 px-3 py-3">
          {history.questions.map((q, i) => (
            <div key={q.id} data-testid={`question-history-item-${q.id}`}>
              <p className="text-sm font-medium text-foreground">
                {(q.header || multi) && (
                  <span className="mr-1.5 text-xs font-normal text-muted-foreground">
                    {multi ? `Q${i + 1}` : ""}
                    {multi && q.header ? " · " : ""}
                    {q.header}
                  </span>
                )}
                {q.question}
              </p>
              {q.options.length > 0 && (
                <div className="mt-2 flex flex-col gap-1.5">
                  {q.options.map((option) => {
                    const selected = q.selected.includes(option.label);
                    return (
                      <div
                        key={option.label}
                        data-testid="question-history-option"
                        data-selected={selected || undefined}
                        className={`min-h-9 rounded-lg border px-3 py-1.5 text-sm ${
                          selected ? "border-primary bg-primary/5 text-foreground" : "border-border text-muted-foreground"
                        }`}
                      >
                        <span className="flex items-start gap-2">
                          <span
                            className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border ${
                              selected ? "border-primary bg-primary text-primary-foreground" : "border-input"
                            }`}
                            aria-hidden
                          >
                            {selected ? <Check className="size-3" /> : null}
                          </span>
                          <span className="min-w-0 break-words">
                            {option.label}
                            {option.description ? (
                              <span className="mt-0.5 block text-xs font-normal text-muted-foreground">{option.description}</span>
                            ) : null}
                          </span>
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
              {q.text && (
                <p data-testid="question-history-text" className="mt-1.5 text-sm break-words whitespace-pre-wrap text-foreground">
                  <span className="mr-1.5 text-xs text-muted-foreground">{t("chat.questionCard.historyAnswer")}</span>
                  {q.text}
                </p>
              )}
            </div>
          ))}
          {history.comment && (
            <p data-testid="question-history-comment" className="border-t pt-2 text-sm break-words whitespace-pre-wrap text-foreground">
              <span className="mr-1.5 text-xs text-muted-foreground">{t("chat.questionCard.historyComment")}</span>
              {history.comment}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
