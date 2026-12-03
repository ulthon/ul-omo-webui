// 文件定位目标（2026-12-01 聊天路径预览 / 面板定位）：聊天链接、快速预览层、侧面板与全屏文件页
// 之间的统一契约。两种目标：
//   project  —— 项目内相对路径（面板走既有能力：树定位、列表同步、预览、编辑、git 徽标）
//   absolute —— 任意绝对路径（面板项目外模式：只读预览 + 下载；服务端 /api/fs/abs/*）
// 归一规则（resolveFileTarget）：聊天里点绝对路径时，落在当前项目内的自动转 project 目标，
// 用户无感；相对路径里的 .. 段会先折叠，折叠后仍出项目的转 absolute（项目外）。
import type { PathKind } from "@/components/chat/path-detect";

export type FileTarget = { kind: "project"; project: string; path: string } | { kind: "absolute"; path: string };

/** 面板定位请求：seq 每次自增（同一路径连点两次也要重新定位），消费方按 seq 做 effect 依赖 */
export interface FileRevealRequest {
  target: FileTarget;
  seq: number;
}

/** 快速预览条目（2026-12-03 成组切换）：display 为聊天里显示的原文（面包屑/复制用），preview 决定渲染器档位 */
export interface QuickPreviewItem {
  target: FileTarget;
  display: string;
  preview: "image" | "audio" | "video" | "pdf" | "text";
}

/** 快速预览请求（2026-12-03 改为列表 + 索引）：items 为同一组可切换条目（聊天里同一条回复内的路径、
 *  一篇笔记的附件清单），index 为当前条目；seq 每次打开自增驱动重挂载 */
export interface QuickPreviewRequest {
  items: QuickPreviewItem[];
  index: number;
  seq: number;
}

/** 折叠相对路径里的 . 与 .. 段；返回以 "/" 连接的段数组，开头的 ".." 表示出项目 */
export function collapseSegments(path: string): string[] {
  const out: string[] = [];
  for (const seg of path.replace(/\\/g, "/").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else out.push("..");
      continue;
    }
    out.push(seg);
  }
  return out;
}

/**
 * 聊天路径文本 → 定位目标。返回 null = 相对路径但没有活跃项目（调用方提示）。
 * - relative：折叠后无开头 ".." → project；有 → 拼回项目根转 absolute
 * - home / windows：一律 absolute（服务端按平台判定与 ~ 展开）
 * - absolute：落在项目内（前缀匹配，分隔符归一比较）→ project；否则 absolute
 */
export function resolveFileTarget(raw: string, kind: PathKind, project: string | null): FileTarget | null {
  const slashed = raw.replace(/\\/g, "/");
  if (kind === "relative") {
    if (project === null) return null;
    const segs = collapseSegments(slashed.replace(/\/+$/, ""));
    if (segs[0] !== "..") return { kind: "project", project, path: segs.join("/") };
    return { kind: "absolute", path: joinAbs(project, segs) };
  }
  if (kind === "home" || kind === "windows") return { kind: "absolute", path: raw };
  if (project !== null) {
    const projSlash = project.replace(/\\/g, "/").replace(/\/+$/, "");
    if (slashed === projSlash) return { kind: "project", project, path: "" };
    if (slashed.startsWith(projSlash + "/")) return { kind: "project", project, path: slashed.slice(projSlash.length + 1) };
  }
  return { kind: "absolute", path: raw };
}

function joinAbs(root: string, segs: string[]): string {
  const parts = root.replace(/\\/g, "/").split("/").filter(Boolean);
  for (const seg of segs) {
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return "/" + parts.join("/");
}

/** 目标的父目录与文件名（目录目标：父目录 = 自身去掉尾斜杠后的父级，文件名 = 末段） */
export function splitTarget(target: FileTarget): { parent: string; name: string } {
  const slashed = target.path.replace(/\\/g, "/");
  const trimmed = slashed.replace(/\/+$/, "");
  const name = trimmed.slice(trimmed.lastIndexOf("/") + 1);
  const parent = trimmed.slice(0, Math.max(0, trimmed.lastIndexOf("/")));
  return { parent, name };
}
