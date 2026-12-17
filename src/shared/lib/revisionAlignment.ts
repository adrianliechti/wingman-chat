/** Units are paragraphs or sentences. Token offsets always refer to the rendered paragraph. */
export interface Token {
  value: string;
  start: number;
  end: number;
  newLine: boolean;
  newSentence: boolean;
}

export interface Unit {
  tokens: Token[];
  block: number;
}

// A short shared word provides weaker evidence of an edit than a distinctive one.
// Use the same weighted Dice score at both levels, including the final in-order diff.
export const weight = (value: string) => (value.length >= 4 ? 1 : 0.75);
export const MIN_SCORE = 0.5;

export const key = (unit: Unit) => unit.tokens.map((token) => token.value).join(" ");

/** Reserve identical passages, including moves. Each occurrence can be claimed only once. */
function exactPairs(source: Unit[], target: Unit[]) {
  const targets = target.map(key);
  const links: (number | undefined)[] = target.map(() => undefined);
  const positions = new Map<string, number[]>();
  for (let i = source.length - 1; i >= 0; i--) {
    const text = key(source[i]);
    // A revision may create a second copy of a later line. Keep the original
    // occurrence in place before assigning the remaining copies in order.
    if (source.length === target.length && text === targets[i]) {
      links[i] = i;
      continue;
    }
    const list = positions.get(text);
    if (list) list.push(i);
    else positions.set(text, [i]);
  }
  return links.map((position, i) => position ?? positions.get(targets[i])?.pop());
}

function frequencies(unit: Unit) {
  const counts = new Map<string, number>();
  for (const { value } of unit.tokens) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

/**
 * Maximum-weight monotone alignment for the remaining units. A gap scores zero.
 * Candidate scores use multiset overlap, avoiding a full word diff for every pair.
 * Sentence links inside corresponding paragraphs have priority over similar text elsewhere.
 */
export function align(source: Unit[], target: Unit[], parents?: (number | undefined)[]) {
  const links = exactPairs(source, target);
  const used = new Set(links);
  const rows = target.map((_, i) => i).filter((i) => links[i] === undefined);
  const cols = source.map((_, i) => i).filter((i) => !used.has(i));
  if (!rows.length || !cols.length) return links;

  const postings = new Map<string, { col: number; count: number }[]>();
  cols.forEach((index, col) => {
    for (const [value, count] of frequencies(source[index])) {
      const list = postings.get(value);
      if (list) list.push({ col, count });
      else postings.set(value, [{ col, count }]);
    }
  });

  // Only scores for the current row and one byte of traceback per cell are needed.
  const skipOld = 1,
    pair = 2;
  const trace = new Uint8Array(rows.length * cols.length);
  const scores = new Float64Array(cols.length + 1);
  const shared = new Float64Array(cols.length);
  for (let r = 0; r < rows.length; r++) {
    const next = target[rows[r]];
    shared.fill(0);
    for (const [value, count] of frequencies(next)) {
      for (const entry of postings.get(value) ?? []) {
        shared[entry.col] += weight(value) * Math.min(entry.count, count);
      }
    }
    let diagonal = 0;
    for (let c = 0; c < cols.length; c++) {
      const old = source[cols[c]];
      const similarity = (2 * shared[c]) / (old.tokens.length + next.tokens.length);
      const related = parents?.[next.block] === old.block;
      const gain = similarity * (related ? 2 : 1) - MIN_SCORE / 2;
      const up = scores[c + 1],
        left = scores[c];
      const cell = r * cols.length + c;
      if (diagonal + gain > Math.max(up, left)) {
        scores[c + 1] = diagonal + gain;
        trace[cell] = pair;
      } else if (left > up) {
        scores[c + 1] = left;
        trace[cell] = skipOld;
      }
      diagonal = up;
    }
  }
  let r = rows.length - 1,
    c = cols.length - 1;
  while (r >= 0 && c >= 0) {
    const move = trace[r * cols.length + c];
    if (move === pair) links[rows[r--]] = cols[c--];
    else if (move === skipOld) c--;
    else r--;
  }
  return links;
}
