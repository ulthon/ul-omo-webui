// 全盘只读面（2026-12-01 聊天路径预览 / 侧面板按绝对路径打开）：接受任意绝对路径，不限定项目。
// 口径：单用户带密码的本机工具，引擎工具本就能读全盘，/api/fs/browse 已放开全盘列目录；这里只补
// "读文件内容"的只读面（stat / 文本 / 字节流 / 列目录含文件）。写面（新建/保存/重命名/删除/上传）
// 没有绝对路径版本，仍全部走项目内四层守卫——项目外文件在面板里只能看和下载。
// 校验统一走 paths.resolveAbsoluteFsPath（形状 + ~ 展开 + 绝对性 + realpath）。
// 端点：
//   GET /api/fs/abs/stat  ?path=          → {path, real, kind: file|directory|other, size, mtimeNs}
//   GET /api/fs/abs/list  ?path=          → {path, real, entries:[{name,type,size,mtime}]}（形状同 /api/fs/tree；
//                                            目录不可读 200 + error:"eacces"，口径同 browse）
//   GET /api/fs/abs/file  ?path=&maxBytes= → 文本 JSON（形状同 /api/fs/file 去 project；缺省 2MB 截断，maxBytes 可调小；二进制 content=null）
//   GET /api/fs/abs/raw   ?path=&inline=1 → 字节流（fs-stream：Range 206；inline 仅可内联类型，其余 attachment+sandbox）
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Hono, type Context } from "hono";
import { ApiError, route } from "./http";
import type { ApiDeps } from "./deps";
import { resolveAbsoluteFsPath } from "./paths";
import { fsErrorCode, parseMaxBytes, readTextPayload } from "./routes-fs";
import { fileStreamResponse } from "./fs-stream";

type DirentLike = {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
};

export function createFsAbsRoutes(deps: ApiDeps): Hono {
  const app = new Hono();

  app.get("/api/fs/abs/stat", route(async (c: Context) => {
    const { path, real } = resolveAbsoluteFsPath(c.req.query("path"));
    let st;
    try {
      st = statSync(real, { bigint: true });
    } catch {
      throw new ApiError(404, "not_found", `路径不可访问：${path}`);
    }
    const kind = st.isFile() ? "file" : st.isDirectory() ? "directory" : "other";
    return c.json({ path, real, kind, size: Number(st.size), mtimeNs: st.mtimeNs.toString() });
  }));

  // 列目录（单层；目录优先 + 名称排序；逐项 stat 补 size/mtime，失败两字段 null）——与 /api/fs/tree 同形，
  // 侧面板中间列表直接复用同一渲染。目录不可读（EACCES）→ 200 + error 字段而非 500。
  app.get("/api/fs/abs/list", route(async (c: Context) => {
    const { path, real } = resolveAbsoluteFsPath(c.req.query("path"));
    let st;
    try {
      st = statSync(real);
    } catch {
      throw new ApiError(404, "not_found", `路径不可访问：${path}`);
    }
    if (!st.isDirectory()) {
      throw new ApiError(400, "not_a_directory", `路径不是目录：${path}`);
    }
    let dirents: DirentLike[];
    try {
      dirents = readdirSync(real, { withFileTypes: true }) as unknown as DirentLike[];
    } catch (err) {
      if (fsErrorCode(err)) return c.json({ path, real, entries: [], error: "eacces" });
      throw err;
    }
    const entries = dirents
      .map((d) => {
        const name = (d as unknown as { name: string }).name;
        let size: number | null = null;
        let mtime: number | null = null;
        try {
          const s = statSync(join(real, name));
          size = s.isFile() ? s.size : null;
          mtime = s.mtimeMs;
        } catch {
          // 保留 null
        }
        const type = d.isDirectory() ? "directory" : d.isFile() ? "file" : d.isSymbolicLink() ? "symlink" : "other";
        return { name, type, size, mtime };
      })
      .sort((a, b) => {
        const dirDelta = Number(b.type === "directory") - Number(a.type === "directory");
        return dirDelta !== 0 ? dirDelta : a.name.localeCompare(b.name);
      });
    return c.json({ path, real, entries });
  }));

  // 读文本（2MB 截断；NUL 探测二进制 content=null）——与 /api/fs/file 同一读取体。
  app.get("/api/fs/abs/file", route(async (c: Context) => {
    const { path, real } = resolveAbsoluteFsPath(c.req.query("path"));
    let st;
    try {
      st = statSync(real, { bigint: true });
    } catch {
      throw new ApiError(404, "not_found", `路径不可访问：${path}`);
    }
    if (!st.isFile()) {
      throw new ApiError(400, "not_a_file", `路径不是常规文件：${path}`);
    }
    return c.json({ path, real, ...(await readTextPayload(real, st, parseMaxBytes(c.req.query("maxBytes")))) });
  }));

  // 字节流：inline=1 且可内联类型 → inline（<img>/<video>/<audio>/iframe 预览），其余 attachment+sandbox；
  // Range 单区间 206（视频拖动进度依赖）。常规文件 lstat/stat 定型（/dev/zero 等字符设备拒 400）。
  app.get("/api/fs/abs/raw", route(async (c: Context) => {
    const { path, real } = resolveAbsoluteFsPath(c.req.query("path"));
    let st;
    try {
      st = statSync(real);
    } catch {
      throw new ApiError(404, "not_found", `路径不可访问：${path}`);
    }
    if (!st.isFile()) {
      throw new ApiError(400, "not_a_file", `路径不是常规文件：${path}`);
    }
    return fileStreamResponse(c, real, st.size, { inline: c.req.query("inline") === "1" });
  }));

  return app;
}
