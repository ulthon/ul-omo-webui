// Markdown 渲染（todo 16 建；W5 todo 27 深度调优重写渲染管线）。
//
// 管线：原依赖 react-markdown 的同步路径 = unified(remarkParse) → remarkRehype(allowDangerousHtml)
// → visit（raw 节点转纯文本 / URL 走协议白名单）→ hast-util-to-jsx-runtime。
// 本文件复刻同一管线（语义一致：不执行裸 HTML、URL 协议白名单），并把「文本 → React 元素树」
// 做模块级 LRU 缓存：虚拟列表滚动会反复卸载/重挂行组件，命中缓存即跳过全量重解析
// （实测长文解析 ~0.5ms/KB，重挂载重解析是长会话滚动长任务来源之一；决策记录 .omo/qa/W5/perf/）。
//
// 流式：memo + useDeferredValue + live 300ms 节流（todo 16 结论保留）；live 每次节流提交的
// 新文本自然写入缓存，settle 定格后的静态渲染直接命中。
//
// 大代码块：Shiki 高亮 HTML 每行数百 span，>10KB 代码块注入期产生 >100ms 长任务（W5-27
// 基线实测 100-219ms）——超过阈值退纯文本 pre/code（内容完整保留，仅跳过着色）。
import { Fragment, jsx, jsxs } from "react/jsx-runtime";
import { memo, useDeferredValue, useEffect, isValidElement, useRef, useState, type ReactNode } from "react";
import { toJsxRuntime, type Options as ToJsxOptions } from "hast-util-to-jsx-runtime";
import { urlAttributes } from "html-url-attributes";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { visit } from "unist-util-visit";
import { unified } from "unified";
import { VFile } from "vfile";
import type { Element, ElementContent, Nodes, Parents, Root, Text } from "hast";
import { Copy, Download } from "lucide-react";
import { highlight } from "@/lib/highlight-client";
import { copyText } from "@/lib/clipboard";
import { useT } from "@/i18n/i18n";
import { useUiStore } from "@/stores/ui";
import { Button } from "@/components/ui/button";
import { detectPath, splitFilePaths } from "./path-detect";
import { FilePathLink } from "./file-path-link";
import {
  downloadTableCsv,
  tableDataFromDom,
  tableToCsv,
  tableToTsv,
} from "./markdown-table";

/** live 模式节流：值高频变化时按 intervalMs 尾沿提交（流式 markdown 专用） */
function useThrottledValue<T>(value: T, intervalMs: number, enabled: boolean): T {
  const [committed, setCommitted] = useState(value);
  const latestRef = useRef(value);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    latestRef.current = value;
    if (!enabled) return;
    if (timerRef.current !== null) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setCommitted(latestRef.current);
    }, intervalMs);
  }, [value, enabled, intervalMs]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  // 非 live 模式直通；live 模式返回节流提交值
  return enabled ? committed : value;
}

/** 从 <pre> 的子节点提取代码文本与语言（markdown 生成单个 <code> 子元素） */
function extractCode(children: unknown): { code: string; lang: string } | null {
  if (!isValidElement<{ className?: string; children?: unknown }>(children)) return null;
  const className = typeof children.props.className === "string" ? children.props.className : "";
  const lang = /language-([\w+-]+)/.exec(className)?.[1]?.toLowerCase() ?? "";
  const raw = children.props.children;
  const code = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.map(String).join("") : String(raw ?? "");
  return { code: code.replace(/\n$/, ""), lang };
}

/** 超过该长度的代码块不做 Shiki 高亮（纯文本渲染；内容完整） */
const CODE_HIGHLIGHT_MAX_CHARS = 10_000;

/** 代码块：等待 worker 高亮期间先渲染纯文本（流式增长也在纯文本态，返回后整体换入） */
function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const t = useT();
  const showToast = useUiStore((s) => s.showToast);
  const highlightable = lang !== "" && lang !== "text" && lang !== "plain" && code.length <= CODE_HIGHLIGHT_MAX_CHARS;
  const [html, setHtml] = useState<string | null>(null);

  // 复制按钮（小修 B）：复用 messageActions 的 copyText + toast 反馈链路
  const onCopy = async () => {
    const ok = await copyText(code);
    showToast(ok ? t("chat.codeActions.copied") : t("chat.messageActions.copyFailed"), ok ? undefined : "error");
  };

  useEffect(() => {
    if (!highlightable) return;
    let stale = false;
    // 轻防抖：流式中同一代码块反复增长，等 120ms 静止再送 worker（缓存命中时几乎无感）
    const timer = setTimeout(() => {
      highlight(code, lang).then((result) => {
        if (!stale) setHtml(result);
      });
    }, 120);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [code, lang, highlightable]);

  // 不可高亮时不使用 html 残留态（渲染条件挡住），避免 effect 里同步清 state
  const showHtml = highlightable && html !== null;
  return (
    <div className="my-2 overflow-hidden rounded-lg border">
      {/* 块头部：语言标签 + 复制钮（小修 B）；复制代码块原文 */}
      <div className="flex items-center justify-between gap-2 border-b bg-muted/50 px-2.5 py-1 font-mono text-[11px] text-muted-foreground">
        <span>{lang || "text"}</span>
        <Button
          variant="ghost"
          size="icon"
          className="size-5 text-muted-foreground"
          aria-label={t("chat.codeActions.copyCode")}
          title={t("chat.codeActions.copyCode")}
          data-testid="code-block-copy"
          onClick={() => void onCopy()}
        >
          <Copy className="size-3" />
        </Button>
      </div>
      {showHtml ? (
        // Shiki 输出为自产 HTML（代码内容已转义），安全；主题切换样式见 index.css
        <div className="overflow-x-auto p-3" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed">
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
}

// ---- 表格操作（todo 8 建行尾操作列；小修 C 收敛为表级 hover 浮钮组）----
// 常驻整列已去除：表格包在 group/table 相对定位容器内，右上角浮出按钮组（复制表格
// TSV + 下载 CSV），hover（触屏首点即 hover，可接受退化）或 focus-within 时显现。
// 点击时经 closest 从真实 DOM 读当前表数据，无需覆写 table 或引入 context。

/** 表级浮钮组：右上角 hover/focus 显现（复制表格、下载 CSV） */
function TableFloatActions() {
  const t = useT();
  const showToast = useUiStore((s) => s.showToast);
  const tableOf = (button: HTMLElement): HTMLTableElement | null =>
    button.closest("[data-md-table-wrap]")?.querySelector("table") ?? null;
  const onCopy = async (event: React.MouseEvent<HTMLButtonElement>) => {
    const table = tableOf(event.currentTarget);
    if (!table) return;
    const ok = await copyText(tableToTsv(tableDataFromDom(table)));
    showToast(ok ? t("chat.tableActions.copied") : t("chat.messageActions.copyFailed"), ok ? undefined : "error");
  };
  const onDownload = (event: React.MouseEvent<HTMLButtonElement>) => {
    const table = tableOf(event.currentTarget);
    if (table) downloadTableCsv(tableToCsv(tableDataFromDom(table)));
  };
  return (
    <div
      className="absolute right-1 top-1 z-10 flex items-center gap-0.5 rounded-md border bg-background/90 p-0.5 opacity-0 shadow-sm backdrop-blur transition-opacity focus-within:opacity-100 group-hover/table:opacity-100"
      data-testid="table-float-actions"
    >
      <Button
        variant="ghost"
        size="icon"
        className="size-6 text-muted-foreground"
        aria-label={t("chat.tableActions.copyTable")}
        title={t("chat.tableActions.copyTable")}
        onClick={(e) => void onCopy(e)}
      >
        <Copy className="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="size-6 text-muted-foreground"
        aria-label={t("chat.tableActions.downloadCsv")}
        title={t("chat.tableActions.downloadCsv")}
        onClick={onDownload}
      >
        <Download className="size-3.5" />
      </Button>
    </div>
  );
}

const markdownComponents: ToJsxOptions["components"] = {
  pre: ({ children }) => {
    const extracted = extractCode(children);
    if (extracted) return <CodeBlock code={extracted.code} lang={extracted.lang} />;
    // 结构不合预期时兜底原样渲染
    return <pre className="overflow-x-auto rounded-lg border p-3 font-mono text-xs">{children}</pre>;
  },
  code: ({ children }) => (
    <code className="rounded-md bg-muted px-1 py-0.5 font-mono text-[0.85em]">{children}</code>
  ),
  // 链接：markdown 链接 href 是路径形态（相对/绝对，非 http）时走路径链接（面板定位 + 预览图标），
  // 其余协议照旧新标签页打开
  a: ({ children, href }) => {
    const info = href !== undefined && !/^[a-z][a-z0-9+.-]*:/i.test(href) ? detectPath(href) : null;
    if (info !== null) return <FilePathLink raw={info.raw} label={children} />;
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
        {children}
      </a>
    );
  },
  // 管线注入的路径元素（transformTree → linkifyPaths）：裸文本切分与行内代码整体是路径两种来源
  "file-path": ({ node }) => <FilePathLink raw={String((node as Element | undefined)?.properties.raw ?? "")} />,
  table: ({ children }) => (
    // 小修 C：表格包相对定位容器（命名组 group/table 隔离外层悬停），右上角浮钮组；
    // 覆盖 table 组件后 <table> 本体由这里自渲染（否则被 div 替换，DOM 读数链路断）
    <div data-md-table-wrap className="group/table relative">
      <table>{children}</table>
      <TableFloatActions />
    </div>
  ),
};

// ---- 渲染管线（react-markdown v10 同步路径复刻）----

// remark-gfm：表格/删除线/任务列表/自动链接（react-markdown 默认带 GFM；W5 复刻管线时
// 漏接导致表格渲染成纯文本——2026-10-15 用户实测发现，回归测试 tests/markdown-gfm.test.ts）
const processor = unified().use(remarkParse).use(remarkGfm).use(remarkRehype, { allowDangerousHtml: true });

// 与 react-markdown defaultUrlTransform 一致：仅放行安全协议，其余 URL 置空
const safeProtocol = /^(https?|ircs?|mailto|xmpp)$/i;
function sanitizeUrl(value: string): string {
  const colon = value.indexOf(":");
  const questionMark = value.indexOf("?");
  const numberSign = value.indexOf("#");
  const slash = value.indexOf("/");
  if (
    colon === -1 ||
    (slash !== -1 && colon > slash) ||
    (questionMark !== -1 && colon > questionMark) ||
    (numberSign !== -1 && colon > numberSign) ||
    safeProtocol.test(value.slice(0, colon))
  ) {
    return value;
  }
  return "";
}

/** 元素树 LRU 缓存：条目数与累计字符双预算（元素树内存为数倍文本量，防单条巨文吃满） */
const CACHE_MAX_ENTRIES = 120;
const CACHE_MAX_CHARS = 2_000_000;
const CACHE_SKIP_CHARS = 300_000;
const elementCache = new Map<string, ReactNode>();
let cachedChars = 0;

function cacheGet(text: string): ReactNode | undefined {
  const hit = elementCache.get(text);
  if (hit !== undefined) {
    // 触碰即刷新 LRU 位次
    elementCache.delete(text);
    elementCache.set(text, hit);
  }
  return hit;
}

function cacheSet(text: string, node: ReactNode): void {
  if (text.length > CACHE_SKIP_CHARS) return;
  while (
    (elementCache.size >= CACHE_MAX_ENTRIES || cachedChars + text.length > CACHE_MAX_CHARS) &&
    elementCache.size > 0
  ) {
    const oldestKey = elementCache.keys().next().value;
    if (oldestKey === undefined) break;
    elementCache.delete(oldestKey);
    cachedChars -= oldestKey.length;
  }
  elementCache.set(text, node);
  cachedChars += text.length;
}

/** 管线后处理（与 react-markdown post 一致）：raw → 纯文本；URL 属性过白名单 */
function transformTree(tree: Nodes): void {
  visit(tree, (node: Nodes, index: number | undefined, parent: Parents | undefined): number | undefined => {
    if (node.type === "raw" && parent && typeof index === "number") {
      parent.children[index] = { type: "text", value: node.value };
      return index;
    }
    if (node.type === "element") {
      const element: Element = node;
      for (const key in urlAttributes) {
        if (Object.hasOwn(urlAttributes, key) && Object.hasOwn(element.properties, key)) {
          const test = urlAttributes[key];
          if (test === null || test.includes(element.tagName)) {
            element.properties[key] = sanitizeUrl(String(element.properties[key] ?? ""));
          }
        }
      }
    }
    return undefined;
  });
  linkifyPaths(tree);
}

// ---- 路径链接化（2026-12-01 聊天路径预览）----
// 文本节点按 path-detect 切分，路径片段换成 <file-path> 元素（组件渲染链接 + 常显图标）；
// 行内代码（反引号）整体是路径时同样换成 <file-path>（模型输出路径大多带反引号，高精度通道）。
// 不动链接/代码块/脚本内部的文本：a 内不嵌链接，pre 内是代码不是路径，button 内是既有交互。
const PATH_SKIP_ANCESTORS = new Set(["a", "code", "pre", "script", "style", "textarea", "button", "file-path"]);

function filePathElement(raw: string): Element {
  return { type: "element", tagName: "file-path", properties: { raw }, children: [{ type: "text", value: raw }] };
}

function linkifyPaths(tree: Nodes): void {
  const walk = (node: Root | Element, ancestors: readonly string[]): void => {
    const next: ElementContent[] = [];
    for (const child of node.children as ElementContent[]) {
      if (child.type === "text") {
        if (ancestors.some((a) => PATH_SKIP_ANCESTORS.has(a))) {
          next.push(child);
          continue;
        }
        for (const seg of splitFilePaths((child as Text).value)) {
          next.push(seg.type === "text" ? { type: "text", value: seg.value } : filePathElement(seg.value));
        }
        continue;
      }
      if (child.type === "element") {
        const el = child as Element;
        if (el.tagName === "code" && !ancestors.includes("pre") && !ancestors.includes("a")) {
          const only = el.children.length === 1 && el.children[0].type === "text" ? (el.children[0] as Text).value.trim() : "";
          const info = only !== "" ? detectPath(only) : null;
          if (info !== null && info.raw === only) {
            next.push(filePathElement(only));
            continue;
          }
        }
        walk(el, [...ancestors, el.tagName]);
      }
      next.push(child);
    }
    if (node.type === "root") (node as Root).children = next as Root["children"];
    else (node as Element).children = next;
  };
  walk(tree as Root | Element, []);
}

/** 文本 → React 元素树（带缓存）。语义与 react-markdown v10 默认配置一致。 */
export function renderMarkdownCached(text: string): ReactNode {
  const hit = cacheGet(text);
  if (hit !== undefined) return hit;
  const file = new VFile();
  file.value = text;
  const tree = processor.runSync(processor.parse(file), file);
  transformTree(tree);
  const elements = toJsxRuntime(tree, {
    Fragment,
    components: markdownComponents,
    development: false,
    ignoreInvalidStyle: true,
    jsx: jsx as unknown as ToJsxOptions["jsx"],
    jsxs: jsxs as unknown as ToJsxOptions["jsxs"],
    passKeys: true,
    passNode: true,
  });
  cacheSet(text, elements);
  return elements;
}

export const Markdown = memo(function Markdown({ text, live = false }: { text: string; live?: boolean }) {
  const deferred = useDeferredValue(text);
  // 300ms：长文流式 re-parse 单次即超 50ms 长任务线，节流优先压频率（todo 16 结论保留）
  const display = useThrottledValue(deferred, 300, live);
  return <div className="md-body text-sm leading-relaxed">{renderMarkdownCached(display)}</div>;
});
