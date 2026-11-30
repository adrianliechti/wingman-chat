// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changedBlockSpans, changedRanges, changedSpans, MAX_WORDS, textBlocks, type TextSpan } from "./textChanges";

const words = (text: string, spans: TextSpan[]) => spans.map(([start, end]) => text.slice(start, end));
const changed = (next: string, previous: string[], prompt: string[] = []) =>
  words(next, changedSpans(next, { previous, prompt }));

describe("changedSpans", () => {
  it("marks only the replaced word", () => {
    expect(changed("tschau world", ["hello world"])).toEqual(["tschau"]);
  });

  it("weighs words, not characters", () => {
    expect(changed("Goodbye world", ["Hello world"])).toEqual(["Goodbye"]);
  });

  it("marks nothing for unchanged text", () => {
    expect(changed("hello world", ["hello world"])).toEqual([]);
  });

  it("marks nothing for unrelated text", () => {
    expect(changed("Here is something completely different.", ["hello world"])).toEqual([]);
  });

  it("ignores blocks without a similar source", () => {
    const previous = ["The quick brown fox jumps over the lazy dog."];
    expect(changed("Sure, here is the updated text:", previous)).toEqual([]);
    expect(changed("The quick red fox jumps over the lazy dog.", previous)).toEqual(["red"]);
  });

  it("compares against the most similar source", () => {
    const previous = ["First paragraph about cats.", "Second paragraph about dogs and birds."];
    expect(changed("Second paragraph about dogs and fish.", previous)).toEqual(["fish"]);
  });

  it("marks inserted words without surrounding whitespace", () => {
    expect(changed("hello big world", ["hello world"])).toEqual(["big"]);
  });

  it("skips punctuation-only additions", () => {
    expect(changed("hello world!", ["hello world"])).toEqual([]);
  });

  it("matches a sentence taken out of a longer paragraph", () => {
    const previous = ["We met on Monday. The weather was cold and grey. Everyone went home early."];
    expect(changed("The weather was warm and grey.", previous)).toEqual(["warm"]);
  });

  it("prefers the previous reply over the prompt", () => {
    expect(changed("tschau world", ["hello world"], ['change the text to "tschau world"'])).toEqual(["tschau"]);
  });

  it("uses text quoted in the prompt when there is no previous reply", () => {
    expect(changed("tschau world", [], ['change "hello world" to "tschau world"'])).toEqual(["tschau"]);
  });

  it("uses a pasted prompt paragraph", () => {
    const prompt = ["Fix the grammar:", "She go to school every days."];
    expect(changed("She goes to school every day.", [], prompt)).toEqual(["goes", "day"]);
  });

  it("marks nothing when the prompt only contains the instruction", () => {
    expect(changed("hello world", [], ["write hello world"])).toEqual([]);
  });

  it("marks changed code tokens", () => {
    expect(changed("const total = price * 2;", ["const total = price * 3;"])).toEqual(["2"]);
  });

  it("marks a changed table cell within its row", () => {
    expect(changed("Apples\t6\tred", ["Apples\t5\tred"])).toEqual(["6"]);
  });
});

describe("changedBlockSpans", () => {
  it("marks a short revised block between unchanged neighbours", () => {
    const previous = ["Subject: Hello", "Hi [Boss's name],", "I hope you had a good weekend."];
    const next = ["Subject: Hello", "Hi Adrian,", "I hope you had a good weekend."];
    const spans = changedBlockSpans(next, { previous, prompt: ["my boss is called adrian"] });
    expect(next.map((text, index) => words(text, spans[index]))).toEqual([[], ["Adrian"], []]);
  });

  it("ignores a short block without anchored neighbours", () => {
    const spans = changedBlockSpans(["Hi Adrian,"], { previous: ["Hi [Boss's name],"], prompt: [] });
    expect(spans).toEqual([[]]);
  });

  it("skips texts above the word limit", () => {
    const filler = "word ".repeat(MAX_WORDS);
    const spans = changedBlockSpans(["tschau world"], { previous: ["hello world", filler], prompt: [] });
    expect(spans).toEqual([[]]);
  });
});

describe("textBlocks", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  const render = (html: string) => {
    const root = document.createElement("div");
    root.innerHTML = html;
    document.body.appendChild(root);
    return root;
  };

  it("groups text by its innermost block", () => {
    const root = render("<p>Intro <strong>bold</strong> text</p><ul><li>One<ul><li>Two</li></ul></li></ul>");
    expect(textBlocks(root).map((block) => block.text)).toEqual(["Intro bold text", "One", "Two"]);
  });

  it("keeps table rows together with separated cells", () => {
    const root = render("<table><tr><td>Apples</td><td>5</td></tr></table>");
    expect(textBlocks(root).map((block) => block.text)).toEqual(["Apples\t5"]);
  });

  it("skips buttons and hidden text", () => {
    const root = render('<pre>code<button>Copy</button><span aria-hidden="true">x</span></pre>');
    expect(textBlocks(root).map((block) => block.text)).toEqual(["code"]);
  });

  it("maps changed words to ranges across inline elements and cells", () => {
    const previous = render("<p>hello <em>big</em> world</p><table><tr><td>Apples</td><td>5</td></tr></table>");
    const target = render("<p>tschau <em>big</em> world</p><table><tr><td>Apples</td><td>6</td></tr></table>");
    expect(changedRanges({ previous: [previous], prompt: null }, target).map(String)).toEqual(["tschau", "6"]);
  });
});
