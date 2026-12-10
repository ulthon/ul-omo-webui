import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/** 计划 webui-no-full-fetch todo 7 静态守卫：整份拉取入口已删除，禁止回潮。 */

const FULL_FETCH_TOKENS = [
  "full: true",
  "full:true",
  "fetchFull",
  "refetchFull",
  "deferFullReplace",
  "full?: boolean",
] as const;

/** 去除 // 行注释与块注释（含 JSDoc）后扫描违禁 token；纯函数可注入样本。 */
export function findFullFetchViolations(
  sources: Array<{ file: string; text: string }>,
): Array<{ file: string; token: string }> {
  const violations: Array<{ file: string; token: string }> = [];
  for (const { file, text } of sources) {
    const stripped = stripComments(text);
    for (const token of FULL_FETCH_TOKENS) {
      if (stripped.includes(token)) violations.push({ file, token });
    }
  }
  return violations;
}

function stripComments(text: string): string {
  let out = "";
  let i = 0;
  let n = text.length;
  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      while (i < n && text[i] !== "\n") i++;
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function collectSources(dir: string): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [];
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, name.name);
    if (name.isDirectory()) {
      if (name.name === "__tests__") continue;
      out.push(...collectSources(full));
    } else if (/\.tsx?$/.test(name.name) && !name.name.includes(".test.")) {
      out.push({ file: full, text: readFileSync(full, "utf8") });
    }
  }
  return out;
}

const webRoot = path.resolve(__dirname, "..", "..");

describe("no-full-fetch guard", () => {
  it("real tree has zero full-fetch violations", () => {
    const violations = findFullFetchViolations(collectSources(webRoot));
    expect(violations).toEqual([]);
  });

  it("listMessages signature in api.ts carries no full option", () => {
    const api = readFileSync(path.join(webRoot, "lib", "api.ts"), "utf8");
    const stripped = stripComments(api);
    const m = stripped.match(/listMessages\([\s\S]*?\): Promise<MessagesPage>/);
    expect(m).not.toBeNull();
    expect(m![0]).not.toContain("full");
  });

  it("reports full: true in code but not inside comments", () => {
    const reported = findFullFetchViolations([
      { file: "sample.ts", text: "api.listMessages(id, { full: true });" },
    ]);
    expect(reported).toEqual([{ file: "sample.ts", token: "full: true" }]);

    const commented = findFullFetchViolations([
      { file: "commented.ts", text: "// api.listMessages(id, { full: true });\nconst x = 1;" },
    ]);
    expect(commented).toEqual([]);
  });

  it("reports full: true inside a string literal (not comment-masked)", () => {
    const reported = findFullFetchViolations([
      { file: "str.ts", text: 'const s = "full: true";' },
    ]);
    expect(reported).toEqual([{ file: "str.ts", token: "full: true" }]);
  });
});
