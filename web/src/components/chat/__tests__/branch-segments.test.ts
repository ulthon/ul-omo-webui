// 分支视图折叠纯函数（R2 / V1，2026-12-18）：直链一段、分叉两段（当前路径优先）、嵌套分叉、
// 叶落在段中、末轮待回复、已压缩标记、时间容空、轮数口径、扁平化深度、按预览过滤。
import { describe, expect, test } from "vitest";
import { buildBranchSegments, flattenSegments, filterSegments } from "@/components/chat/branch-segments";

function node(id: string, parentId: string | null, role = "user", preview = `preview-${id}`, timestamp = "2026-12-18T10:00:00.000Z") {
  return { id, parentId, role, preview, timestamp, childCount: 0 };
}

/** 主干 u1→a1→u2→a2；a1 分叉出 u2b→a2b；a2 再分叉出 u3→a3 与 u3b→a3b */
function tree() {
  return [
    node("u1", null),
    node("a1", "u1", "assistant"),
    node("u2", "a1"),
    node("a2", "u2", "assistant"),
    node("u3", "a2"),
    node("a3", "u3", "assistant"),
    node("u3b", "a2"),
    node("a3b", "u3b", "assistant"),
    node("u2b", "a1"),
    node("a2b", "u2b", "assistant"),
  ];
}

describe("buildBranchSegments", () => {
  test("线性链折叠成一段：首末轮、轮数=用户消息数、时间范围、无子段", () => {
    const segs = buildBranchSegments([node("u1", null), node("a1", "u1", "assistant"), node("u2", "a1"), node("a2", "u2", "assistant")], "a2");
    expect(segs).toHaveLength(1);
    const s = segs[0];
    expect(s.nodeIds).toEqual(["u1", "a1", "u2", "a2"]);
    expect(s.first.id).toBe("u1");
    expect(s.last.id).toBe("a2");
    expect(s.turns).toBe(2);
    expect(s.startTime).toBe("2026-12-18T10:00:00.000Z");
    expect(s.children).toEqual([]);
    expect(s.onPath).toBe(true);
    expect(s.hasLeaf).toBe(true);
    expect(s.pendingReply).toBe(false);
  });

  test("一处分叉：主干段以分叉点结尾，子段两个且当前路径优先；离径段 onPath=false", () => {
    const nodes = [node("u1", null), node("a1", "u1", "assistant"), node("u2", "a1"), node("a2", "u2", "assistant"), node("u2b", "a1"), node("a2b", "u2b", "assistant")];
    const segs = buildBranchSegments(nodes, "a2b");
    expect(segs).toHaveLength(1);
    const root = segs[0];
    expect(root.nodeIds).toEqual(["u1", "a1"]);
    expect(root.last.id).toBe("a1");
    expect(root.hasLeaf).toBe(false);
    expect(root.children.map((c) => c.nodeIds)).toEqual([["u2b", "a2b"], ["u2", "a2"]]);
    expect(root.children[0].onPath).toBe(true);
    expect(root.children[0].hasLeaf).toBe(true);
    expect(root.children[1].onPath).toBe(false);
    // P2（2026-12-19）：分叉点 = 首轮的父节点（根段没有）；行主体落点始终是 last
    expect(root.fork).toBeNull();
    expect(root.children[0].fork?.id).toBe("a1");
    expect(root.children[1].fork?.id).toBe("a1");
  });

  test("嵌套分叉：子段自身以分叉点结尾并再有子段；叶落在段中间时 hasLeaf 只在该段", () => {
    const segs = buildBranchSegments(tree(), "a3b");
    const root = segs[0];
    expect(root.nodeIds).toEqual(["u1", "a1"]);
    const main = root.children.find((c) => c.first.id === "u2")!;
    expect(main.nodeIds).toEqual(["u2", "a2"]);
    expect(main.children.map((c) => c.nodeIds)).toEqual([["u3b", "a3b"], ["u3", "a3"]]);
    expect(main.children[0].hasLeaf).toBe(true);
    expect(main.children[1].hasLeaf).toBe(false);
    // 叶在某一支时，所有祖先段都 onPath，旁支不 onPath
    expect(root.onPath).toBe(true);
    expect(main.onPath).toBe(true);
    expect(root.children.find((c) => c.first.id === "u2b")!.onPath).toBe(false);
  });

  test("末轮是 user 消息且无回复 → pendingReply；仍计入轮数", () => {
    const segs = buildBranchSegments([node("u1", null), node("a1", "u1", "assistant"), node("u2", "a1")], "u2");
    expect(segs[0].pendingReply).toBe(true);
    expect(segs[0].turns).toBe(2);
    expect(segs[0].last.id).toBe("u2");
  });

  test("末轮被压缩剪除 → lastUnreachable（整段仍可见，行不可切）", () => {
    const segs = buildBranchSegments([node("u1", null), node("a1", "u1", "assistant")], "a1", ["a1"]);
    expect(segs[0].lastUnreachable).toBe(true);
    const ok = buildBranchSegments([node("u1", null), node("a1", "u1", "assistant")], "a1", ["u1"]);
    expect(ok[0].lastUnreachable).toBe(false);
  });

  test("timestamp 空串容空；悬空 parentId 挂根；多根当前路径优先", () => {
    const segs = buildBranchSegments([node("r1", null, "user", "p1", ""), node("r2", "missing", "assistant", "p2")], "r2");
    expect(segs.map((s) => s.first.id)).toEqual(["r2", "r1"]);
    expect(segs[1].startTime).toBe(""); // r1 的 timestamp 空串容空
    expect(segs[0].hasLeaf).toBe(true);
  });
});

describe("flattenSegments / filterSegments", () => {
  test("先序展平；深度只在真分叉处 +1，单子段同级", () => {
    const rows = flattenSegments(buildBranchSegments(tree(), "a3"));
    expect(rows.map((r) => [r.segment.first.id, r.depth])).toEqual([
      ["u1", 0],
      ["u2", 1],
      ["u3", 2],
      ["u3b", 2],
      ["u2b", 1],
    ]);
  });

  test("按首轮/末轮预览过滤，大小写不敏感；空查询全保留", () => {
    const rows = flattenSegments(buildBranchSegments(tree(), "a3"));
    const hit = filterSegments(rows, "PREVIEW-U3B");
    expect(hit.map((r) => r.segment.first.id)).toEqual(["u3b"]);
    expect(filterSegments(rows, "   ")).toHaveLength(rows.length);
    expect(filterSegments(rows, "不存在")).toEqual([]);
  });
});
