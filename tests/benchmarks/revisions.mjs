// Run separately from development tests. Score exact ranges including the block
// and occurrence, so a misplaced highlight counts as a miss and a false positive.
import { changedBlockSpans } from "../../src/shared/lib/textChanges.ts";
import { cases } from "./revision-cases.mjs";

const blocks = (text) => (text ? text.split("\n\n") : []);
const totals = { cases: 0, exact: 0, correct: 0, predicted: 0, expected: 0 };
const failures = [];
for (const [group, rows] of Object.entries(cases)) {
  const start = totals.exact;
  for (const [i, [previous, annotated, prompt]] of rows.entries()) {
    const expected = new Set();
    const next = blocks(annotated).map((line, block) => {
      let removed = 0;
      const plain = line.replace(/«([^«»]+)»/gu, (_, text, offset) => {
        const from = offset - removed;
        removed += 2;
        expected.add([block, from, from + text.length].join("/"));
        return text;
      });
      if (/[«»]/u.test(plain)) throw new Error("Malformed annotation");
      return plain;
    });
    const spans = changedBlockSpans(next, { previous: blocks(previous), prompt: blocks(prompt) });
    const predicted = spans.flatMap((list, block) => list.map(([a, b]) => [block, a, b].join("/")));
    const correct = predicted.filter((id) => expected.has(id)).length;
    totals.cases++;
    totals.correct += correct;
    totals.predicted += predicted.length;
    totals.expected += expected.size;
    if (correct === predicted.length && correct === expected.size) totals.exact++;
    else failures.push(`${group} #${i + 1}`);
  }
  console.log(group, totals.exact - start, "/", rows.length);
}
const pct = (n, d) => ((100 * n) / (d || 1)).toFixed(1) + "%";
console.log(totals, { precision: pct(totals.correct, totals.predicted), recall: pct(totals.correct, totals.expected) });
console.log("Mismatches", failures.join(", "));
