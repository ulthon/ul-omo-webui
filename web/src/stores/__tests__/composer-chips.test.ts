// composer-chips store（2026-12-03）：按会话分槽的输入框 chip 槽——纯逻辑面：
// 空槽语义、patch/clear、原始 File 的写时复制、持久 id 随迁、订阅只通知本会话的变更。
import { describe, expect, test, beforeEach } from "vitest";
import { EMPTY_COMPOSER_CHIP_SLOT, useComposerChipsStore } from "../composer-chips";
import { failFileChip, resetFileChip, settleFileChip, startFileChip } from "@/components/composer/composer-logic";

const store = useComposerChipsStore;

beforeEach(() => {
  store.setState({ bySession: {} });
});

describe("槽读写", () => {
  test("未知会话返回共享空槽（引用稳定）；patch 即建槽且浅合并保留其他字段", () => {
    expect(store.getState().slot("a")).toBe(EMPTY_COMPOSER_CHIP_SLOT);
    expect(store.getState().slot("a")).toBe(store.getState().slot("a"));
    store.getState().patch("a", { images: [{ id: "img-1", data: "AA==", mimeType: "image/png" }] });
    const slot = store.getState().slot("a");
    expect(slot.images).toHaveLength(1);
    expect(slot.attachments).toEqual([]);
    expect(slot.fileChips).toEqual([]);
    expect(slot.fileSources.size).toBe(0);
    store.getState().patch("a", { fileChips: [{ id: "file-1", name: "a.txt", bytes: 1, path: "", stage: "uploading", error: "" }] });
    expect(store.getState().slot("a").images).toHaveLength(1); // 未给字段原样
  });

  test("clear 整槽移除；清不存在的槽状态对象不变", () => {
    store.getState().patch("a", { fileChips: [] });
    store.getState().clear("a");
    expect(store.getState().bySession.a).toBeUndefined();
    expect(store.getState().slot("a")).toBe(EMPTY_COMPOSER_CHIP_SLOT);
    const before = store.getState();
    store.getState().clear("a");
    expect(store.getState()).toBe(before);
  });
});

describe("原始 File 写时复制", () => {
  test("setFileSource 不改旧 Map；deleteFileSource 同；删不存在的 chip 状态对象不变", () => {
    const f1 = new File(["x"], "x.txt");
    const f2 = new File(["y"], "y.txt");
    store.getState().setFileSource("a", "file-1", f1);
    const map1 = store.getState().slot("a").fileSources;
    store.getState().setFileSource("a", "file-2", f2);
    const map2 = store.getState().slot("a").fileSources;
    expect(map1).not.toBe(map2);
    expect(map1.size).toBe(1);
    expect(map2.get("file-1")).toBe(f1);
    expect(map2.get("file-2")).toBe(f2);
    store.getState().deleteFileSource("a", "file-1");
    expect(store.getState().slot("a").fileSources.size).toBe(1);
    expect(map2.size).toBe(2); // 旧实例未被改动
    const before = store.getState();
    store.getState().deleteFileSource("a", "nope");
    expect(store.getState()).toBe(before);
  });
});

describe("adoptDurableId", () => {
  test("临时 id → 持久 id 整槽随迁；旧键删除；新键已有槽或旧键缺失时不动", () => {
    store.getState().patch("tmp", { images: [{ id: "img-1", data: "AA==", mimeType: "image/png" }] });
    store.getState().adoptDurableId("tmp", "durable");
    expect(store.getState().bySession.tmp).toBeUndefined();
    expect(store.getState().slot("durable").images).toHaveLength(1);

    const before = store.getState();
    store.getState().adoptDurableId("tmp", "durable"); // 旧键已缺失
    expect(store.getState()).toBe(before);
    store.getState().patch("x", { fileChips: [] });
    const before2 = store.getState();
    store.getState().adoptDurableId("x", "durable"); // 新键已有槽：不覆盖
    expect(store.getState()).toBe(before2);
    store.getState().adoptDurableId("x", "x");
    expect(store.getState()).toBe(before2);
  });
});

describe("订阅", () => {
  test("按 bySession[id] 选择：别的会话变更不通知，本会话变更通知", () => {
    store.getState().patch("a", { fileChips: [] });
    store.getState().patch("b", { fileChips: [] });
    const seen: unknown[] = [];
    const unsub = store.subscribe((s, prev) => {
      if (s.bySession.a !== prev.bySession.a) seen.push(s.bySession.a);
    });
    store.getState().patch("b", { fileChips: [{ id: "f", name: "n", bytes: 1, path: "", stage: "uploading", error: "" }] });
    expect(seen).toHaveLength(0);
    store.getState().patch("a", { fileChips: [{ id: "f", name: "n", bytes: 1, path: "", stage: "ready", error: "" }] });
    expect(seen).toHaveLength(1);
    unsub();
  });
});

describe("与 composer-logic 三态函数配合（组件流程的最小镜像）", () => {
  test("入列 uploading → 落定写回 ready → 失败重试复位，均经槽读写", () => {
    const chip = { id: "file-1", name: "a.txt", bytes: 3, path: "", stage: "uploading" as const, error: "" };
    store.getState().patch("s", { fileChips: startFileChip(store.getState().slot("s").fileChips, chip) });
    store.getState().setFileSource("s", chip.id, new File(["abc"], "a.txt"));
    expect(store.getState().slot("s").fileChips[0].stage).toBe("uploading");

    const settled = settleFileChip(store.getState().slot("s").fileChips, chip.id, "/tmp/a.txt");
    store.getState().patch("s", { fileChips: settled.chips });
    expect(settled.orphan).toBe(false);
    expect(store.getState().slot("s").fileChips[0]).toMatchObject({ stage: "ready", path: "/tmp/a.txt" });

    store.getState().patch("s", { fileChips: failFileChip(store.getState().slot("s").fileChips, chip.id, "boom") });
    expect(store.getState().slot("s").fileChips[0]).toMatchObject({ stage: "failed", error: "boom" });
    store.getState().patch("s", { fileChips: resetFileChip(store.getState().slot("s").fileChips, chip.id) });
    expect(store.getState().slot("s").fileChips[0]).toMatchObject({ stage: "uploading", path: "" });
    // chip 已出列后迟到的落定：orphan 标记（调用方据此 DELETE 服务端文件），列表原样
    store.getState().clear("s");
    expect(settleFileChip(store.getState().slot("s").fileChips, chip.id, "/tmp/a.txt").orphan).toBe(true);
  });
});
