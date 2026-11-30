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

/** Words in the reply and its sources beyond which comparing is skipped. */
export const MAX_WORDS = 10_000;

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
  block?: number;
}

interface Source {
  text: string;
  block?: number;
}

function compare(source: string, next: string, nextWords: number): Match | null {
  const sourceWords = countWords(source);
  if (!sourceWords || (2 * Math.min(sourceWords, nextWords)) / (sourceWords + nextWords) < MIN_SIMILARITY)
    return null;
  const match = diff(source, next, nextWords);
  return match.similarity >= MIN_SIMILARITY ? match : null;
}

function diff(source: string, next: string, nextWords: number): Match {
  const total = countWords(source) + nextWords;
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
  return { similarity: (2 * kept) / total, spans };
}

/**
 * The most similar source. A source containing `next` either holds it unchanged
 * (a previous reply) or merely asks for it (a prompt), so it is ignored.
 */
function bestMatch(sources: Source[], next: string, nextWords: number, containsMeansUnchanged: boolean) {
  let best: Match | null = null;
  for (const { text, block } of sources) {
    if (text.includes(next)) {
      if (containsMeansUnchanged) return { similarity: 1, spans: [], block };
      continue;
    }
    const match = compare(text, next, nextWords);
    if (match && (!best || match.similarity > best.similarity)) best = { ...match, block };
  }
  return best;
}

/** Spans of `next` that revise its most similar earlier block; none when nothing earlier is similar. */
export function changedSpans(next: string, sources: ChangeSources): TextSpan[] {
  return changedBlockSpans([next], sources)[0];
}

/**
 * Spans per block of a reply. A block too short to pass the similarity check is still
 * compared with the previous block between the ones its neighbours matched.
 */
export function changedBlockSpans(blocks: string[], sources: ChangeSources): TextSpan[][] {
  const words = blocks.map(countWords);
  const total = [...sources.previous, ...sources.prompt].reduce(
    (sum, text) => sum + countWords(text),
    words.reduce((sum, count) => sum + count, 0),
  );
  if (total > MAX_WORDS) return blocks.map(() => []);
  const previous = sources.previous.flatMap((text, block) => segments(text).map((segment) => ({ text: segment, block })));
  const prompt = sources.prompt.flatMap((text) => [...segments(text), ...quotations(text)]).map((text) => ({ text }));
  const matches = blocks.map((next, index) => {
    if (!words[index]) return null;
    return bestMatch(previous, next, words[index], true) ?? bestMatch(prompt, next, words[index], false);
  });
  return matches.map((match, index) => {
    if (match) return match.spans;
    const before = matches[index - 1]?.block;
    const after = matches[index + 1]?.block;
    if (!words[index] || before === undefined || after !== before + 2) return [];
    return diff(sources.previous[before + 1], blocks[index], words[index]).spans;
  });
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
  const blocks = textBlocks(target);
  const spans = changedBlockSpans(
    blocks.map((block) => block.text.trim()),
    texts,
  );
  return blocks.flatMap((block, index) => {
    const lead = block.text.length - block.text.trimStart().length;
    return spans[index].flatMap(([start, end]) => {
      const range = textRange(block.nodes, start + lead, end + lead);
      return range ? [range] : [];
    });
  });
}
