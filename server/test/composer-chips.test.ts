// 输入框 chip 草稿接口（2026-12-03）：PUT/GET /api/sessions/:id/composer-chips
// - 往返：图片原样、文件类条目只留本项目附件区内且文件仍在的
// - 写入过滤：越界路径 / 缺失文件静默丢弃；读回过滤：文件被清扫后不恢复死链
// - 无记录 / 存量 JSON 损坏 → chips=null；形状不合法 400 invalid_chips
// - 会话删除随删（meta.deleteSessionMeta）
import { describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { EngineGateway } from "../src/api/engine-runtime";
import { createSessionRoutes } from "../src/api/routes-session";
import { projectAttachmentsDir } from "../src/api/attachments";
import { COMPOSER_CHIPS_MAX_PER_KIND, parseComposerChips } from "../src/api/composer-chips";
import { openMetaDb } from "../src/db/meta";
import type { EngineSessionSummary } from "../src/adapter/engine-adapter";

const PROJECT_A = "/tmp/opencode/chips-project-a";
const PROJECT_B = "/tmp/opencode/chips-project-b";

function summary(id: string, cwd: string): EngineSessionSummary {
  return { id, path: `/sessions/${id}.jsonl`, cwd, created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z", messageCount: 0, firstMessage: "" };
}

function buildApp(root: string, sessions: Map<string, EngineSessionSummary>) {
  const meta = openMetaDb({ path: join(mkdtempSync(join(tmpdir(), "chips-meta-")), "meta.db") });
  const app = new Hono();
  app.route(
    "/",
    createSessionRoutes({
      meta,
      // 本组接口只经 resolveSessionRow 反查会话所属项目
      engines: { resolveSessionRow: async (id: string) => sessions.get(id) ?? null } as unknown as EngineGateway,
      attachmentsRoot: root,
    }),
  );
  return { app, meta };
}

const json = (method: string, body: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** 在 root 下为项目落一个附件文件，返回绝对路径 */
function seedAttachment(root: string, project: string, name: string): string {
  const dir = projectAttachmentsDir(root, project);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, "x");
  return file;
}

describe("composer-chips 接口", () => {
  test("往返：图片原样；文件类条目只留本项目附件区内且仍在的；越界 / 缺失写入即丢", async () => {
    const root = mkdtempSync(join(tmpdir(), "chips-root-"));
    const sessions = new Map([["s1", summary("s1", PROJECT_A)]]);
    const { app } = buildApp(root, sessions);
    const alive = seedAttachment(root, PROJECT_A, "upload-1.bin");
    const foreign = seedAttachment(root, PROJECT_B, "upload-2.bin");
    const missing = join(projectAttachmentsDir(root, PROJECT_A), "upload-gone.bin");

    const put = await app.request(
      "/api/sessions/s1/composer-chips",
      json("PUT", {
        images: [{ id: "img-1", data: "AA==", mimeType: "image/png" }],
        attachments: [
          { id: "att-1", name: "paste-1.txt", path: alive, content: "long text", bytes: 9 },
          { id: "att-2", name: "paste-2.txt", path: foreign, content: "evil", bytes: 4 },
        ],
        fileChips: [
          { id: "file-1", name: "a.bin", bytes: 1, path: alive },
          { id: "file-2", name: "gone.bin", bytes: 1, path: missing },
        ],
      }),
    );
    expect(put.status).toBe(200);
    const putBody = (await put.json()) as { ok: boolean; chips: { images: unknown[]; attachments: Array<{ id: string }>; fileChips: Array<{ id: string }> } };
    expect(putBody.ok).toBe(true);
    expect(putBody.chips.images).toHaveLength(1);
    expect(putBody.chips.attachments.map((a) => a.id)).toEqual(["att-1"]); // 他项目路径丢弃
    expect(putBody.chips.fileChips.map((f) => f.id)).toEqual(["file-1"]); // 缺失文件丢弃

    const get = (await (await app.request("/api/sessions/s1/composer-chips")).json()) as {
      sessionId: string;
      chips: { images: unknown[]; attachments: unknown[]; fileChips: Array<{ id: string; path: string }>; updatedAt: string };
    };
    expect(get.sessionId).toBe("s1");
    expect(get.chips.updatedAt).toBeTruthy();
    expect(get.chips.images).toHaveLength(1);
    expect(get.chips.attachments).toHaveLength(1);
    expect(get.chips.fileChips).toEqual([{ id: "file-1", name: "a.bin", bytes: 1, path: alive }]);

    // 读回过滤：文件被 48h 清扫后不恢复死链，图片不受影响
    unlinkSync(alive);
    const after = (await (await app.request("/api/sessions/s1/composer-chips")).json()) as { chips: { images: unknown[]; attachments: unknown[]; fileChips: unknown[] } };
    expect(after.chips.images).toHaveLength(1);
    expect(after.chips.attachments).toEqual([]);
    expect(after.chips.fileChips).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });

  test("无记录 → chips=null；存量 JSON 损坏 → chips=null（容错不 500）", async () => {
    const root = mkdtempSync(join(tmpdir(), "chips-root-"));
    const sessions = new Map([["s1", summary("s1", PROJECT_A)]]);
    const { app, meta } = buildApp(root, sessions);
    expect(((await (await app.request("/api/sessions/s1/composer-chips")).json()) as { chips: unknown }).chips).toBeNull();
    meta.setComposerChips("s1", "{not json");
    expect(((await (await app.request("/api/sessions/s1/composer-chips")).json()) as { chips: unknown }).chips).toBeNull();
    rmSync(root, { recursive: true, force: true });
  });

  test("形状校验：非数组 / 条目缺字段 / 超上限 → 400 invalid_chips；空体合法（发送清空）", async () => {
    const root = mkdtempSync(join(tmpdir(), "chips-root-"));
    const sessions = new Map([["s1", summary("s1", PROJECT_A)]]);
    const { app } = buildApp(root, sessions);
    for (const bad of [
      { images: "nope" },
      { fileChips: [{ id: "f", name: "n", bytes: 1 }] },
      { attachments: [{ id: "a", name: "n", path: "", content: "c", bytes: 1 }] },
      { images: Array.from({ length: COMPOSER_CHIPS_MAX_PER_KIND + 1 }, (_, i) => ({ id: `i${i}`, data: "", mimeType: "image/png" })) },
    ]) {
      const res = await app.request("/api/sessions/s1/composer-chips", json("PUT", bad));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_chips");
    }
    const empty = await app.request("/api/sessions/s1/composer-chips", json("PUT", {}));
    expect(empty.status).toBe(200);
    expect(((await empty.json()) as { chips: { images: unknown[]; attachments: unknown[]; fileChips: unknown[] } }).chips).toEqual({ images: [], attachments: [], fileChips: [] });
    rmSync(root, { recursive: true, force: true });
  });

  test("会话不存在：写入 404 session_not_found", async () => {
    const root = mkdtempSync(join(tmpdir(), "chips-root-"));
    const { app } = buildApp(root, new Map());
    const res = await app.request("/api/sessions/nope/composer-chips", json("PUT", { images: [] }));
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("session_not_found");
    rmSync(root, { recursive: true, force: true });
  });

  test("会话删除随删：deleteSessionMeta 清掉 chip 草稿行", () => {
    const meta = openMetaDb({ path: join(mkdtempSync(join(tmpdir(), "chips-meta-")), "meta.db") });
    meta.setComposerChips("s1", JSON.stringify(parseComposerChips({ images: [{ id: "i", data: "", mimeType: "image/png" }] })));
    expect(meta.getComposerChips("s1")?.chips).toContain('"images"');
    meta.deleteSessionMeta("s1");
    expect(meta.getComposerChips("s1")).toBeNull();
  });
});
