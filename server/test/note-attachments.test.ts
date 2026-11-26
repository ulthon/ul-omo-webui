// 笔记附件单测（2026-11-26）：上传安全矩阵（name 必填/过长、项目未注册、大小上限、空载荷）、
// 服务响应（位图/PDF inline + nosniff；html/svg attachment + CSP sandbox）、路径越界 403 /
// 缺失 404、笔记创建/更新联动（清单校验、被移除文件删除、软删保留、彻底删除清文件）、
// 启动孤儿清扫（引用保留 / 未引用超龄删除 / 新鲜未引用保留）。
// 全部用 mkdtemp 隔离目录，不触引擎。
import { afterAll, describe, expect, test } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { EngineGateway } from "../src/api/engine-runtime";
import { createNotesRoutes } from "../src/api/routes-notes";
import { openMetaDb } from "../src/db/meta";
import { noteAttachmentsDir, purgeOrphanNoteAttachments, sanitizeNoteAttachmentName } from "../src/api/note-attachments";
import { ATTACHMENT_MAX_AGE_MS, FILE_ATTACHMENT_MAX_MB_KV } from "../src/api/attachments";

const tmp = mkdtempSync(join(tmpdir(), "senpi-note-att-test-"));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

let seq = 0;
function setup() {
  seq += 1;
  const caseDir = mkdtempSync(join(tmp, `case-${seq}-`));
  const projectDir = join(caseDir, "proj");
  mkdirSync(projectDir, { recursive: true });
  const root = join(caseDir, "note-attachments");
  const meta = openMetaDb({ path: join(caseDir, "meta.db") });
  // 笔记路由不触引擎：空对象占位，任何误用以 TypeError 暴露
  const app = new Hono();
  app.route("/", createNotesRoutes({ meta, engines: {} as unknown as EngineGateway, noteAttachmentsRoot: root }));
  const register = () => meta.updateProjectMeta(projectDir, { lastOpenedAt: new Date().toISOString() });
  const qs = (project: string) => `project=${encodeURIComponent(project)}`;
  const upload = (name: string, body: BodyInit, project = projectDir) =>
    app.request(`/api/notes/attachments?${qs(project)}&name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body,
    });
  const serve = (path: string, project = projectDir) =>
    app.request(`/api/notes/attachments?${qs(project)}&path=${encodeURIComponent(path)}`);
  const json = (body: unknown, method = "POST") => ({
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const createNote = (body: Record<string, unknown>) => app.request("/api/notes", json({ project: projectDir, ...body }));
  /** 上传并取回清单条目（多数用例的起点） */
  const uploadEntry = async (name: string, content: string, project = projectDir) => {
    const res = await upload(name, new TextEncoder().encode(content), project);
    expect(res.status).toBe(201);
    return ((await res.json()) as { attachment: { path: string; name: string; bytes: number } }).attachment;
  };
  return { app, meta, projectDir, root, register, upload, serve, json, createNote, uploadEntry };
}

// ---------------------------------------------------------------- POST

describe("POST /api/notes/attachments", () => {
  test("happy：201 返回清单条目，文件落本项目目录，磁盘名带原始文件名", async () => {
    const { register, upload, projectDir, root } = setup();
    register();
    const res = await upload("设计稿 v2.pdf", new TextEncoder().encode("%PDF-1.4 hello"));
    expect(res.status).toBe(201);
    const { attachment } = (await res.json()) as { attachment: { path: string; name: string; bytes: number } };
    const dir = noteAttachmentsDir(root, projectDir);
    expect(attachment.path.startsWith(dir + "/")).toBe(true);
    expect(attachment.path.split("/").pop()).toMatch(/^note-\d+-[0-9a-f]{10}-设计稿 v2\.pdf$/);
    expect(attachment.name).toBe("设计稿 v2.pdf");
    expect(attachment.bytes).toBe(14);
    expect(readFileSync(attachment.path).toString()).toBe("%PDF-1.4 hello");
  });

  test("原始文件名净化：分隔符换下划线、控制字符剔除、超长按 UTF-8 字节截断不切字符", () => {
    expect(sanitizeNoteAttachmentName("a/b\\c.txt")).toBe("a_b_c.txt");
    expect(sanitizeNoteAttachmentName("x\u0000y\u001f.zip")).toBe("xy.zip");
    expect(sanitizeNoteAttachmentName(".")).toBe("file");
    expect(sanitizeNoteAttachmentName("  ")).toBe("file");
    const long = sanitizeNoteAttachmentName("汉".repeat(60) + ".png");
    expect(Buffer.byteLength(long, "utf8")).toBeLessThanOrEqual(100);
    expect(long.endsWith("\uFFFD")).toBe(false);
    expect(long).toMatch(/^汉+\.png$/);
  });

  test("name 缺失 / 空白 / 超 255 字符 → 400 invalid_name", async () => {
    const { register, app, projectDir, upload } = setup();
    register();
    const noName = await app.request(`/api/notes/attachments?project=${encodeURIComponent(projectDir)}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: "x",
    });
    expect(noName.status).toBe(400);
    expect(((await noName.json()) as { error: { code: string } }).error.code).toBe("invalid_name");
    expect((await upload("   ", "x")).status).toBe(400);
    expect((await upload("n".repeat(256), "x")).status).toBe(400);
  });

  test("项目未注册 / 目录不存在 → 400 project_not_found", async () => {
    const { upload, projectDir } = setup();
    const unregistered = await upload("a.txt", "x");
    expect(unregistered.status).toBe(400);
    expect(((await unregistered.json()) as { error: { code: string } }).error.code).toBe("project_not_found");
    expect((await upload("a.txt", "x", join(projectDir, "missing"))).status).toBe(400);
  });

  test("大小上限走 composer.fileAttachmentMaxMb：超限 413 attachment_too_large；空载荷 400", async () => {
    const { register, upload, meta } = setup();
    register();
    meta.setKv(FILE_ATTACHMENT_MAX_MB_KV, "1");
    const tooLarge = await upload("big.bin", new Uint8Array(1024 * 1024 + 1));
    expect(tooLarge.status).toBe(413);
    expect(((await tooLarge.json()) as { error: { code: string } }).error.code).toBe("attachment_too_large");
    const empty = await upload("empty.bin", new Uint8Array(0));
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as { error: { code: string } }).error.code).toBe("invalid_content");
  });
});

// ---------------------------------------------------------------- GET

describe("GET /api/notes/attachments", () => {
  test("位图图片与 PDF：inline + nosniff，下载文件名取原始名，字节原样", async () => {
    const { register, uploadEntry, serve } = setup();
    register();
    const png = await uploadEntry("截图.png", "PNGBYTES");
    const pdf = await uploadEntry("文档.pdf", "%PDF-1.7");
    const r1 = await serve(png.path);
    expect(r1.status).toBe(200);
    expect(r1.headers.get("content-type")).toBe("image/png");
    expect(r1.headers.get("content-disposition")).toBe(`inline; filename*=UTF-8''${encodeURIComponent("截图.png")}`);
    expect(r1.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r1.headers.get("content-security-policy")).toBeNull();
    expect(await r1.text()).toBe("PNGBYTES");
    const r2 = await serve(pdf.path);
    expect(r2.headers.get("content-type")).toBe("application/pdf");
    expect(r2.headers.get("content-disposition")).toMatch(/^inline;/);
    expect(await r2.text()).toBe("%PDF-1.7");
  });

  test("html / svg / 无扩展名：attachment 下载 + CSP sandbox，不内联", async () => {
    const { register, uploadEntry, serve } = setup();
    register();
    for (const name of ["page.html", "logo.svg", "README"]) {
      const entry = await uploadEntry(name, "<script>alert(1)</script>");
      const res = await serve(entry.path);
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(res.headers.get("content-disposition")).toMatch(/^attachment;/);
      expect(res.headers.get("content-security-policy")).toBe("sandbox");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  test("越界 403（其他项目目录 / 区外路径）；缺失 404；path 缺省 400；项目目录不存在 404", async () => {
    const { register, uploadEntry, serve, root, projectDir, app } = setup();
    register();
    const mine = await uploadEntry("a.txt", "a");
    // 其他项目的附件目录内文件：词法上不在本项目目录 → 403
    const otherDir = noteAttachmentsDir(root, "/other/project");
    mkdirSync(otherDir, { recursive: true });
    const otherFile = join(otherDir, "note-1-aaaaaaaaaa-b.txt");
    writeFileSync(otherFile, "b");
    expect((await serve(otherFile)).status).toBe(403);
    expect((await serve("/etc/passwd")).status).toBe(403);
    expect((await serve(projectDir)).status).toBe(403);
    // 本项目目录内但不存在 → 404 note_attachment_not_found
    const missing = await serve(mine.path.replace(/a\.txt$/, "missing.txt"));
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe("note_attachment_not_found");
    // path 缺省 → 400
    expect((await app.request(`/api/notes/attachments?project=${encodeURIComponent(projectDir)}`)).status).toBe(400);
    // 从未上传过的项目：目录不存在 → 404
    expect((await serve("/nowhere/x", "/never/uploaded")).status).toBe(404);
  });
});

// ---------------------------------------------------------------- 笔记联动

describe("笔记创建/更新/删除联动附件", () => {
  test("创建带附件入库并在列表/详情带出；只改正文附件不动；整清单替换后被移除的文件删除、保留的仍在", async () => {
    const { register, createNote, uploadEntry, app, projectDir } = setup();
    register();
    const a = await uploadEntry("a.txt", "a");
    const b = await uploadEntry("b.txt", "b");
    const created = await createNote({ title: "t", content: "c", attachments: [a, b] });
    expect(created.status).toBe(201);
    const note = ((await created.json()) as { note: { id: string; attachments: unknown[] } }).note;
    expect(note.attachments).toEqual([a, b]);
    const list = (await (await app.request(`/api/notes?project=${encodeURIComponent(projectDir)}`)).json()) as {
      notes: Array<{ attachments: unknown[] }>;
    };
    expect(list.notes[0].attachments).toEqual([a, b]);
    const detail = (await (await app.request(`/api/notes/${note.id}`)).json()) as { note: { attachments: unknown[] } };
    expect(detail.note.attachments).toEqual([a, b]);
    const put = (body: unknown) =>
      app.request(`/api/notes/${note.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    // 只改正文：附件不动，文件都在
    expect(((await (await put({ content: "c2" })).json()) as { note: { attachments: unknown[] } }).note.attachments).toEqual([a, b]);
    // 整清单替换为 [a]：b 文件删除、a 仍在
    const putAtt = await put({ attachments: [a] });
    expect(putAtt.status).toBe(200);
    expect(((await putAtt.json()) as { note: { attachments: unknown[] } }).note.attachments).toEqual([a]);
    expect(existsSync(a.path)).toBe(true);
    expect(existsSync(b.path)).toBe(false);
  });

  test("清单校验：不存在文件 400 attachment_missing；其他项目附件区路径 / 非本项目 400 invalid_attachments；形状错 400", async () => {
    const { register, createNote, uploadEntry, root, projectDir, app } = setup();
    register();
    const a = await uploadEntry("a.txt", "a");
    const missing = await createNote({ title: "t", content: "c", attachments: [{ path: a.path.replace("a.txt", "gone.txt"), name: "gone.txt", bytes: 1 }] });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { error: { code: string } }).error.code).toBe("attachment_missing");
    const foreign = join(noteAttachmentsDir(root, "/other/project"), "note-1-aaaaaaaaaa-x.txt");
    const bad = await createNote({ title: "t", content: "c", attachments: [{ path: foreign, name: "x.txt", bytes: 1 }] });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("invalid_attachments");
    expect((await createNote({ title: "t", content: "c", attachments: "nope" })).status).toBe(400);
    expect((await createNote({ title: "t", content: "c", attachments: [{ path: a.path }] })).status).toBe(400);
    // 不带 note- 前缀的本项目目录内路径也不收（防把目录内非附件文件挂进笔记）
    const noPrefix = join(noteAttachmentsDir(root, projectDir), "evil.txt");
    writeFileSync(noPrefix, "x");
    expect((await createNote({ title: "t", content: "c", attachments: [{ path: noPrefix, name: "evil.txt", bytes: 1 }] })).status).toBe(400);
  });

  test("软删保留附件文件；彻底删除清文件", async () => {
    const { register, createNote, uploadEntry, app } = setup();
    register();
    const a = await uploadEntry("a.txt", "a");
    const note = ((await (await createNote({ title: "t", content: "c", attachments: [a] })).json()) as { note: { id: string } }).note;
    const soft = await app.request(`/api/notes/${note.id}`, { method: "DELETE" });
    expect(soft.status).toBe(200);
    expect(existsSync(a.path)).toBe(true);
    const purged = await app.request(`/api/notes/${note.id}?purge=1`, { method: "DELETE" });
    expect(purged.status).toBe(200);
    expect(existsSync(a.path)).toBe(false);
  });
});

// ---------------------------------------------------------------- 启动清扫

describe("purgeOrphanNoteAttachments", () => {
  test("被引用的超龄保留（含回收站里的笔记）、未引用超龄删除、未引用新鲜保留；root 不存在返回 0", async () => {
    const { register, createNote, uploadEntry, root, meta, app } = setup();
    register();
    const referenced = await uploadEntry("keep.txt", "k");
    const trashed = await uploadEntry("trashed.txt", "t");
    const orphan = await uploadEntry("drop.txt", "d");
    await createNote({ title: "t", content: "c", attachments: [referenced] });
    const trashNote = ((await (await createNote({ title: "x", content: "c", attachments: [trashed] })).json()) as {
      note: { id: string };
    }).note;
    expect((await app.request(`/api/notes/${trashNote.id}`, { method: "DELETE" })).status).toBe(200);
    const old = new Date(Date.now() - ATTACHMENT_MAX_AGE_MS - 60 * 60 * 1000);
    for (const p of [referenced.path, trashed.path, orphan.path]) utimesSync(p, old, old);
    const fresh = await uploadEntry("fresh.txt", "f");
    expect(purgeOrphanNoteAttachments(root, meta)).toBe(1);
    expect(existsSync(referenced.path)).toBe(true);
    expect(existsSync(trashed.path)).toBe(true);
    expect(existsSync(orphan.path)).toBe(false);
    expect(existsSync(fresh.path)).toBe(true);
    expect(purgeOrphanNoteAttachments(join(tmp, "no-such-root"), meta)).toBe(0);
  });
});
