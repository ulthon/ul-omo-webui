// @ts-nocheck
// 提问记录卡单测（2026-11-28）：ask_user_question 答完后回看题目/选项/所选。
// 三层：question-history-data 派生（阻塞型 details.answers / 自定义文本引用 / 非阻塞型
// 稍后回答帧 / 终态条目）、mergeQuestionCards 对已落定提问不再插瞬态摘要行、
// QuestionHistoryCard 渲染（高亮所选、状态文案、待答期让位交互卡）。
// 数据形态取自 senpi ask-user 扩展 format.js/user-words.js 与真实会话 JSONL 抽样。
// 环境（tool-card.test 惯例）：@ts-nocheck、被测模块动态 import、renderToStaticMarkup 查 testid。
import { afterEach, describe, expect, test } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const {
  askUserQuestions,
  deriveQuestionHistory,
  settledAskUserIds,
  findLaterAnswer,
  resolveWordReferences,
} = await import("../question-history-data");
const { QuestionHistoryCard } = await import("../question-history-card");
const { mergeQuestionCards } = await import("../message-items");
const { useMessagesStore } = await import("@/stores/messages");
const { useQuestionsStore } = await import("@/stores/questions");

const SID = "qa-question-history";
const CALL = "call_q1";

const ARGS = {
  waitForAnswer: true,
  questions: [
    {
      id: "q1",
      header: "范围",
      question: "计划范围选哪档？",
      multiSelect: false,
      options: [
        { label: "A 仅基础集", description: "单列推入式" },
        { label: "B 基础集+两项 P1（推荐）", description: "约 7 个工作块" },
      ],
    },
    {
      id: "q2",
      header: "置顶语义",
      question: "当前项目组还保持恒置顶吗？",
      multiSelect: true,
      options: [{ label: "取消置顶（推荐）" }, { label: "保留恒置顶" }],
    },
  ],
};

const TYPED_LABEL = `The user's answer to 置顶语义 for question ${CALL}`;
const ANSWERED_DETAILS = {
  status: "answered",
  resolvedBy: "rpc_connection",
  answers: {
    "计划范围选哪档？": "B 基础集+两项 P1（推荐）",
    "当前项目组还保持恒置顶吗？": `(see [${TYPED_LABEL}] below)`,
  },
  unanswered: [],
  freeText: "再补一句",
  userWords: [{ label: TYPED_LABEL, text: "手动档也别置顶" }],
};

function toolResultEntry(details, toolCallId = CALL) {
  return {
    type: "message",
    id: `res-${toolCallId}`,
    message: { role: "toolResult", toolCallId, toolName: "ask_user_question", content: [{ type: "text", text: "x" }], details },
  };
}

afterEach(() => {
  useMessagesStore.getState().clearSession(SID);
  useQuestionsStore.getState().clearSession(SID);
});

describe("question-history-data：题目解析", () => {
  test("askUserQuestions 窄化：缺题干剔除、缺 label 选项剔除、缺 id 回落下标", () => {
    const qs = askUserQuestions({
      questions: [
        { header: "h", question: "题", options: [{ label: "a" }, { description: "无 label" }, "x"], multiSelect: true },
        { header: "无题干" },
        { question: "第二题", options: [] },
      ],
    });
    expect(qs).toHaveLength(2);
    expect(qs[0]).toEqual({ id: "q1", header: "h", question: "题", options: [{ label: "a" }], multiSelect: true, selected: [], text: "" });
    expect(qs[1].id).toBe("q3");
    expect(qs[1].header).toBe("");
    expect(askUserQuestions(null)).toEqual([]);
    expect(askUserQuestions({ questions: "x" })).toEqual([]);
  });
});

describe("question-history-data：阻塞型回答派生", () => {
  test("所选 label 命中、自定义文本引用解原文、补充说明取 freeText、状态 answered", () => {
    const h = deriveQuestionHistory(ARGS, [toolResultEntry(ANSWERED_DETAILS)], CALL);
    expect(h.status).toBe("answered");
    expect(h.hasResult).toBe(true);
    expect(h.later).toBe(false);
    expect(h.questions[0].selected).toEqual(["B 基础集+两项 P1（推荐）"]);
    expect(h.questions[0].text).toBe("");
    expect(h.questions[1].selected).toEqual([]);
    expect(h.questions[1].text).toBe("手动档也别置顶");
    expect(h.comment).toBe("再补一句");
  });

  test("多选按 \", \" 拆分匹配；整值等于含逗号的 label 时整体命中", () => {
    const args = {
      questions: [
        { id: "q1", header: "多选", question: "挑", multiSelect: true, options: [{ label: "A" }, { label: "B" }, { label: "C" }] },
        { id: "q2", header: "逗号", question: "选", multiSelect: false, options: [{ label: "x, y" }, { label: "x" }] },
      ],
    };
    const details = { status: "answered", answers: { "挑": "A, C", "选": "x, y" }, unanswered: [] };
    const h = deriveQuestionHistory(args, [toolResultEntry(details)], CALL);
    expect(h.questions[0].selected).toEqual(["A", "C"]);
    expect(h.questions[1].selected).toEqual(["x, y"]);
  });

  test("answers 以题干为键，题干缺失时退回题目 id；引用无 userWords 时保留引用原文兜底", () => {
    const args = { questions: [{ id: "q1", header: "h", question: "题", options: [], multiSelect: false }] };
    const h = deriveQuestionHistory(
      args,
      [toolResultEntry({ status: "answered", answers: { q1: "(see [L] below)" }, unanswered: [] })],
      CALL,
    );
    expect(h.questions[0].text).toBe("(see [L] below)");
  });

  test("状态映射：comment-submitted→answered、timed_out、cancelled、未知→none；无工具结果 none 且 hasResult=false", () => {
    expect(deriveQuestionHistory(ARGS, [toolResultEntry({ status: "comment-submitted", answers: {}, unanswered: ["a"] })], CALL).status).toBe("answered");
    expect(deriveQuestionHistory(ARGS, [toolResultEntry({ status: "timed_out", answers: {}, unanswered: [] })], CALL).status).toBe("timed_out");
    expect(deriveQuestionHistory(ARGS, [toolResultEntry({ status: "cancelled", answers: {}, unanswered: [] })], CALL).status).toBe("cancelled");
    expect(deriveQuestionHistory(ARGS, [toolResultEntry({ status: "orphaned-after-restart", answers: {}, unanswered: [] })], CALL).status).toBe("none");
    const none = deriveQuestionHistory(ARGS, [], CALL);
    expect(none.status).toBe("none");
    expect(none.hasResult).toBe(false);
    expect(deriveQuestionHistory(ARGS, undefined, CALL).hasResult).toBe(false);
  });

  test("resolveWordReferences：多引用原位替换", () => {
    expect(resolveWordReferences("a (see [L1] below) b (see [L2] below)", [{ label: "L1", text: "一" }, { label: "L2", text: "二" }])).toBe("a 一 b 二");
  });
});

describe("question-history-data：非阻塞型稍后回答", () => {
  const LATER_ARGS = { waitForAnswer: false, questions: ARGS.questions };
  const ACCEPTED = toolResultEntry({ accepted: true, requestId: CALL, status: "pending" });
  const COMMENT_LABEL = `The user's comment for question ${CALL}`;
  function frameEntry(content) {
    return { type: "message", id: "ans-1", message: { role: "user", content } };
  }
  function settlement(status) {
    return { type: "custom", id: "st-1", customType: "ask-user:settlement", data: { requestId: CALL, status } };
  }

  test("findLaterAnswer：数组帧取首块之后的回答正文与成对词块；字符串帧无词块", () => {
    const arr = findLaterAnswer(
      [frameEntry([{ type: "text", text: `[Answer to question ${CALL}]\n范围: A` }, { type: "text", text: "[L]" }, { type: "text", text: "原文" }])],
      CALL,
    );
    expect(arr.body).toBe("范围: A");
    expect(arr.words).toEqual([{ label: "L", text: "原文" }]);
    const str = findLaterAnswer([frameEntry(`[Answer to question ${CALL}]\n范围: B`)], CALL);
    expect(str).toEqual({ body: "范围: B", words: [] });
    expect(findLaterAnswer([frameEntry("[Answer to question call_other]\n范围: B")], CALL)).toBeNull();
  });

  test("有回答帧：按 header 行映射所选，The user responded 行为补充说明；终态条目优先定状态", () => {
    const entries = [
      ACCEPTED,
      settlement("comment-submitted"),
      frameEntry([
        { type: "text", text: `[Answer to question ${CALL}]\nThe user responded: (see [${COMMENT_LABEL}] below)\n范围: A 仅基础集\nUnanswered: 置顶语义` },
        { type: "text", text: `[${COMMENT_LABEL}]` },
        { type: "text", text: "先做基础" },
      ]),
    ];
    const h = deriveQuestionHistory(LATER_ARGS, entries, CALL);
    expect(h.later).toBe(true);
    expect(h.status).toBe("answered");
    expect(h.questions[0].selected).toEqual(["A 仅基础集"]);
    expect(h.questions[1].selected).toEqual([]);
    expect(h.comment).toBe("先做基础");
  });

  test("无终态条目仍开着→pending；有帧无终态→answered；超时终态→timed_out", () => {
    expect(deriveQuestionHistory(LATER_ARGS, [ACCEPTED], CALL).status).toBe("pending");
    expect(deriveQuestionHistory(LATER_ARGS, [ACCEPTED, frameEntry(`[Answer to question ${CALL}]\n范围: A`)], CALL).status).toBe("answered");
    expect(deriveQuestionHistory(LATER_ARGS, [ACCEPTED, settlement("timed_out")], CALL).status).toBe("timed_out");
  });
});

describe("settledAskUserIds 与 mergeQuestionCards 去重", () => {
  test("settledAskUserIds 只收 ask_user_question 的 toolResult 条目", () => {
    const entries = [
      toolResultEntry(ANSWERED_DETAILS),
      { type: "message", id: "r2", message: { role: "toolResult", toolCallId: "call_bash", toolName: "bash", content: [] } },
    ];
    expect([...settledAskUserIds(entries)]).toEqual([CALL]);
    expect(settledAskUserIds([]).size).toBe(0);
  });

  test("工具结果已在条目里的提问不再插瞬态摘要行；未落定的照插；pending 卡不受影响", () => {
    const base = [{ key: "e1", kind: "entry", entryId: "e1", role: "user" }];
    const entries = [{ type: "message", id: "e1" }, toolResultEntry(ANSWERED_DETAILS)];
    const pending = { id: "bridge-p", toolCallId: "call_p", anchorEntryId: "e1", questions: [], waitForAnswer: true, deadlineAtMs: 0, timeout: 0, askedAtMs: 0 };
    const out = mergeQuestionCards(base, entries, [pending], [
      // 桥 id（bridge-1）与 toolCallId 不同：按 toolCallId 对上已落定提问
      { id: "bridge-1", toolCallId: CALL, anchorEntryId: "e1", outcome: "answered", snippet: "已落定" },
      { id: "bridge-2", toolCallId: "call_x", anchorEntryId: "e1", outcome: "answered", snippet: "未落定" },
      // 老引擎帧无 toolCallId：退回 id 直比，对不上照插
      { id: "bridge-3", toolCallId: null, anchorEntryId: "e1", outcome: "answered", snippet: "无桥 id" },
      { id: CALL, toolCallId: null, anchorEntryId: "e1", outcome: "answered", snippet: "id 即 toolCallId" },
    ]);
    const keys = out.map((it) => it.key);
    expect(keys).toContain("question-bridge-p");
    expect(keys).toContain("question-resolved-bridge-2");
    expect(keys).toContain("question-resolved-bridge-3");
    expect(keys).not.toContain("question-resolved-bridge-1");
    expect(keys).not.toContain(`question-resolved-${CALL}`);
    // 无摘要行时不扫描条目（空数组原样返回）
    expect(mergeQuestionCards(base, [], [])).toBe(base);
  });
});

describe("QuestionHistoryCard 渲染", () => {
  function render(props) {
    return renderToStaticMarkup(
      <QuestionHistoryCard sessionId={SID} toolCallId={CALL} args={props.args ?? ARGS} live={props.live ?? false} />,
    );
  }

  test("已回答：题目、选项、所选高亮、自定义文本、补充说明与状态文案", () => {
    useMessagesStore.getState().appendEntries(SID, [toolResultEntry(ANSWERED_DETAILS)]);
    const html = render({});
    expect(html).toContain('data-testid="question-history-card"');
    expect(html).toContain('data-status="answered"');
    expect(html).toContain("已回答");
    expect(html).toContain("计划范围选哪档？");
    expect(html).toContain("A 仅基础集");
    expect(html).toContain("B 基础集+两项 P1（推荐）");
    const selected = html.match(/data-selected="true"/g) ?? [];
    expect(selected).toHaveLength(1);
    expect(html).toContain("手动档也别置顶");
    expect(html).toContain("再补一句");
  });

  test("多题卡题头带 Q 编号；超时状态文案", () => {
    useMessagesStore.getState().appendEntries(SID, [toolResultEntry({ status: "timed_out", answers: {}, unanswered: [] })]);
    const html = render({});
    expect(html).toContain('data-status="timed_out"');
    expect(html).toContain("已超时");
    expect(html).toContain("Q1 · 范围");
    expect(html).toContain("Q2 · 置顶语义");
  });

  test("让位：提问仍在待答队列时不渲染（交互卡承担；桥 id 与 toolCallId 不同，按 toolCallId 对）", () => {
    useMessagesStore.getState().appendEntries(SID, [toolResultEntry(ANSWERED_DETAILS)]);
    useQuestionsStore.getState().pushRequest(SID, {
      id: "bridge-uuid",
      toolCallId: CALL,
      anchorEntryId: null,
      questions: [],
      waitForAnswer: true,
      deadlineAtMs: 0,
      timeout: 0,
      askedAtMs: 0,
    });
    expect(render({})).toBe("");
  });

  test("让位：无工具结果且消息流式中不渲染；流式结束仍无结果显无回答记录", () => {
    expect(render({ live: true })).toBe("");
    const html = render({});
    expect(html).toContain('data-status="none"');
    expect(html).toContain("无回答记录");
  });

  test("让位：瞬态摘要行已在报落定、工具结果未到时不渲染（按 toolCallId 对）", () => {
    useQuestionsStore.setState((s) => ({
      resolvedSummaries: { ...s.resolvedSummaries, [SID]: [{ id: "bridge-uuid", toolCallId: CALL, anchorEntryId: null, outcome: "answered", snippet: "" }] },
    }));
    expect(render({})).toBe("");
  });
});
