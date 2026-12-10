// judgeInitialLoad 纯函数用例（webui-no-full-fetch todo 6）：打开会话的两种加载
// 异常判定（leaf-not-advanced / tail-shrink）与全部 ok 通路，零请求零定时器。
import { describe, expect, test } from "vitest";
import { judgeInitialLoad } from "@/components/chat/chat-load-policy";
import type { MessagesPage } from "@/lib/api";

function page(entries: unknown[], opts: { cursor?: string | null; hasMore?: boolean } = {}): MessagesPage {
  return {
    sessionId: "s1",
    entries: entries as MessagesPage["entries"],
    leafId: (opts.cursor ?? null) as string | null,
    cursor: (opts.cursor ?? null) as string | null,
    hasMore: opts.hasMore,
    oldestId: null,
  };
}

const entry = (id: string) => ({ type: "message", id });

describe("judgeInitialLoad", () => {
  test("增量页带条目且游标未推进 → leaf-not-advanced", () => {
    expect(
      judgeInitialLoad({ page: page([entry("g1")], { cursor: "old" }), cursor: "old", existingLoaded: true, existingCount: 50 }),
    ).toBe("leaf-not-advanced");
  });

  test("无游标、页少于本地且 hasMore 非 true → tail-shrink", () => {
    expect(
      judgeInitialLoad({ page: page([entry("a")]), cursor: undefined, existingLoaded: true, existingCount: 50 }),
    ).toBe("tail-shrink");
  });

  test("hasMore 为 true → ok（尾窗有佐证，非收缩）", () => {
    expect(
      judgeInitialLoad({ page: page([entry("a")], { hasMore: true }), cursor: undefined, existingLoaded: true, existingCount: 50 }),
    ).toBe("ok");
  });

  test("页为空 → ok", () => {
    expect(judgeInitialLoad({ page: page([]), cursor: undefined, existingLoaded: true, existingCount: 50 })).toBe("ok");
  });

  test("有游标且游标推进 → ok（正常增量补漏）", () => {
    expect(
      judgeInitialLoad({ page: page([entry("g1")], { cursor: "new" }), cursor: "old", existingLoaded: true, existingCount: 50 }),
    ).toBe("ok");
  });

  test("existingLoaded 为 false 且页少于本地 → ok（未加载槽不判 tail-shrink）", () => {
    expect(judgeInitialLoad({ page: page([entry("a")]), cursor: undefined, existingLoaded: false, existingCount: 50 })).toBe("ok");
  });

  test("hasMore undefined 与 false 同口径（页少于本地均 tail-shrink）", () => {
    expect(
      judgeInitialLoad({ page: page([entry("a")], { hasMore: false }), cursor: undefined, existingLoaded: true, existingCount: 50 }),
    ).toBe("tail-shrink");
    expect(
      judgeInitialLoad({ page: page([entry("a")], { hasMore: undefined }), cursor: undefined, existingLoaded: true, existingCount: 50 }),
    ).toBe("tail-shrink");
  });

  test("缺 cursor（page.cursor null）且游标未推进形态不成立 → ok", () => {
    // cursor 参数在但页带回 null cursor（服务端语义自相矛盾的另一种形态）：不判
    // leaf-not-advanced；无游标分支的门（cursor === undefined）不满足，按 ok 落地
    expect(
      judgeInitialLoad({ page: page([entry("a")], { cursor: null }), cursor: "old", existingLoaded: true, existingCount: 50 }),
    ).toBe("ok");
  });
});
