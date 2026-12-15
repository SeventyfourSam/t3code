import type {
  Element as HastElement,
  Root as HastRoot,
  RootContent as HastRootContent,
} from "hast";
import type { Root, RootContent, PhrasingContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vite-plus/test";
import { remarkCjkStrong, repairCjkStrongInHast } from "../markdownCjkStrong.ts";

function renderShape(markdown: string): string {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkCjkStrong);
  const tree = processor.runSync(processor.parse(markdown), markdown) as Root;
  const serialize = (node: Root | RootContent | PhrasingContent): string => {
    if (node.type === "text") return node.value;
    if (node.type === "inlineCode") return `<code>${node.value}</code>`;
    if (node.type === "code") return `<pre>${node.value}</pre>`;
    if (node.type === "strong") {
      return `<strong>${node.children.map(serialize).join("")}</strong>`;
    }
    if ("children" in node) {
      return node.children.map(serialize).join("");
    }
    return "";
  };
  return tree.children.map(serialize).join("\n");
}

describe("remarkCjkStrong", () => {
  it("renders bold spans ending with CJK punctuation followed by CJK text", () => {
    expect(renderShape("2. **锁定地面高度：**与网格体相邻")).toBe(
      "<strong>锁定地面高度：</strong>与网格体相邻",
    );
    expect(renderShape("**道路仍然属于地面层。**它们是必须贴合的")).toBe(
      "<strong>道路仍然属于地面层。</strong>它们是必须贴合的",
    );
    expect(renderShape("**渲染顺序（Z-order）**决定了遮挡关系")).toBe(
      "<strong>渲染顺序（Z-order）</strong>决定了遮挡关系",
    );
  });

  it("renders bold spans with opening and closing CJK quotes adjacent to CJK text", () => {
    expect(renderShape("在**“测试”**中验证")).toBe("在<strong>“测试”</strong>中验证");
  });

  it("renders multiple bold spans in one paragraph and spans containing inline code", () => {
    expect(renderShape("**A：**一，**B：**二")).toBe(
      "<strong>A：</strong>一，<strong>B：</strong>二",
    );
    expect(renderShape("- **核心：**我们检查了**“边缘”**情况。")).toBe(
      "<strong>核心：</strong>我们检查了<strong>“边缘”</strong>情况。",
    );
    expect(renderShape("- **方案 `A`：**把“只有水面”改为新规则")).toBe(
      "<strong>方案 <code>A</code>：</strong>把“只有水面”改为新规则",
    );
  });

  it("preserves inline code, fenced code blocks, escaped asterisks, and spaced operators", () => {
    expect(renderShape("`**锁定：**与`")).toBe("<code>**锁定：**与</code>");
    expect(renderShape("```\n**锁定：**与\n```")).toBe("<pre>**锁定：**与</pre>");
    expect(renderShape("\\*\\*锁定：\\*\\*与")).toBe("**锁定：**与");
    expect(renderShape("计算 2 ** 3 ** 4 的结果")).toBe("计算 2 ** 3 ** 4 的结果");
  });

  it("repairs CJK bold spans and mispaired strong inversions in HAST trees", () => {
    const tree: HastRoot = {
      type: "root",
      children: [
        {
          type: "element",
          tagName: "p",
          properties: {},
          children: [
            { type: "text", value: "**核心：" },
            {
              type: "element",
              tagName: "strong",
              properties: {},
              children: [{ type: "text", value: "我们检查了" }],
            },
            { type: "text", value: "“边缘”**情况。" },
          ],
        },
      ],
    };
    repairCjkStrongInHast(tree);
    const serializeHast = (node: HastRootContent): string =>
      node.type === "text"
        ? node.value
        : node.type === "element"
          ? node.tagName === "strong"
            ? `<strong>${node.children.map(serializeHast).join("")}</strong>`
            : (node as HastElement).children.map(serializeHast).join("")
          : "";
    expect(tree.children.map(serializeHast).join("")).toBe(
      "<strong>核心：</strong>我们检查了<strong>“边缘”</strong>情况。",
    );
  });
});
