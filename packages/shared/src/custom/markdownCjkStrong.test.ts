import type { Element as HastElement, Root as HastRoot } from "hast";
import type { Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vite-plus/test";
import { remarkCjkStrong, repairCjkStrongInHast } from "../markdownCjkStrong.ts";

type NodeLike = { type: string; value?: string; tagName?: string; children?: readonly NodeLike[] };
const processor = unified().use(remarkParse).use(remarkGfm).use(remarkCjkStrong);
const ser = (n: NodeLike): string =>
  n.type === "text"
    ? (n.value ?? "")
    : n.type === "inlineCode"
      ? `<code>${n.value}</code>`
      : n.type === "code"
        ? `<pre>${n.value}</pre>`
        : n.type === "strong" || (n.type === "element" && n.tagName === "strong")
          ? `<strong>${(n.children ?? []).map(ser).join("")}</strong>`
          : (n.children ?? []).map(ser).join("");
const render = (md: string) =>
  (processor.runSync(processor.parse(md), md) as Root).children.map(ser).join("\n");
const b = (s: string) => `<strong>${s}</strong>`;
const check = (cases: ReadonlyArray<readonly [string, string]>) => {
  for (const [md, html] of cases) expect(render(md)).toBe(html);
};
describe("remarkCjkStrong", () => {
  it("renders bold spans ending with CJK punctuation followed by CJK text", () => {
    check([
      ["2. **锁定地面高度：**与网格体相邻", `${b("锁定地面高度：")}与网格体相邻`],
      ["**道路仍然属于地面层。**它们是必须贴合的", `${b("道路仍然属于地面层。")}它们是必须贴合的`],
      ["**渲染顺序（Z-order）**决定了遮挡关系", `${b("渲染顺序（Z-order）")}决定了遮挡关系`],
    ]);
  });
  it("renders bold spans with opening and closing CJK quotes adjacent to CJK text", () => {
    expect(render("在**“测试”**中验证")).toBe(`在${b("“测试”")}中验证`);
  });
  it("renders multiple bold spans in one paragraph and spans containing inline code", () => {
    check([
      ["**A：**一，**B：**二", `${b("A：")}一，${b("B：")}二`],
      ["- **核心：**我们检查了**“边缘”**情况。", `${b("核心：")}我们检查了${b("“边缘”")}情况。`],
      [
        "- **方案 `A`：**把“只有水面”改为新规则",
        `${b("方案 <code>A</code>：")}把“只有水面”改为新规则`,
      ],
    ]);
  });
  it("preserves inline code, fenced code blocks, escaped asterisks, and spaced operators", () => {
    check([
      ["`**锁定：**与`", "<code>**锁定：**与</code>"],
      ["```\n**锁定：**与\n```", "<pre>**锁定：**与</pre>"],
      ["\\*\\*锁定：\\*\\*与", "**锁定：**与"],
      ["计算 2 ** 3 ** 4 的结果", "计算 2 ** 3 ** 4 的结果"],
    ]);
  });
  it("repairs CJK bold spans and mispaired strong inversions in HAST trees", () => {
    const el = (tagName: string, children: HastElement["children"]): HastElement => ({
      type: "element",
      tagName,
      properties: {},
      children,
    });
    const t = (value: string) => ({ type: "text" as const, value });
    const tree: HastRoot = {
      type: "root",
      children: [el("p", [t("**核心："), el("strong", [t("我们检查了")]), t("“边缘”**情况。")])],
    };
    repairCjkStrongInHast(tree);
    expect(tree.children.map(ser).join("")).toBe(`${b("核心：")}我们检查了${b("“边缘”")}情况。`);
  });
});
