// 打开会话的加载异常判定（webui-no-full-fetch todo 6）：纯函数 + 注入依赖可测
//（对标 reach-top.ts 先例）。与 chat-view.tsx 首载 effect 既有判定同口径：
// - leaf-not-advanced：带游标增量校准却带回条目且游标未推进（服务端语义自相矛盾）；
// - tail-shrink：无游标尾窗直读却拿回比槽内既有更少的窗且无 hasMore 佐证（不可信尾窗）。
// 两种异常的退路均改为最近一段整替（replaceWithRecentWindow），不再整份拉取。
import type { MessagesPage } from "@/lib/api";

export type InitialLoadVerdict = "ok" | "leaf-not-advanced" | "tail-shrink";

export function judgeInitialLoad(input: {
  page: MessagesPage;
  cursor: string | undefined;
  existingLoaded: boolean;
  existingCount: number;
}): InitialLoadVerdict {
  const { page, cursor, existingLoaded, existingCount } = input;
  if (cursor !== undefined && page.entries.length > 0 && page.cursor === cursor) {
    return "leaf-not-advanced";
  }
  if (
    cursor === undefined &&
    existingLoaded &&
    existingCount > 0 &&
    page.entries.length > 0 &&
    page.hasMore !== true &&
    page.entries.length < existingCount
  ) {
    return "tail-shrink";
  }
  return "ok";
}
