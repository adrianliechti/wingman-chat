import { diffWordsWithSpace } from "diff";
import { textRange, visibleTextNodes, type TextNodeSpan } from "./textSearch";

export type TextSpan = [start: number, end: number];

/** Earlier text a reply may revise, in order of preference. */
export interface ChangeSources {
  /** Blocks of the previous turn's replies. */
  previous: string[];
  /** Blocks of the prompt, which may paste or quote the text to revise. */
  prompt: string[];
}

/** Share of words (Dice coefficient) two blocks must share to count as revisions of each other. */
const MIN_SIMILARITY = 0.5;

const WORD = /[\p{L}\p{N}_]+/gu;
const MEANINGFUL = /[\p{L}\p{N}]/u;
const SENTENCE_END = /(?<=[.!?])\s+(?=\S)/u;
const QUOTED = /"([^"\n]+)"|“([^”\n]+)”|„([^“”\n]+)[“”]|«([^»\n]+)»|`([^`\n]+)`|(?<!\p{L})'([^'\n]+)'(?!\p{L})/gu;

const countWords = (text: string) => text.match(WORD)?.length ?? 0;

/** A block and, when it has several, its sentences, so a sentence moved into its own block still matches. */
function segments(text: string): string[] {
  const sentences = text.split(SENTENCE_END);
  return sentences.length > 1 ? [text, ...sentences] : [text];
}

function quotations(text: string): string[] {
  return Array.from(text.matchAll(QUOTED), (match) => match.slice(1).find(Boolean)?.trim() ?? "").filter(Boolean);
}

interface Match {
  similarity: number;
  spans: TextSpan[];
}

function compare(source: string, next: string, nextWords: number): Match | null {
  const sourceWords = countWords(source);
  const total = sourceWords + nextWords;
  if (!sourceWords || (2 * Math.min(sourceWords, nextWords)) / total < MIN_SIMILARITY) return null;
  let kept = 0;
  let offset = 0;
  const spans: TextSpan[] = [];
  for (const part of diffWordsWithSpace(source, next)) {
    if (part.removed) continue;
    const end = offset + part.value.length;
    if (!part.added) kept += countWords(part.value);
    else if (MEANINGFUL.test(part.value)) {
      const lead = part.value.length - part.value.trimStart().length;
      const trail = part.value.length - part.value.trimEnd().length;
      spans.push([offset + lead, end - trail]);
    }
    offset = end;
  }
  const similarity = (2 * kept) / total;
  return similarity >= MIN_SIMILARITY ? { similarity, spans } : null;
}

/**
 * The most similar source. A source containing `next` either holds it unchanged
 * (a previous reply) or merely asks for it (a prompt), so it is ignored.
 */
function bestMatch(sources: string[], next: string, nextWords: number, containsMeansUnchanged: boolean) {
  let best: Match | null = null;
  for (const source of sources) {
    if (source.includes(next)) {
      if (containsMeansUnchanged) return { similarity: 1, spans: [] };
      continue;
    }
    const match = compare(source, next, nextWords);
    if (match && (!best || match.similarity > best.similarity)) best = match;
  }
  return best;
}

/** Spans of `next` that revise its most similar earlier block; none when nothing earlier is similar. */
export function changedSpans(next: string, sources: ChangeSources): TextSpan[] {
  const nextWords = countWords(next);
  if (!nextWords) return [];
  const previous = bestMatch(sources.previous.flatMap(segments), next, nextWords, true);
  if (previous) return previous.spans;
  const prompt = sources.prompt.flatMap((text) => [...segments(text), ...quotations(text)]);
  return bestMatch(prompt, next, nextWords, false)?.spans ?? [];
}

const BLOCKS = "p, li, h1, h2, h3, h4, h5, h6, pre, tr, blockquote, dt, dd, figcaption";
const CELLS = "td, th";
const CELL_SEPARATOR = "\t";

export interface TextBlock {
  text: string;
  nodes: TextNodeSpan[];
}

/** Visible text of `root` grouped by its innermost block element; table cells are tab-separated. */
export function textBlocks(root: HTMLElement): TextBlock[] {
  const blocks = new Map<Element, TextBlock & { cell: Element | null }>();
  for (const { node } of visibleTextNodes(root)) {
    const parent = node.parentElement;
    const found = parent?.closest(BLOCKS);
    const owner = found && root.contains(found) ? found : root;
    const cell = parent?.closest(CELLS) ?? null;
    let block = blocks.get(owner);
    if (!block) blocks.set(owner, (block = { text: "", nodes: [], cell }));
    else if (cell !== block.cell) block.text += CELL_SEPARATOR;
    block.cell = cell;
    block.nodes.push({ node, start: block.text.length, end: block.text.length + node.length });
    block.text += node.data;
  }
  return Array.from(blocks.values(), ({ text, nodes }) => ({ text, nodes }));
}

const blockTexts = (element: HTMLElement) => textBlocks(element).map((block) => block.text.trim());

/** Ranges of the words in `target` that revise the earlier messages. */
export function changedRanges(
  sources: { previous: HTMLElement[]; prompt: HTMLElement | null },
  target: HTMLElement,
): Range[] {
  const texts: ChangeSources = {
    previous: sources.previous.flatMap(blockTexts),
    prompt: sources.prompt ? blockTexts(sources.prompt) : [],
  };
  return textBlocks(target).flatMap((block) => {
    const lead = block.text.length - block.text.trimStart().length;
    return changedSpans(block.text.trim(), texts).flatMap(([start, end]) => {
      const range = textRange(block.nodes, start + lead, end + lead);
      return range ? [range] : [];
    });
  });
}
