// 路径目标的“先问再开”（2026-12-18）：聊天路径链接、工具卡片路径、右栏路径列表三处共用。
// 点击时先向服务端 stat（/api/fs/abs/stat；项目内目标拼成绝对路径），是文件才开预览、是目录直接
// 定位到文件面板、不存在就地提示——不再出现“先弹预览、服务端说这是目录、再关掉跳面板”的那一下。
// 悬停小窗（path-hover-card）拿的是同一份结果：同一路径 60 秒内只问一次；请求失败（网络 / 服务端错）
// 不缓存，点击按字面形态回退原有行为（有预览档位当文件、否则当目录）。渲染期不探测（避免请求风暴）。
import { api, ApiError } from "@/lib/api";
import { resolveFileTarget, type FileTarget } from "@/lib/file-target";
import type { DetectedPath, PathPreview } from "@/components/chat/path-detect";

export type PathStat = { kind: "file"; size: number } | { kind: "directory" } | { kind: "missing" };

const STAT_TTL_MS = 60_000;
const statCache = new Map<string, { at: number; promise: Promise<PathStat | null> }>();

/** 目标对应的绝对路径（stat 接口只收绝对路径；项目内目标按项目根拼接，空 path = 项目根本身） */
export function absolutePathOf(target: FileTarget): string {
  if (target.kind === "absolute") return target.path;
  return target.path === "" ? target.project : `${target.project.replace(/\/+$/, "")}/${target.path}`;
}

/**
 * stat 一个目标：file（带大小）/ directory / missing（不存在、不可访问或非常规文件）。
 * 返回 null = 请求本身失败（网络 / 服务端错），调用方回退字面判断。
 */
export function statTarget(target: FileTarget): Promise<PathStat | null> {
  const abs = absolutePathOf(target);
  const hit = statCache.get(abs);
  const now = Date.now();
  if (hit !== undefined && now - hit.at < STAT_TTL_MS) return hit.promise;
  const promise = api
    .fsAbsStat(abs)
    .then((st): PathStat => {
      if (st.kind === "file") return { kind: "file", size: st.size };
      return st.kind === "directory" ? { kind: "directory" } : { kind: "missing" };
    })
    .catch((err: unknown): PathStat | null => {
      // 4xx（404 不存在 / 403 不可访问 / 400 形状不合法）都是“不可访问”；5xx 与网络错误不缓存
      if (err instanceof ApiError && err.status >= 400 && err.status < 500) return { kind: "missing" };
      statCache.delete(abs);
      return null;
    });
  statCache.set(abs, { at: now, promise });
  return promise;
}

export interface OpenPathHandlers {
  /** 文件：开预览。preview 为字面档位；无扩展名文件按 text */
  onFile: (target: FileTarget, preview: PathPreview) => void;
  /** 目录：定位到文件面板 */
  onDirectory: (target: FileTarget) => void;
  /** 不存在 / 不可访问 */
  onMissing: (target: FileTarget) => void;
  /** 相对路径但没有活跃项目，解析不出目标 */
  onUnresolvable: () => void;
}

/** 已解析目标的先 stat 再分发（见文件头）。preview 为字面档位，null 时文件按 text */
export async function openTarget(target: FileTarget, preview: PathPreview | null, handlers: OpenPathHandlers): Promise<void> {
  const st = await statTarget(target);
  if (st === null) {
    if (preview !== null) handlers.onFile(target, preview);
    else handlers.onDirectory(target);
    return;
  }
  if (st.kind === "file") handlers.onFile(target, preview ?? "text");
  else if (st.kind === "directory") handlers.onDirectory(target);
  else handlers.onMissing(target);
}

/** 聊天里的路径文本 → 目标 → 先 stat 再分发。相对路径没有活跃项目时 onUnresolvable */
export async function openPathTarget(raw: string, info: DetectedPath, project: string | null, handlers: OpenPathHandlers): Promise<void> {
  const target = resolveFileTarget(raw, info.kind, project);
  if (target === null) {
    handlers.onUnresolvable();
    return;
  }
  return openTarget(target, info.preview, handlers);
}
