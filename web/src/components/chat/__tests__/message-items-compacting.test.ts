// 压缩进行行的纯函数（2026-12 压缩界面）：文案键按 compaction_start 的 reason 区分，
// 未知与缺席回落通用文案；进行行在合并结果末尾追加，不压缩时原样返回。
import { describe, expect, test } from "vitest";

const { withCompactingRow, COMPACTING_ROW_KEY } = await import("../message-items");
const { compactingTextKey } = await import("../compact-run");

describe("compactingTextKey", () => {
  test("按触发原因给文案键", () => {
    expect(compactingTextKey("overflow")).toBe("chat.compact.ongoingOverflow");
    expect(compactingTextKey("threshold")).toBe("chat.compact.ongoingThreshold");
    expect(compactingTextKey("pre_prompt")).toBe("chat.compact.ongoingPrePrompt");
  });

  test("manual、extension、缺席与未知原因回落通用文案", () => {
    expect(compactingTextKey("manual")).toBe("chat.compact.ongoing");
    expect(compactingTextKey("extension")).toBe("chat.compact.ongoing");
    expect(compactingTextKey(null)).toBe("chat.compact.ongoing");
    expect(compactingTextKey("something-new")).toBe("chat.compact.ongoing");
  });
});

describe("withCompactingRow", () => {
  const items = [{ key: "a", kind: "entry" as const, entryId: "a", interrupted: false, model: null }];

  test("不压缩：原样返回，引用不变", () => {
    expect(withCompactingRow(items, null)).toBe(items);
  });

  test("压缩中：末尾追加一行，原条目顺序与引用不变", () => {
    const out = withCompactingRow(items, { reason: "overflow", progress: "进度" });
    expect(out).toHaveLength(2);
    expect(out[0]).toBe(items[0]);
    expect(out[1]).toEqual({ key: COMPACTING_ROW_KEY, kind: "compacting", reason: "overflow", progress: "进度" });
  });
});
