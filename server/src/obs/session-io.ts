// 会话文件整读留痕（2026-12-11 弱网排查）：几轮"去整读"改造后仍会整读会话文件的位置
// 不多，但分散在几个模块（首见建索引、后台任务判断与思考档的首见基线、会话摘要首见、
// 重绑导入）。每处读完整文件后调一次本函数，排查"还有谁在整读"时 grep
// `[session-io] whole-read` 即得来源、会话、字节数、耗时，不必再逐个模块翻代码。
import { basename } from "node:path";
import { log } from "./logger";

export type WholeReadSource =
  | "index" // 历史索引首次构建
  | "summary" // 会话摘要首见
  | "background" // 后台任务判断首见
  | "thinking-level" // 思考档读取首见
  | "rebind"; // 重绑导入（要把整个文件搬走）

export function logWholeSessionRead(source: WholeReadSource, path: string, bytes: number, ms: number): void {
  log.info("session-io", "whole-read", { source, session: basename(path, ".jsonl").slice(0, 8), bytes, ms });
}
