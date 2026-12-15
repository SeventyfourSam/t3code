import type {
  Element as HastElement,
  ElementContent as HastElementContent,
  Root as HastRoot,
  RootContent as HastRootContent,
} from "hast";
import type { Parent, PhrasingContent, Root, Strong, Text } from "mdast";

const CJK_OR_FULLWIDTH_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF00-\uFFEF\u2018-\u201F]/u;
const CJK_TRAILING_PUNCT_RE = /[\u3001-\u303F\uFF01-\uFF65\u2019\u201D]$/u;
const CJK_LEADING_PUNCT_RE = /^[\u3008-\u301B\uFF08\uFF3B\uFF5B\u2018\u201C]/u;
const WHITESPACE_RE = /\s/u;
const LINE_BREAK_RE = /[\r\n]/;

interface Marker {
  readonly childIndex: number;
  readonly offset: number;
}

type TextLike = { readonly type: "text"; readonly value: string };

interface TreeAdapter<N> {
  readonly isText: (node: N) => node is N & TextLike;
  readonly makeText: (value: string) => N;
  readonly isStrong: (node: N) => boolean;
  readonly strongChildren: (node: N) => ReadonlyArray<N>;
  readonly makeStrong: (children: N[]) => N;
  readonly edgeChar: (node: N | undefined, side: "start" | "end") => string | null;
  readonly hasBreak: (node: N) => boolean;
  readonly hasCjk: (node: N) => boolean;
  readonly isEscaped?: (node: N & TextLike, offset: number) => boolean;
}

function isEscapedInSource(node: Text, offsetInValue: number, source: string | undefined): boolean {
  if (source === undefined || node.position?.start.offset === undefined) return false;
  const rawStart = node.position.start.offset;
  const rawEnd = node.position.end.offset;
  if (rawEnd === undefined || rawEnd - rawStart === node.value.length) return false;
  const rawSlice = source.slice(rawStart, rawEnd);
  for (let i = 0, valuePos = 0; i < rawSlice.length; i += 1, valuePos += 1) {
    if (rawSlice[i] === "\\" && i + 1 < rawSlice.length) {
      if (valuePos === offsetInValue && rawSlice[i + 1] === "*") return true;
      i += 1;
    } else if (valuePos === offsetInValue) {
      return false;
    }
  }
  return false;
}

function collectMarkers<N>(children: ReadonlyArray<N>, adapter: TreeAdapter<N>): Marker[] {
  const markers: Marker[] = [];
  for (let childIndex = 0; childIndex < children.length; childIndex += 1) {
    const child = children[childIndex]!;
    if (!adapter.isText(child)) continue;
    const { value } = child;
    for (let i = value.indexOf("**"); i !== -1;) {
      const prevStar = i > 0 && value[i - 1] === "*";
      const nextStar = i + 2 < value.length && value[i + 2] === "*";
      if (!prevStar && !nextStar && !adapter.isEscaped?.(child, i)) {
        markers.push({ childIndex, offset: i });
        i = value.indexOf("**", i + 2);
      } else {
        let end = i + 2;
        while (end < value.length && value[end] === "*") end += 1;
        i = value.indexOf("**", end);
      }
    }
  }
  return markers;
}

function adjacentChar<N>(
  children: ReadonlyArray<N>,
  marker: Marker,
  dir: "before" | "after",
  adapter: TreeAdapter<N>,
): string | null {
  const { value } = children[marker.childIndex] as TextLike;
  if (dir === "after") {
    return marker.offset + 2 < value.length
      ? value[marker.offset + 2]!
      : adapter.edgeChar(children[marker.childIndex + 1], "start");
  }
  return marker.offset > 0
    ? value[marker.offset - 1]!
    : adapter.edgeChar(children[marker.childIndex - 1], "end");
}

function spanMatches<N>(
  children: ReadonlyArray<N>,
  open: Marker,
  close: Marker,
  testText: (s: string) => boolean,
  testNode: (node: N) => boolean,
): boolean {
  const openText = (children[open.childIndex] as TextLike).value;
  if (open.childIndex === close.childIndex) {
    return testText(openText.slice(open.offset + 2, close.offset));
  }
  if (testText(openText.slice(open.offset + 2))) return true;
  for (let i = open.childIndex + 1; i < close.childIndex; i += 1) {
    if (testNode(children[i]!)) return true;
  }
  return testText((children[close.childIndex] as TextLike).value.slice(0, close.offset));
}

function sliceSpan<N>(
  children: ReadonlyArray<N>,
  open: Marker,
  close: Marker,
  adapter: TreeAdapter<N>,
): N[] {
  const result: N[] = [];
  const pushText = (value: string) => {
    if (value.length > 0) result.push(adapter.makeText(value));
  };
  const openText = (children[open.childIndex] as TextLike).value;
  if (open.childIndex === close.childIndex) {
    pushText(openText.slice(open.offset + 2, close.offset));
    return result;
  }
  pushText(openText.slice(open.offset + 2));
  for (let i = open.childIndex + 1; i < close.childIndex; i += 1) result.push(children[i]!);
  pushText((children[close.childIndex] as TextLike).value.slice(0, close.offset));
  return result;
}

function buildStrongNodes<N>(spanChildren: N[], adapter: TreeAdapter<N>): N[] {
  // CommonMark can pair the closing `**` of `**A：**` with the opening `**` of `**“C”**`;
  // invert that mispaired single `strong` node back into two bold spans.
  const strongIndex = spanChildren.findIndex(adapter.isStrong);
  if (strongIndex !== -1) {
    const hasSecond = spanChildren.some((c, idx) => idx > strongIndex && adapter.isStrong(c));
    const before = spanChildren.slice(0, strongIndex);
    const after = spanChildren.slice(strongIndex + 1);
    const lastBefore = before.at(-1);
    const firstAfter = after[0];
    if (
      !hasSecond &&
      before.length > 0 &&
      after.length > 0 &&
      lastBefore !== undefined &&
      firstAfter !== undefined &&
      adapter.isText(lastBefore) &&
      CJK_TRAILING_PUNCT_RE.test(lastBefore.value) &&
      adapter.isText(firstAfter) &&
      CJK_LEADING_PUNCT_RE.test(firstAfter.value)
    ) {
      return [
        adapter.makeStrong(before),
        ...adapter.strongChildren(spanChildren[strongIndex]!),
        adapter.makeStrong(after),
      ];
    }
  }
  return [adapter.makeStrong(spanChildren)];
}

function rewriteChildren<N>(children: N[], adapter: TreeAdapter<N>): N[] {
  if (!children.some((c) => adapter.isText(c) && c.value.includes("**"))) return children;
  const markers = collectMarkers(children, adapter);
  if (markers.length < 2) return children;

  const pairs: Array<{ readonly open: Marker; readonly close: Marker }> = [];
  for (let idx = 0; idx < markers.length - 1;) {
    const open = markers[idx]!;
    const afterOpen = adjacentChar(children, open, "after", adapter);
    if (afterOpen === null || WHITESPACE_RE.test(afterOpen)) {
      idx += 1;
      continue;
    }
    let matched = -1;
    for (let j = idx + 1; j < markers.length; j += 1) {
      const close = markers[j]!;
      if (spanMatches(children, open, close, (s) => LINE_BREAK_RE.test(s), adapter.hasBreak)) break;
      const beforeClose = adjacentChar(children, close, "before", adapter);
      if (beforeClose === null || WHITESPACE_RE.test(beforeClose)) continue;
      if (open.childIndex === close.childIndex && close.offset === open.offset + 2) continue;
      const beforeOpen = adjacentChar(children, open, "before", adapter);
      const afterClose = adjacentChar(children, close, "after", adapter);
      if (
        (beforeOpen !== null && CJK_OR_FULLWIDTH_RE.test(beforeOpen)) ||
        (afterClose !== null && CJK_OR_FULLWIDTH_RE.test(afterClose)) ||
        spanMatches(children, open, close, (s) => CJK_OR_FULLWIDTH_RE.test(s), adapter.hasCjk)
      ) {
        matched = j;
        break;
      }
    }
    if (matched !== -1) {
      pairs.push({ open, close: markers[matched]! });
      idx = matched + 1;
    } else {
      idx += 1;
    }
  }
  if (pairs.length === 0) return children;

  const output: N[] = [];
  let cursorChild = 0;
  let cursorOffset = 0;
  const pushSlice = (endChild: number, endOffset: number) => {
    while (cursorChild < endChild) {
      const node = children[cursorChild]!;
      if (adapter.isText(node)) {
        const rest = node.value.slice(cursorOffset);
        if (rest.length > 0) output.push(adapter.makeText(rest));
      } else {
        output.push(node);
      }
      cursorChild += 1;
      cursorOffset = 0;
    }
    if (endChild < children.length && endOffset > cursorOffset) {
      const node = children[endChild] as TextLike;
      output.push(adapter.makeText(node.value.slice(cursorOffset, endOffset)));
    }
    cursorChild = endChild;
    cursorOffset = endOffset;
  };

  for (const { open, close } of pairs) {
    pushSlice(open.childIndex, open.offset);
    output.push(...buildStrongNodes(sliceSpan(children, open, close, adapter), adapter));
    cursorChild = close.childIndex;
    cursorOffset = close.offset + 2;
  }
  pushSlice(children.length, 0);
  return output;
}

const SKIP_MDAST_TYPES = new Set(["code", "inlineCode", "html", "strong"]);

export function remarkCjkStrong() {
  return (tree: Root, file?: { value?: unknown }) => {
    const source = typeof file?.value === "string" ? file.value : undefined;
    const adapter: TreeAdapter<PhrasingContent> = {
      isText: (n): n is Text => n.type === "text",
      makeText: (value) => ({ type: "text", value }),
      isStrong: (n) => n.type === "strong",
      strongChildren: (n) => (n as Strong).children,
      makeStrong: (children) => ({ type: "strong", children }),
      edgeChar: (node, side) => {
        if (!node || node.type === "break") return null;
        if (node.type === "text")
          return (side === "start" ? node.value[0] : node.value.at(-1)) ?? null;
        if (node.type === "inlineCode") {
          return (side === "start" ? node.value[0] : node.value.at(-1)) ?? "`";
        }
        return "x";
      },
      hasBreak: (n) => n.type === "break" || (n.type === "text" && LINE_BREAK_RE.test(n.value)),
      hasCjk: (n) => n.type === "text" && CJK_OR_FULLWIDTH_RE.test(n.value),
      isEscaped: (n, offset) => isEscapedInSource(n, offset, source),
    };
    const visit = (node: Parent) => {
      if (SKIP_MDAST_TYPES.has(node.type)) return;
      for (const child of node.children) {
        if ("children" in child && Array.isArray(child.children)) visit(child as Parent);
      }
      node.children = rewriteChildren(
        node.children as PhrasingContent[],
        adapter,
      ) as Parent["children"];
    };
    visit(tree);
  };
}

const SKIP_HAST_TAGS = new Set([
  "code",
  "pre",
  "strong",
  "svg",
  "math",
  "script",
  "style",
  "kbd",
  "samp",
  "var",
  "textarea",
]);

const hastHasCjk = (n: HastElementContent): boolean =>
  n.type === "text"
    ? CJK_OR_FULLWIDTH_RE.test(n.value)
    : n.type === "element" && n.children.some(hastHasCjk);

const hastHasBreak = (n: HastElementContent): boolean =>
  n.type === "text"
    ? LINE_BREAK_RE.test(n.value)
    : n.type === "element" && (n.tagName === "br" || n.children.some(hastHasBreak));

const HAST_ADAPTER: TreeAdapter<HastElementContent> = {
  isText: (n): n is HastElementContent & TextLike => n.type === "text",
  makeText: (value) => ({ type: "text", value }),
  isStrong: (n) => n.type === "element" && n.tagName === "strong",
  strongChildren: (n) => (n as HastElement).children,
  makeStrong: (children) => ({ type: "element", tagName: "strong", properties: {}, children }),
  edgeChar: (node, side) => {
    if (!node || (node.type === "element" && node.tagName === "br")) return null;
    if (node.type === "text") return (side === "start" ? node.value[0] : node.value.at(-1)) ?? null;
    return node.type === "element" ? "x" : null;
  },
  hasBreak: hastHasBreak,
  hasCjk: hastHasCjk,
};

export function repairCjkStrongInHast(tree: HastRoot): void {
  const visit = (node: HastRoot | HastElement) => {
    if (node.type === "element" && SKIP_HAST_TAGS.has(node.tagName)) return;
    for (const child of node.children) {
      if (child.type === "element") visit(child);
    }
    if (node.type === "element") {
      node.children = rewriteChildren(node.children, HAST_ADAPTER);
    } else {
      node.children = rewriteChildren(
        node.children as HastElementContent[],
        HAST_ADAPTER,
      ) as HastRootContent[];
    }
  };
  visit(tree);
}
