// @ts-nocheck
// ui store jumpQuickPreview（2026-12-19 预览框“只看正文”跳过工具条目用）：当前范围组内换游标、夹紧、同位不动，
// 所在范围的组游标同步。
import { describe, expect, test } from "vitest";
const { useUiStore } = await import("@/stores/ui");

const items = ["a", "b", "c"].map((display) => ({ target: { kind: "absolute", path: `/${display}` }, display, preview: "text" }));

describe("jumpQuickPreview", () => {
  test("跳到指定游标并同步 message 组；越界夹紧；同位不动", () => {
    useUiStore.getState().openQuickPreview(items, 0);
    useUiStore.getState().jumpQuickPreview(2);
    let cur = useUiStore.getState().quickPreview;
    expect(cur.index).toBe(2);
    expect(cur.message.index).toBe(2);
    useUiStore.getState().jumpQuickPreview(9);
    cur = useUiStore.getState().quickPreview;
    expect(cur.index).toBe(2);
    useUiStore.getState().jumpQuickPreview(0);
    cur = useUiStore.getState().quickPreview;
    expect(cur.index).toBe(0);
    expect(cur.message.index).toBe(0);
  });

  test("shiftQuickPreview 仍按相邻切换", () => {
    useUiStore.getState().openQuickPreview(items, 0);
    useUiStore.getState().shiftQuickPreview(1);
    expect(useUiStore.getState().quickPreview.index).toBe(1);
    useUiStore.getState().closeQuickPreview();
  });
});
