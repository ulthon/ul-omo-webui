// 响应压缩（2026-12-11 弱网排查）：接口 JSON 与静态资源此前原样下发——真实大会话首载窗口
// 1.86MB、主脚本 1.3MB，在 100–200KB/s 的链路上各要十来秒；文本压掉五到八倍即可（隔离实例
// 实测 17k 条目会话首载窗口 593560 → 70856 字节，主脚本 1318624 → 368405 字节）。
// 用框架自带的 compress 中间件：按浏览器声明的 Accept-Encoding 选 gzip/deflate（只声明
// br 的回落 gzip），自动跳过 206 分片、已带编码的响应、HEAD、带 Content-Length 且不足
// 阈值的响应；内容类型只压文本类，实时事件流（text/event-stream）被它的类型规则排除，
// 逐块下发不受影响。
// 已知取舍：本服务的响应到中间件时都还没有 Content-Length（长度由 Node 写出时补），
// 阈值基本不生效，小响应也会压（几百字节的首页 775 → 413 字节），多出的开销可忽略。
// 字节流下载按路径另拦：它支持断点续传，压缩会让范围请求的语义变复杂。
import type { MiddlewareHandler } from "hono";
import { compress } from "hono/compress";

export function responseCompression(): MiddlewareHandler {
  const delegate = compress();
  return async (c, next) => {
    if (c.req.path.startsWith("/api/fs/")) return next();
    return delegate(c, next);
  };
}
