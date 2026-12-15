/**
 * Post-parse CJK `**strong**` recovery for both MDAST (`remarkCjkStrong`, used by
 * `markdownPipeline.ts` and mobile `markdownDocument.ts`) and HAST (`repairCjkStrongInHast`, used
 * by web `wordsHast.ts`). Repairs bold spans CommonMark rejects around CJK punctuation.
 */
import type { Element as HastElement, Root as HastRoot } from "hast";
import type { PhrasingContent, Root, Text } from "mdast";

const CJK_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF00-\uFFEF\u2018-\u201F]/u;
const CJK_TRAIL_RE = /[\u3001-\u303F\uFF01-\uFF65\u2019\u201D]$/u;
const CJK_LEAD_RE = /^[\u3008-\u301B\uFF08\uFF3B\uFF5B\u2018\u201C]/u;
const WS_RE = /\s/u;
const BREAK_RE = /[\r\n]/;

type Marker = readonly [number, number];
type AnyNode = {
  type: string;
  value?: string;
  tagName?: string;
  position?: Text["position"];
  children?: AnyNode[];
};
type TextNode = AnyNode & { type: "text"; value: string };
type Adapter = {
  skip: (n: AnyNode) => boolean;
  isStrong: (n: AnyNode) => boolean;
  makeStrong: (children: AnyNode[]) => AnyNode;
  nonTextEdge: (n: AnyNode, side: "start" | "end") => string | null;
  hasBreak: (n: AnyNode) => boolean;
  hasCjk: (n: AnyNode) => boolean;
  isEscaped?: (n: TextNode, offset: number) => boolean;
};
const isText = (n: AnyNode | undefined): n is TextNode => n?.type === "text";
const makeText = (value: string): TextNode => ({ type: "text", value });
const endChar = (s: string, side: "start" | "end") => (side === "start" ? s[0] : s.at(-1)) ?? null;

// Fast-paths when raw slice length matches decoded text length (no backslash escapes present);
// otherwise walks raw markdown to detect `\*` so escaped delimiters are never promoted to strong.
function isEscapedInSource(node: TextNode, offset: number, source?: string): boolean {
  const [s, e] = [node.position?.start.offset, node.position?.end.offset];
  if (!source || s === undefined || e === undefined || e - s === node.value.length) return false;
  const raw = source.slice(s, e);
  for (let i = 0, pos = 0; i < raw.length; i += 1, pos += 1) {
    if (raw[i] === "\\" && i + 1 < raw.length) {
      if (pos === offset && raw[i + 1] === "*") return true;
      i += 1;
    } else if (pos === offset) return false;
  }
  return false;
}

const sliceRange = (
  children: readonly AnyNode[],
  c0: number,
  o0: number,
  c1: number,
  o1: number,
): AnyNode[] => {
  if (c0 === c1) {
    return c0 < children.length && o1 > o0
      ? [makeText((children[c0] as TextNode).value.slice(o0, o1))]
      : [];
  }
  const first = children[c0]!;
  const rest = isText(first) ? first.value.slice(o0) : undefined;
  const head = isText(first) ? (rest ? [makeText(rest)] : []) : [first];
  const tail =
    c1 < children.length && o1 > 0 ? [makeText((children[c1] as TextNode).value.slice(0, o1))] : [];
  return [...head, ...children.slice(c0 + 1, c1), ...tail];
};

const adjacentChar = (
  children: readonly AnyNode[],
  [ci, off]: Marker,
  after: boolean,
  a: Adapter,
): string | null => {
  const { value } = children[ci] as TextNode;
  if (after && off + 2 < value.length) return value[off + 2]!;
  if (!after && off > 0) return value[off - 1]!;
  const nb = children[ci + (after ? 1 : -1)];
  const side = after ? "start" : "end";
  return !nb ? null : isText(nb) ? endChar(nb.value, side) : a.nonTextEdge(nb, side);
};

function buildStrong(span: AnyNode[], a: Adapter): AnyNode[] {
  // CommonMark can pair closing `**` of `**A：**` with opening `**` of `**“C”**`; invert it back.
  const idx = span.findIndex(a.isStrong);
  const [prev, next] = idx > 0 ? [span[idx - 1], span[idx + 1]] : [undefined, undefined];
  return idx > 0 &&
    idx < span.length - 1 &&
    !span.slice(idx + 1).some(a.isStrong) &&
    isText(prev) &&
    CJK_TRAIL_RE.test(prev.value) &&
    isText(next) &&
    CJK_LEAD_RE.test(next.value)
    ? [
        a.makeStrong(span.slice(0, idx)),
        ...(span[idx]!.children ?? []),
        a.makeStrong(span.slice(idx + 1)),
      ]
    : [a.makeStrong(span)];
}

// Scans exact `**` text runs (ignoring `*` or `***`), enforces non-whitespace interior edges and
// no line breaks inside a span, and only rewrites pairs adjacent to or containing CJK characters
// so standard Latin CommonMark flanking behavior stays untouched.
function rewriteChildren(children: AnyNode[], a: Adapter): AnyNode[] {
  const markers: Marker[] = [];
  for (let ci = 0; ci < children.length; ci += 1) {
    const child = children[ci]!;
    if (!isText(child) || !child.value.includes("**")) continue;
    for (const m of child.value.matchAll(/\*+/g)) {
      if (m[0].length === 2 && !a.isEscaped?.(child, m.index)) markers.push([ci, m.index]);
    }
  }
  if (markers.length < 2) return children;
  const pairs: Array<readonly [Marker, Marker, AnyNode[]]> = [];
  for (let i = 0; i < markers.length - 1;) {
    const open = markers[i]!;
    const afterOpen = adjacentChar(children, open, true, a);
    let nextIdx = i + 1;
    if (afterOpen && !WS_RE.test(afterOpen)) {
      for (let j = i + 1; j < markers.length; j += 1) {
        const close = markers[j]!;
        const span = sliceRange(children, open[0], open[1] + 2, close[0], close[1]);
        if (span.some(a.hasBreak)) break;
        const beforeClose = adjacentChar(children, close, false, a);
        if (
          !beforeClose ||
          WS_RE.test(beforeClose) ||
          (open[0] === close[0] && close[1] === open[1] + 2)
        ) {
          continue;
        }
        const [beforeOpen, afterClose] = [
          adjacentChar(children, open, false, a),
          adjacentChar(children, close, true, a),
        ];
        if (
          (beforeOpen && CJK_RE.test(beforeOpen)) ||
          (afterClose && CJK_RE.test(afterClose)) ||
          span.some(a.hasCjk)
        ) {
          pairs.push([open, close, span]);
          nextIdx = j + 1;
          break;
        }
      }
    }
    i = nextIdx;
  }
  if (pairs.length === 0) return children;
  const out: AnyNode[] = [];
  let [curC, curO] = [0, 0];
  for (const [open, close, span] of pairs) {
    out.push(...sliceRange(children, curC, curO, open[0], open[1]), ...buildStrong(span, a));
    [curC, curO] = [close[0], close[1] + 2];
  }
  return [...out, ...sliceRange(children, curC, curO, children.length, 0)];
}

// Post-order traversal lets nested containers settle before rewriting parent sibling runs.
function visitTree(node: AnyNode, a: Adapter): void {
  if (a.skip(node) || !Array.isArray(node.children)) return;
  for (const child of node.children) visitTree(child, a);
  node.children = rewriteChildren(node.children, a);
}

const SKIP_MDAST = new Set(["code", "inlineCode", "html", "strong"]);
const SKIP_HAST = new Set("code pre strong svg math script style kbd samp var textarea".split(" "));
export const remarkCjkStrong = () => (tree: Root, file?: { value?: unknown }) => {
  const source = typeof file?.value === "string" ? file.value : undefined;
  visitTree(tree as unknown as AnyNode, {
    skip: (n) => SKIP_MDAST.has(n.type),
    isStrong: (n) => n.type === "strong",
    makeStrong: (children) => ({ type: "strong", children }) as unknown as PhrasingContent,
    nonTextEdge: (n, side) =>
      n.type === "break"
        ? null
        : n.type === "inlineCode"
          ? (endChar(n.value ?? "", side) ?? "`")
          : "x",
    hasBreak: (n) => n.type === "break" || (isText(n) && BREAK_RE.test(n.value)),
    hasCjk: (n) => isText(n) && CJK_RE.test(n.value),
    isEscaped: (n, off) => isEscapedInSource(n, off, source),
  });
};
const hastHas = (n: AnyNode, re: RegExp, br?: boolean): boolean =>
  isText(n)
    ? re.test(n.value)
    : n.type === "element" &&
      ((!!br && n.tagName === "br") || (n.children?.some((c) => hastHas(c, re, br)) ?? false));
const HAST_ADAPTER: Adapter = {
  skip: (n) => n.type === "element" && SKIP_HAST.has(n.tagName ?? ""),
  isStrong: (n) => n.type === "element" && n.tagName === "strong",
  makeStrong: (children) =>
    ({ type: "element", tagName: "strong", properties: {}, children }) as unknown as HastElement,
  nonTextEdge: (n) => (n.type === "element" && n.tagName !== "br" ? "x" : null),
  hasBreak: (n) => hastHas(n, BREAK_RE, true),
  hasCjk: (n) => hastHas(n, CJK_RE),
};
export const repairCjkStrongInHast = (tree: HastRoot): void =>
  visitTree(tree as unknown as AnyNode, HAST_ADAPTER);
