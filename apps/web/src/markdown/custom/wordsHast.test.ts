import { toHtml } from "hast-util-to-html";
import { describe, expect, it } from "vite-plus/test";
import { wordsHast } from "../wordsHast";

const wordsHtml = (markdown: string) =>
  toHtml(
    wordsHast(markdown, {
      math: false,
      breaks: false,
      escapeHtml: false,
      insights: false,
      extensions: {},
    }),
  );

describe("CJK strong repair", () => {
  it("repairs CJK punctuation bold spans left unparsed by CommonMark", () => {
    expect(wordsHtml("- **沙滩及其他低矮水岸：**地面从水线开始向下倾斜。")).toContain(
      "<strong>沙滩及其他低矮水岸：</strong>地面从水线开始向下倾斜。",
    );
    expect(wordsHtml("**先说明一个注意事项。**我是在 all01t 上评估的。")).toContain(
      "<strong>先说明一个注意事项。</strong>我是在 all01t 上评估的。",
    );
    expect(wordsHtml("- **核心：**我们检查了**“边缘”**情况。")).toContain(
      "<strong>核心：</strong>我们检查了<strong>“边缘”</strong>情况。",
    );
    const inlineCodeBoldHtml = wordsHtml("- **`GameMode`：**保存规则");
    expect(inlineCodeBoldHtml).toContain("<strong>");
    expect(inlineCodeBoldHtml).toContain(">GameMode</code>：");
    expect(inlineCodeBoldHtml).not.toContain("**");
    expect(wordsHtml("保留 `**中文：**测试` 里的星号")).toContain(">**中文：**测试</code>");
  });
});
