// ui store 分支页签定位 seq（分支体验第三批 T5，2026-12-18）：requestBranchReveal 自增、连点重新定位
import { describe, expect, test, beforeEach } from "vitest";
import { useUiStore } from "@/stores/ui";

describe("ui store requestBranchReveal", () => {
  beforeEach(() => {
    useUiStore.setState({ branchReveal: null });
  });

  test("初始 null；每次请求 seq 自增；与 fileReveal 互不干扰", () => {
    expect(useUiStore.getState().branchReveal).toBeNull();
    useUiStore.getState().requestBranchReveal();
    expect(useUiStore.getState().branchReveal).toEqual({ seq: 1 });
    useUiStore.getState().requestBranchReveal();
    useUiStore.getState().requestBranchReveal();
    expect(useUiStore.getState().branchReveal).toEqual({ seq: 3 });
    expect(useUiStore.getState().fileReveal).toBeNull();
  });
});
