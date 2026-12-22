# Revision highlighting benchmark

Run `npm run benchmark:revisions` from the repository root with Node 22.18+ or a newer release with native TypeScript support. This evaluates the text matcher directly. Browser tests in `tests/browser/react-ui.spec.ts` cover how highlighted ranges appear in a rendered chat.

Each row of `revision-cases.mjs` contains the previous response, the expected revision and an optional prompt. Blank lines separate blocks. Wrap each expected highlight in `«...»`. Leave a revision unmarked when it should receive no highlights.

- An exact case has every expected highlight in the right place with no extra highlights.
- Precision measures the fraction of predicted ranges that match an expected range.
- Recall measures the fraction of expected ranges the matcher found.
- Ranges must match the block and both offsets. Marking the right word in the wrong place counts as both an extra highlight and a miss. Mismatch numbers start at 1 within each group.

These 64 hand-written cases were frozen before the alignment redesign and scored separately from development tests. Keep them unchanged for comparisons. Once results inform a change, use fresh cases for an independent estimate. Develop fixes against the unit tests in `src/shared/lib/textChanges*.test.ts`.
