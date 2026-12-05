// 笔记页签纯逻辑单测（todo 15）：列表过滤、标签解析（空白/逗号分隔）、chips 聚合、相对时间、
// 附件预览档位。
import { describe, expect, test } from "vitest";
import { attachmentPreviewKind, collectTags, deriveDisplayTitle, filterNotesByTag, parseTagInput, recentTags, relTime, resolveDraftTags } from "@/components/notes/notes-logic";

describe("deriveDisplayTitle（列表行标题兜底：空标题一律未命名）", () => {
  test("标题非空原样返回", () => {
    expect(deriveDisplayTitle(" 有标题 ", "正文", "无标题")).toBe("有标题");
  });

  test("空标题不取正文首行，一律回退「无标题」标签", () => {
    expect(deriveDisplayTitle("", "\n\n  第二行在前 \n第一行", "无标题")).toBe("无标题");
    expect(deriveDisplayTitle("", "有正文内容", "无标题")).toBe("无标题");
  });

  test("标题正文全空回退「无标题」标签", () => {
    expect(deriveDisplayTitle("", "", "无标题")).toBe("无标题");
    expect(deriveDisplayTitle("", undefined, "无标题")).toBe("无标题");
    expect(deriveDisplayTitle("", "\n \n", "无标题")).toBe("无标题");
  });
});

describe("parseTagInput（编辑态标签解析：2026-12-03 空格分隔，兼容逗号）", () => {
  test("空格分隔（含制表与多空格）", () => {
    expect(parseTagInput("a b  c")).toEqual(["a", "b", "c"]);
    expect(parseTagInput("工作\t待办")).toEqual(["工作", "待办"]);
  });

  test("英文逗号分隔并去首尾空白（旧写法兼容）", () => {
    expect(parseTagInput("a, b,c ")).toEqual(["a", "b", "c"]);
  });

  test("中文逗号与英文逗号、空格混用", () => {
    expect(parseTagInput("工作，待办, 阅读 灵感")).toEqual(["工作", "待办", "阅读", "灵感"]);
  });

  test("空段与纯空白段丢弃", () => {
    expect(parseTagInput("a,, ,b,")).toEqual(["a", "b"]);
    expect(parseTagInput("a  ,  b")).toEqual(["a", "b"]);
  });

  test("重复标签去重保首次出现序", () => {
    expect(parseTagInput("b a b a c")).toEqual(["b", "a", "c"]);
  });

  test("存量带空格的标签在编辑时被拆开（空格分隔口径，老数据不动）", () => {
    expect(parseTagInput("old tag")).toEqual(["old", "tag"]);
  });

  test("空输入与空白输入返回空数组", () => {
    expect(parseTagInput("")).toEqual([]);
    expect(parseTagInput("   ")).toEqual([]);
  });
});

describe("resolveDraftTags（草稿最终标签 = 已确认 chips + 未确认输入）", () => {
  test("合并去重保序；未确认输入为空只回 chips", () => {
    expect(resolveDraftTags(["a", "b"], "b c")).toEqual(["a", "b", "c"]);
    expect(resolveDraftTags(["a"], "")).toEqual(["a"]);
  });

  test("只有未确认输入", () => {
    expect(resolveDraftTags([], "x y")).toEqual(["x", "y"]);
  });
});

describe("recentTags（按携带该标签的最新笔记更新时间倒序）", () => {
  test("最新更新优先；同时间按代码单元序；null / 非法 updatedAt 沉底", () => {
    const notes = [
      { tags: ["a", "b"], updatedAt: "2026-01-01T00:00:00.000Z" },
      { tags: ["b", "c"], updatedAt: "2026-03-01T00:00:00.000Z" },
      { tags: ["c", "d"], updatedAt: "2026-02-01T00:00:00.000Z" },
      { tags: ["e"], updatedAt: null },
      { tags: ["f"], updatedAt: "不是时间" },
    ];
    expect(recentTags(notes)).toEqual(["b", "c", "d", "a", "e", "f"]);
  });

  test("多笔记同标签取最新；无标签返回空", () => {
    expect(recentTags([{ tags: [], updatedAt: "2026-01-01" }])).toEqual([]);
  });
});

describe("attachmentPreviewKind（附件快速预览档位，与聊天路径预览同源）", () => {
  test("位图/音频/视频/PDF 按扩展名分档", () => {
    expect(attachmentPreviewKind("/d/n-1-ab-截图.png")).toBe("image");
    expect(attachmentPreviewKind("/d/n-1-ab-x.mp3")).toBe("audio");
    expect(attachmentPreviewKind("/d/n-1-ab-x.mov")).toBe("video");
    expect(attachmentPreviewKind("/d/n-1-ab-x.pdf")).toBe("pdf");
  });

  test("其余有扩展名按文本（预览层自判二进制）；无扩展名不可预览", () => {
    expect(attachmentPreviewKind("/d/n-1-ab-x.txt")).toBe("text");
    expect(attachmentPreviewKind("/d/n-1-ab-x.md")).toBe("text");
    expect(attachmentPreviewKind("/d/n-1-ab-x.7z")).toBe("text");
    expect(attachmentPreviewKind("/d/n-1-ab-file")).toBeNull();
  });
});

describe("collectTags（标签 chips 数据源）", () => {
  test("多笔记 tags 并集去重", () => {
    expect(collectTags([{ tags: ["a", "b"] }, { tags: ["b", "c"] }, { tags: [] }])).toEqual(["a", "b", "c"]);
  });

  test("空列表返回空数组", () => {
    expect(collectTags([])).toEqual([]);
  });
});

describe("filterNotesByTag（列表过滤）", () => {
  const notes = [
    { id: "1", tags: ["工作"] },
    { id: "2", tags: ["生活", "工作"] },
    { id: "3", tags: [] },
  ];

  test("tag 为 null 返回全量", () => {
    expect(filterNotesByTag(notes, null).map((n) => n.id)).toEqual(["1", "2", "3"]);
  });

  test("按标签包含过滤", () => {
    expect(filterNotesByTag(notes, "工作").map((n) => n.id)).toEqual(["1", "2"]);
    expect(filterNotesByTag(notes, "生活").map((n) => n.id)).toEqual(["2"]);
  });

  test("无匹配返回空数组；不修改输入数组", () => {
    expect(filterNotesByTag(notes, "不存在")).toEqual([]);
    expect(notes).toHaveLength(3);
  });
});

describe("relTime（相对时间容错）", () => {
  test("null 或非法时间返回占位符", () => {
    expect(relTime(null)).toBe("—");
    expect(relTime("")).toBe("—");
    expect(relTime("not-a-date")).toBe("—");
  });

  test("一分钟内显示刚刚", () => {
    const now = Date.now();
    expect(relTime(new Date(now - 30_000).toISOString(), now)).toBe("刚刚");
  });

  test("分钟/小时/天逐级", () => {
    const now = Date.now();
    expect(relTime(new Date(now - 5 * 60_000).toISOString(), now)).toBe("5 分钟前");
    expect(relTime(new Date(now - 3 * 3_600_000).toISOString(), now)).toBe("3 小时前");
    expect(relTime(new Date(now - 2 * 86_400_000).toISOString(), now)).toBe("2 天前");
  });

  test("超过 30 天显示日期", () => {
    const now = new Date("2026-10-11T12:00:00Z").getTime();
    const old = new Date(now - 40 * 86_400_000).toISOString();
    expect(relTime(old, now)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
