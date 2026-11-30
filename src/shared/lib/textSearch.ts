/** Literal, case-insensitive matching without changing UTF-16 offsets (e.g. Turkish İ). */
export function textMatches(text: string, query: string): { index: number; text: string }[] {
  if (!query) return [];
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return Array.from(text.matchAll(new RegExp(escaped, "giu")), (match) => ({ index: match.index, text: match[0] }));
}

export interface TextNodeSpan {
  node: Text;
  start: number;
  end: number;
}

/** Visible text nodes of `element` with their offsets in the concatenated text. */
export function visibleTextNodes(element: HTMLElement): TextNodeSpan[] {
  const nodes: TextNodeSpan[] = [];
  let length = 0;
  const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const parent = node.parentElement;
    if (
      !parent ||
      parent.closest('button, script, style, textarea, [hidden], [aria-hidden="true"]') ||
      !parent.getClientRects().length
    )
      continue;
    nodes.push({ node, start: length, end: length + node.length });
    length += node.length;
  }
  return nodes;
}

/** A range over `[start, end)` of the text of `nodes`, which are offset from 0 in order. */
export function textRange(nodes: TextNodeSpan[], start: number, end: number): Range | null {
  const first = nodes.find((node) => node.end > start);
  const last = nodes.find((node) => node.end >= end);
  if (!first || !last) return null;
  const range = first.node.ownerDocument.createRange();
  range.setStart(first.node, start - first.start);
  range.setEnd(last.node, end - last.start);
  return range;
}

/** Ranges span inline Markdown elements without modifying React's DOM. */
export function findTextRanges(element: HTMLElement, query: string): Range[] {
  const nodes = visibleTextNodes(element);
  const content = nodes.map(({ node }) => node.data).join("");
  return textMatches(content, query).flatMap((match) => {
    const range = textRange(nodes, match.index, match.index + match.text.length);
    return range ? [range] : [];
  });
}
