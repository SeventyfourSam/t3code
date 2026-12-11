import type {
  Element as HastElement,
  ElementContent as HastElementContent,
  Root as HastRoot,
  RootContent as HastRootContent,
  Text as HastText,
} from "hast";
import type { Parent, PhrasingContent, Root, Strong, Text } from "mdast";

const CJK_OR_FULLWIDTH_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF00-\uFFEF\u2018-\u201F]/u;
const WHITESPACE_RE = /\s/u;

interface Marker {
  readonly childIndex: number;
  readonly offset: number;
}

function isEscapedInSource(node: Text, offsetInValue: number, source: string | undefined): boolean {
  if (source === undefined || node.position?.start.offset === undefined) return false;
  const rawStart = node.position.start.offset;
  const rawEnd = node.position.end.offset;
  if (rawEnd === undefined || rawEnd - rawStart === node.value.length) return false;
  // When raw source is longer than value, backslash escapes were stripped by remark-parse.
  const rawSlice = source.slice(rawStart, rawEnd);
  let valuePos = 0;
  for (let i = 0; i < rawSlice.length; i += 1) {
    const ch = rawSlice[i]!;
    if (ch === "\\" && i + 1 < rawSlice.length) {
      const next = rawSlice[i + 1]!;
      if (valuePos === offsetInValue && next === "*") {
        return true;
      }
      i += 1;
      valuePos += 1;
      continue;
    }
    if (valuePos === offsetInValue) {
      return false;
    }
    valuePos += 1;
  }
  return false;
}

function collectDoubleAsteriskMarkers(
  children: ReadonlyArray<PhrasingContent>,
  source: string | undefined,
): Marker[] {
  const markers: Marker[] = [];
  for (let childIndex = 0; childIndex < children.length; childIndex += 1) {
    const child = children[childIndex]!;
    if (child.type !== "text") continue;
    const value = child.value;
    let i = value.indexOf("**");
    while (i !== -1) {
      const prevIsStar = i > 0 && value[i - 1] === "*";
      const nextIsStar = i + 2 < value.length && value[i + 2] === "*";
      if (!prevIsStar && !nextIsStar && !isEscapedInSource(child, i, source)) {
        markers.push({ childIndex, offset: i });
        i = value.indexOf("**", i + 2);
      } else {
        // Skip the entire run of 3+ asterisks.
        let end = i + 2;
        while (end < value.length && value[end] === "*") end += 1;
        i = value.indexOf("**", end);
      }
    }
  }
  return markers;
}

function charAfterMarker(children: ReadonlyArray<PhrasingContent>, marker: Marker): string | null {
  const text = children[marker.childIndex] as Text;
  if (marker.offset + 2 < text.value.length) {
    return text.value[marker.offset + 2]!;
  }
  const next = children[marker.childIndex + 1];
  if (!next || next.type === "break") return null;
  if (next.type === "text") return next.value[0] ?? null;
  if (next.type === "inlineCode") return next.value[0] ?? "`";
  return "x";
}

function charBeforeMarker(children: ReadonlyArray<PhrasingContent>, marker: Marker): string | null {
  const text = children[marker.childIndex] as Text;
  if (marker.offset > 0) {
    return text.value[marker.offset - 1]!;
  }
  const prev = children[marker.childIndex - 1];
  if (!prev || prev.type === "break") return null;
  if (prev.type === "text") return prev.value[prev.value.length - 1] ?? null;
  if (prev.type === "inlineCode") return prev.value[prev.value.length - 1] ?? "`";
  return "x";
}

function spanContainsLineBreak(
  children: ReadonlyArray<PhrasingContent>,
  open: Marker,
  close: Marker,
): boolean {
  if (open.childIndex === close.childIndex) {
    const text = (children[open.childIndex] as Text).value.slice(open.offset + 2, close.offset);
    return text.includes("\n") || text.includes("\r");
  }
  const firstTail = (children[open.childIndex] as Text).value.slice(open.offset + 2);
  if (firstTail.includes("\n") || firstTail.includes("\r")) return true;
  for (let i = open.childIndex + 1; i < close.childIndex; i += 1) {
    const node = children[i]!;
    if (node.type === "break") return true;
    if (node.type === "text" && (node.value.includes("\n") || node.value.includes("\r"))) {
      return true;
    }
  }
  const lastHead = (children[close.childIndex] as Text).value.slice(0, close.offset);
  return lastHead.includes("\n") || lastHead.includes("\r");
}

function spanHasCjkContext(
  children: ReadonlyArray<PhrasingContent>,
  open: Marker,
  close: Marker,
): boolean {
  const beforeOpen = charBeforeMarker(children, open);
  if (beforeOpen && CJK_OR_FULLWIDTH_RE.test(beforeOpen)) return true;
  const afterClose = charAfterMarker(children, close);
  if (afterClose && CJK_OR_FULLWIDTH_RE.test(afterClose)) return true;

  if (open.childIndex === close.childIndex) {
    const inner = (children[open.childIndex] as Text).value.slice(open.offset + 2, close.offset);
    return CJK_OR_FULLWIDTH_RE.test(inner);
  }
  if (CJK_OR_FULLWIDTH_RE.test((children[open.childIndex] as Text).value.slice(open.offset + 2))) {
    return true;
  }
  for (let i = open.childIndex + 1; i < close.childIndex; i += 1) {
    const node = children[i]!;
    if (node.type === "text" && CJK_OR_FULLWIDTH_RE.test(node.value)) return true;
  }
  return CJK_OR_FULLWIDTH_RE.test(
    (children[close.childIndex] as Text).value.slice(0, close.offset),
  );
}

function sliceSpanChildren(
  children: ReadonlyArray<PhrasingContent>,
  open: Marker,
  close: Marker,
): PhrasingContent[] {
  const result: PhrasingContent[] = [];
  if (open.childIndex === close.childIndex) {
    const value = (children[open.childIndex] as Text).value.slice(open.offset + 2, close.offset);
    if (value.length > 0) result.push({ type: "text", value });
    return result;
  }
  const head = (children[open.childIndex] as Text).value.slice(open.offset + 2);
  if (head.length > 0) result.push({ type: "text", value: head });
  for (let i = open.childIndex + 1; i < close.childIndex; i += 1) {
    result.push(children[i]!);
  }
  const tail = (children[close.childIndex] as Text).value.slice(0, close.offset);
  if (tail.length > 0) result.push({ type: "text", value: tail });
  return result;
}

function rewritePhrasingChildren(
  children: PhrasingContent[],
  source: string | undefined,
): PhrasingContent[] {
  let hasDoubleStar = false;
  for (const child of children) {
    if (child.type === "text" && child.value.includes("**")) {
      hasDoubleStar = true;
      break;
    }
  }
  if (!hasDoubleStar) return children;

  const markers = collectDoubleAsteriskMarkers(children, source);
  if (markers.length < 2) return children;

  const pairs: Array<{ readonly open: Marker; readonly close: Marker }> = [];
  let idx = 0;
  while (idx < markers.length - 1) {
    const open = markers[idx]!;
    const afterOpen = charAfterMarker(children, open);
    if (afterOpen === null || WHITESPACE_RE.test(afterOpen)) {
      idx += 1;
      continue;
    }

    let matchedCloseIdx = -1;
    for (let j = idx + 1; j < markers.length; j += 1) {
      const close = markers[j]!;
      if (spanContainsLineBreak(children, open, close)) break;
      const beforeClose = charBeforeMarker(children, close);
      if (beforeClose === null || WHITESPACE_RE.test(beforeClose)) continue;
      if (open.childIndex === close.childIndex && close.offset === open.offset + 2) continue;
      if (spanHasCjkContext(children, open, close)) {
        matchedCloseIdx = j;
        break;
      }
    }

    if (matchedCloseIdx !== -1) {
      pairs.push({ open, close: markers[matchedCloseIdx]! });
      idx = matchedCloseIdx + 1;
    } else {
      idx += 1;
    }
  }

  if (pairs.length === 0) return children;

  const output: PhrasingContent[] = [];
  let cursorChild = 0;
  let cursorOffset = 0;

  const pushSlice = (endChild: number, endOffset: number) => {
    while (cursorChild < endChild) {
      const node = children[cursorChild]!;
      if (node.type === "text") {
        const rest = node.value.slice(cursorOffset);
        if (rest.length > 0) output.push({ type: "text", value: rest });
      } else {
        output.push(node);
      }
      cursorChild += 1;
      cursorOffset = 0;
    }
    if (endChild < children.length && endOffset > cursorOffset) {
      const node = children[endChild] as Text;
      output.push({ type: "text", value: node.value.slice(cursorOffset, endOffset) });
    }
    cursorChild = endChild;
    cursorOffset = endOffset;
  };

  for (const { open, close } of pairs) {
    pushSlice(open.childIndex, open.offset);
    const spanChildren = sliceSpanChildren(children, open, close);
    const strongIndex = spanChildren.findIndex((child): child is Strong => child.type === "strong");
    if (strongIndex !== -1) {
      const hasSecondStrong = spanChildren.some(
        (child, index) => index > strongIndex && child.type === "strong",
      );
      const before = spanChildren.slice(0, strongIndex);
      const middle = spanChildren[strongIndex] as Strong;
      const after = spanChildren.slice(strongIndex + 1);
      const lastBefore = before.at(-1);
      const firstAfter = after[0];
      if (
        !hasSecondStrong &&
        before.length > 0 &&
        after.length > 0 &&
        lastBefore?.type === "text" &&
        CJK_TRAILING_PUNCT_RE.test(lastBefore.value) &&
        firstAfter?.type === "text" &&
        CJK_LEADING_PUNCT_RE.test(firstAfter.value)
      ) {
        output.push({ type: "strong", children: before }, ...middle.children, {
          type: "strong",
          children: after,
        });
        cursorChild = close.childIndex;
        cursorOffset = close.offset + 2;
        continue;
      }
    }
    const strongNode: Strong = {
      type: "strong",
      children: spanChildren,
    };
    output.push(strongNode);
    cursorChild = close.childIndex;
    cursorOffset = close.offset + 2;
  }

  pushSlice(children.length, 0);
  return output;
}

const SKIP_NODE_TYPES = new Set(["code", "inlineCode", "html", "strong"]);

/**
 * Repairs `**...**` bold spans that CommonMark leaves unparsed when full-width CJK punctuation
 * (such as `：`, `。`, `）`, `”`) sits inside `**` directly adjacent to CJK characters without spaces.
 */
export function remarkCjkStrong() {
  return (tree: Root, file?: { value?: unknown }) => {
    const source = typeof file?.value === "string" ? file.value : undefined;
    const visit = (node: Parent) => {
      if (SKIP_NODE_TYPES.has(node.type)) return;
      for (const child of node.children) {
        if ("children" in child && Array.isArray(child.children)) {
          visit(child as Parent);
        }
      }
      node.children = rewritePhrasingChildren(
        node.children as PhrasingContent[],
        source,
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

const CJK_TRAILING_PUNCT_RE = /[\u3001-\u303F\uFF01-\uFF65\u2019\u201D]$/u;
const CJK_LEADING_PUNCT_RE = /^[\u3008-\u301B\uFF08\uFF3B\uFF5B\u2018\u201C]/u;

function hastNodeHasCjk(node: HastElementContent): boolean {
  if (node.type === "text") return CJK_OR_FULLWIDTH_RE.test(node.value);
  if (node.type === "element") {
    for (const child of node.children) {
      if (hastNodeHasCjk(child)) return true;
    }
  }
  return false;
}

function hastNodeContainsBreak(node: HastElementContent): boolean {
  if (node.type === "text") return node.value.includes("\n") || node.value.includes("\r");
  if (node.type === "element") {
    if (node.tagName === "br") return true;
    for (const child of node.children) {
      if (hastNodeContainsBreak(child)) return true;
    }
  }
  return false;
}

function collectHastMarkers(children: ReadonlyArray<HastElementContent>): Marker[] {
  const markers: Marker[] = [];
  for (let childIndex = 0; childIndex < children.length; childIndex += 1) {
    const child = children[childIndex]!;
    if (child.type !== "text") continue;
    const value = child.value;
    let i = value.indexOf("**");
    while (i !== -1) {
      const prevIsStar = i > 0 && value[i - 1] === "*";
      const nextIsStar = i + 2 < value.length && value[i + 2] === "*";
      if (!prevIsStar && !nextIsStar) {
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

function hastCharAfterMarker(
  children: ReadonlyArray<HastElementContent>,
  marker: Marker,
): string | null {
  const text = children[marker.childIndex] as HastText;
  if (marker.offset + 2 < text.value.length) {
    return text.value[marker.offset + 2]!;
  }
  const next = children[marker.childIndex + 1];
  if (!next || (next.type === "element" && next.tagName === "br")) return null;
  if (next.type === "text") return next.value[0] ?? null;
  if (next.type === "element") return "x";
  return null;
}

function hastCharBeforeMarker(
  children: ReadonlyArray<HastElementContent>,
  marker: Marker,
): string | null {
  const text = children[marker.childIndex] as HastText;
  if (marker.offset > 0) {
    return text.value[marker.offset - 1]!;
  }
  const prev = children[marker.childIndex - 1];
  if (!prev || (prev.type === "element" && prev.tagName === "br")) return null;
  if (prev.type === "text") return prev.value[prev.value.length - 1] ?? null;
  if (prev.type === "element") return "x";
  return null;
}

function hastSpanContainsLineBreak(
  children: ReadonlyArray<HastElementContent>,
  open: Marker,
  close: Marker,
): boolean {
  if (open.childIndex === close.childIndex) {
    const text = (children[open.childIndex] as HastText).value.slice(open.offset + 2, close.offset);
    return text.includes("\n") || text.includes("\r");
  }
  const firstTail = (children[open.childIndex] as HastText).value.slice(open.offset + 2);
  if (firstTail.includes("\n") || firstTail.includes("\r")) return true;
  for (let i = open.childIndex + 1; i < close.childIndex; i += 1) {
    if (hastNodeContainsBreak(children[i]!)) return true;
  }
  const lastHead = (children[close.childIndex] as HastText).value.slice(0, close.offset);
  return lastHead.includes("\n") || lastHead.includes("\r");
}

function hastSpanHasCjkContext(
  children: ReadonlyArray<HastElementContent>,
  open: Marker,
  close: Marker,
): boolean {
  const beforeOpen = hastCharBeforeMarker(children, open);
  if (beforeOpen && CJK_OR_FULLWIDTH_RE.test(beforeOpen)) return true;
  const afterClose = hastCharAfterMarker(children, close);
  if (afterClose && CJK_OR_FULLWIDTH_RE.test(afterClose)) return true;

  if (open.childIndex === close.childIndex) {
    const inner = (children[open.childIndex] as HastText).value.slice(
      open.offset + 2,
      close.offset,
    );
    return CJK_OR_FULLWIDTH_RE.test(inner);
  }
  if (
    CJK_OR_FULLWIDTH_RE.test((children[open.childIndex] as HastText).value.slice(open.offset + 2))
  ) {
    return true;
  }
  for (let i = open.childIndex + 1; i < close.childIndex; i += 1) {
    if (hastNodeHasCjk(children[i]!)) return true;
  }
  return CJK_OR_FULLWIDTH_RE.test(
    (children[close.childIndex] as HastText).value.slice(0, close.offset),
  );
}

function sliceHastSpanChildren(
  children: ReadonlyArray<HastElementContent>,
  open: Marker,
  close: Marker,
): HastElementContent[] {
  const result: HastElementContent[] = [];
  if (open.childIndex === close.childIndex) {
    const value = (children[open.childIndex] as HastText).value.slice(
      open.offset + 2,
      close.offset,
    );
    if (value.length > 0) result.push({ type: "text", value });
    return result;
  }
  const head = (children[open.childIndex] as HastText).value.slice(open.offset + 2);
  if (head.length > 0) result.push({ type: "text", value: head });
  for (let i = open.childIndex + 1; i < close.childIndex; i += 1) {
    result.push(children[i]!);
  }
  const tail = (children[close.childIndex] as HastText).value.slice(0, close.offset);
  if (tail.length > 0) result.push({ type: "text", value: tail });
  return result;
}

function makeStrongElement(children: HastElementContent[]): HastElement {
  return {
    type: "element",
    tagName: "strong",
    properties: {},
    children,
  };
}

function buildHastStrongNodes(spanChildren: HastElementContent[]): HastElementContent[] {
  // CommonMark can pair the closing `**` of `**A：**` with the opening `**` of `**“C”**`,
  // producing `**A：<strong>B</strong>“C”**`. Invert that mispaired single `<strong>`.
  const strongIndex = spanChildren.findIndex(
    (child): child is HastElement => child.type === "element" && child.tagName === "strong",
  );
  if (strongIndex !== -1) {
    const hasSecondStrong = spanChildren.some(
      (child, index) =>
        index > strongIndex && child.type === "element" && child.tagName === "strong",
    );
    const before = spanChildren.slice(0, strongIndex);
    const middle = spanChildren[strongIndex] as HastElement;
    const after = spanChildren.slice(strongIndex + 1);
    const lastBefore = before.at(-1);
    const firstAfter = after[0];
    if (
      !hasSecondStrong &&
      before.length > 0 &&
      after.length > 0 &&
      lastBefore?.type === "text" &&
      CJK_TRAILING_PUNCT_RE.test(lastBefore.value) &&
      firstAfter?.type === "text" &&
      CJK_LEADING_PUNCT_RE.test(firstAfter.value)
    ) {
      return [makeStrongElement(before), ...middle.children, makeStrongElement(after)];
    }
  }
  return [makeStrongElement(spanChildren)];
}

function rewriteHastChildren(children: HastElementContent[]): HastElementContent[] {
  let hasDoubleStar = false;
  for (const child of children) {
    if (child.type === "text" && child.value.includes("**")) {
      hasDoubleStar = true;
      break;
    }
  }
  if (!hasDoubleStar) return children;

  const markers = collectHastMarkers(children);
  if (markers.length < 2) return children;

  const pairs: Array<{ readonly open: Marker; readonly close: Marker }> = [];
  let idx = 0;
  while (idx < markers.length - 1) {
    const open = markers[idx]!;
    const afterOpen = hastCharAfterMarker(children, open);
    if (afterOpen === null || WHITESPACE_RE.test(afterOpen)) {
      idx += 1;
      continue;
    }

    let matchedCloseIdx = -1;
    for (let j = idx + 1; j < markers.length; j += 1) {
      const close = markers[j]!;
      if (hastSpanContainsLineBreak(children, open, close)) break;
      const beforeClose = hastCharBeforeMarker(children, close);
      if (beforeClose === null || WHITESPACE_RE.test(beforeClose)) continue;
      if (open.childIndex === close.childIndex && close.offset === open.offset + 2) continue;
      if (hastSpanHasCjkContext(children, open, close)) {
        matchedCloseIdx = j;
        break;
      }
    }

    if (matchedCloseIdx !== -1) {
      pairs.push({ open, close: markers[matchedCloseIdx]! });
      idx = matchedCloseIdx + 1;
    } else {
      idx += 1;
    }
  }

  if (pairs.length === 0) return children;

  const output: HastElementContent[] = [];
  let cursorChild = 0;
  let cursorOffset = 0;

  const pushSlice = (endChild: number, endOffset: number) => {
    while (cursorChild < endChild) {
      const node = children[cursorChild]!;
      if (node.type === "text") {
        const rest = node.value.slice(cursorOffset);
        if (rest.length > 0) output.push({ type: "text", value: rest });
      } else {
        output.push(node);
      }
      cursorChild += 1;
      cursorOffset = 0;
    }
    if (endChild < children.length && endOffset > cursorOffset) {
      const node = children[endChild] as HastText;
      output.push({ type: "text", value: node.value.slice(cursorOffset, endOffset) });
    }
    cursorChild = endChild;
    cursorOffset = endOffset;
  };

  for (const { open, close } of pairs) {
    pushSlice(open.childIndex, open.offset);
    output.push(...buildHastStrongNodes(sliceHastSpanChildren(children, open, close)));
    cursorChild = close.childIndex;
    cursorOffset = close.offset + 2;
  }

  pushSlice(children.length, 0);
  return output;
}

export function repairCjkStrongInHast(tree: HastRoot): void {
  const visit = (node: HastRoot | HastElement) => {
    if (node.type === "element" && SKIP_HAST_TAGS.has(node.tagName)) return;
    for (const child of node.children) {
      if (child.type === "element") {
        visit(child);
      }
    }
    if (node.type === "element") {
      node.children = rewriteHastChildren(node.children);
    } else {
      node.children = rewriteHastChildren(
        node.children as HastElementContent[],
      ) as HastRootContent[];
    }
  };
  visit(tree);
}
