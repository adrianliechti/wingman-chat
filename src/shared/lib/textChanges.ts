import { textRange, visibleTextNodes, type TextNodeSpan } from "./textSearch.ts";
import { diffArrays } from "diff";
import { align, key, MIN_SCORE, weight, type Token, type Unit } from "./revisionAlignment.ts";

export type TextSpan = [start: number, end: number];

export interface ChangeSources {
  previous: string[];
  prompt: string[];
}

export const MAX_WORDS = 10_000;

const WORD =
  /[\p{L}\p{N}_][\p{L}\p{M}\p{N}_]*(?:['’][\p{L}\p{M}\p{N}_]+)*|[!=<>]=+|&&|\|\||=>|[=<>]|(?<=\s)[+*/%-](?=\s)/gu;
const UNSEGMENTED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter("und", { granularity: "word" }) : null;
const QUOTED = /"([^"\n]+)"|“([^”\n]+)”|„([^“”\n]+)[“”]|«([^»\n]+)»|`([^`\n]+)`|(?<!\p{L})'([^'\n]+)'(?!\p{L})/gu;

function tokenize(text: string, block: number, limit: number): Unit {
  const tokens: Token[] = [];
  let end = 0;
  function append(value: string, start: number) {
    const gap = text.slice(end, start);
    end = start + value.length;
    tokens.push({
      value: value.normalize().replaceAll("’", "'"),
      start,
      end,
      newLine: gap.includes("\n"),
      newSentence: /[.!?]\s|[。！？\n]/u.test(gap),
    });
  }
  for (const match of text.matchAll(WORD)) {
    if (tokens.length >= limit) break;
    if (!segmenter || !UNSEGMENTED.test(match[0])) append(match[0], match.index);
    else
      for (const part of segmenter.segment(match[0])) {
        if (tokens.length >= limit) break;
        if (part.isWordLike) append(part.segment, match.index + part.index);
      }
  }
  return { tokens, block };
}

function split(tokens: Token[], boundary: "newLine" | "newSentence") {
  const parts: Token[][] = [];
  for (const token of tokens) {
    if (!parts.length || token[boundary]) parts.push([]);
    parts[parts.length - 1].push(token);
  }
  return parts;
}

function sentences({ tokens, block }: Unit): Unit[] {
  return split(tokens, "newSentence").map((part) => ({ tokens: part, block }));
}

const span = (tokens: Token[]): TextSpan => [tokens[0].start, tokens[tokens.length - 1].end];

/** Only run the bounded edit script on aligned pairs. Diff backwards so the removed
 * tokens have the exact display offsets, including repeated words and Unicode. */
function compare(source: Unit, next: Unit, requested?: Set<string>) {
  const changes = diffArrays(next.tokens, source.tokens, {
    comparator: (a, b) => a.value === b.value,
    maxEditLength: 256,
  });
  if (!changes) return null;
  const spans: TextSpan[] = [];
  let kept = 0;
  let supplied = !!requested?.size;
  for (const part of changes) {
    if (part.added) continue;
    if (part.removed) {
      supplied &&= part.value.every((token) => !!requested?.has(token.value.toLowerCase()));
      spans.push(...split(part.value, "newLine").map(span));
    } else for (const token of part.value) kept += weight(token.value);
  }
  const score = (2 * kept) / (source.tokens.length + next.tokens.length);
  return { spans, score, supplied: supplied && spans.length > 0 };
}

/** Infer edits in gaps only if the surrounding matched text supplies enough context.
 * Unpaired prefaces and trailing commentary are outside the draft. */
function fillGaps(
  source: Unit[],
  target: Unit[],
  links: (number | undefined)[],
  result: (TextSpan[] | null)[],
  requested: Set<string>,
) {
  let last = -1;
  for (let i = 0; i <= target.length; i++) {
    if (i < target.length && !result[i]) continue;
    const start = last + 1;
    const from = last < 0 ? 0 : links[last]! + 1;
    const to = i === target.length ? source.length : links[i]!;
    const left = target[last]?.tokens.length ?? 0;
    const right = target[i]?.tokens.length ?? 0;
    last = i;
    if (to < from || i <= start) continue;
    const equal = to - from === i - start;
    const inside = left > 0 && right > 0;
    for (let j = start; j < i; j++) {
      const next = target[j];
      // Work outwards from the nearest known boundary. This tolerates added
      // commentary before or after the revised passage.
      const index = right > left ? to - (i - j) : from + j - start;
      const old = index >= from && index < to ? source[index] : undefined;
      const match = old && compare(old, next, requested);
      if (match?.supplied) {
        result[j] = match.spans;
        continue;
      }
      const size = Math.max(next.tokens.length, old?.tokens.length ?? 0);
      const supported = inside ? left + right >= size : equal && i - start === 1 && left + right >= 2 * size;
      if (supported && (equal || to === from))
        result[j] = match && match.score >= MIN_SCORE / 2 ? match.spans : [span(next.tokens)];
    }
  }
}

function draftSpans(source: Unit[], target: Unit[], requested: Set<string>) {
  const links = align(source, target);
  const result = target.map((unit, i) => {
    const position = links[i];
    if (position === undefined) return null;
    const match = compare(source[position], unit, requested);
    return match && (match.score >= MIN_SCORE || match.supplied) ? match.spans : null;
  });
  fillGaps(source, target, links, result, requested);

  const originals = source.flatMap((unit, block) => sentences({ ...unit, block }));
  const revised = target.flatMap((unit, block) => sentences({ ...unit, block }));
  if (originals.length === source.length && revised.length === target.length) return result;
  const sentenceLinks = align(originals, revised, links);
  const grouped = target.map(() => [] as (TextSpan[] | null)[]);
  revised.forEach((sentence, i) => {
    const position = sentenceLinks[i];
    const match = position !== undefined && compare(originals[position], sentence, requested);
    grouped[sentence.block].push(match && (match.score >= MIN_SCORE || match.supplied) ? match.spans : null);
  });
  return result.map((fallback, i) => {
    // A narrower sentence match cannot improve an unchanged or deletion-only block.
    if (fallback?.length === 0) return fallback;
    const parts = grouped[i];
    const missing = parts.filter((part) => part === null).length;
    if (!missing) return parts.flatMap((part) => part ?? []);
    const position = links[i];
    if (!fallback || position === undefined || parts.length - missing < sentences(source[position]).length)
      return fallback;
    const units = sentences(target[i]);
    return parts.flatMap((part, j) => part ?? [span(units[j].tokens)]);
  });
}

export function changedBlockSpans(blocks: string[], sources: ChangeSources): TextSpan[][] {
  const result: TextSpan[][] = blocks.map(() => []);
  let remaining = MAX_WORDS;
  function units(lines: string[]) {
    const parsed: Unit[] = [];
    for (let i = 0; i < lines.length && remaining >= 0; i++) {
      // Stop at the first excess token, including in languages without spaces.
      const unit = tokenize(lines[i], i, remaining + 1);
      remaining -= unit.tokens.length;
      if (unit.tokens.length) parsed.push(unit);
    }
    return parsed;
  }
  const next = units(blocks);
  const previous = units(sources.previous);
  const prompt = units(sources.prompt);
  if (remaining < 0 || !next.length) return result;

  const requested = new Set(prompt.flatMap((line) => line.tokens.map((token) => token.value.toLowerCase())));
  const matches = draftSpans(previous, next, requested);
  const unmatched: Unit[] = [];
  next.forEach((unit, i) => {
    const spans = matches[i];
    if (spans) result[unit.block] = spans;
    else unmatched.push(unit);
  });
  if (!unmatched.length || !prompt.length) return result;

  // Align quoted originals first, then pasted paragraphs. An instruction alone
  // needs stronger similarity since it often repeats words from the answer.
  const outputs = new Set(unmatched.map(key));
  const quotes = sources.prompt
    .flatMap((line) => Array.from(line.matchAll(QUOTED), (match) => match.slice(1).find(Boolean) ?? ""))
    .map((text, i) => tokenize(text, i, MAX_WORDS))
    .filter((quote) => quote.tokens.length && !outputs.has(key(quote)));
  function usePromptText(candidates: Unit[], targets: Unit[], minimum: number) {
    if (!candidates.length || !targets.length) return;
    const links = align(candidates, targets);
    targets.forEach((unit, i) => {
      const position = links[i];
      if (position === undefined) return;
      const match = compare(candidates[position], unit);
      if (match && match.score >= minimum) result[unit.block] = match.spans;
    });
  }
  usePromptText(quotes, unmatched, MIN_SCORE);
  usePromptText(
    prompt,
    unmatched.filter((unit) => !result[unit.block].length),
    prompt.length === 1 ? 0.8 : MIN_SCORE,
  );
  return result;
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
  // A Markdown hard break has no text node. Retain its boundary in the offset map.
  const breaks = root.querySelectorAll("br");
  let nextBreak = 0;
  for (const { node } of visibleTextNodes(root)) {
    let lineBreak = false;
    while (
      nextBreak < breaks.length &&
      breaks[nextBreak].compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING
    ) {
      lineBreak = true;
      nextBreak++;
    }
    const parent = node.parentElement;
    const found = parent?.closest(BLOCKS);
    const owner = found && root.contains(found) ? found : root;
    const cell = parent?.closest(CELLS) ?? null;
    let block = blocks.get(owner);
    if (!block) blocks.set(owner, (block = { text: "", nodes: [], cell }));
    else if (cell !== block.cell) block.text += CELL_SEPARATOR;
    else if (lineBreak) block.text += "\n";
    block.cell = cell;
    block.nodes.push({ node, start: block.text.length, end: block.text.length + node.length });
    block.text += node.data;
  }
  return Array.from(blocks.values(), ({ text, nodes }) => ({ text, nodes }));
}

const blockTexts = (element: HTMLElement) => textBlocks(element).map((block) => block.text.trim());

/** Ranges of the words in `target` that revise the earlier messages. */
export function changedRanges(
  sources: { previous: HTMLElement[]; prompt: HTMLElement[] },
  target: HTMLElement[],
): Range[] {
  const texts: ChangeSources = {
    previous: sources.previous.flatMap(blockTexts),
    prompt: sources.prompt.flatMap(blockTexts),
  };
  const blocks = target.flatMap(textBlocks);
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
