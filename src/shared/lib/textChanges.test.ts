// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changedBlockSpans, changedRanges, MAX_WORDS, textBlocks, type TextSpan } from "./textChanges";

const words = (text: string, spans: TextSpan[]) => spans.map(([start, end]) => text.slice(start, end));
const changed = (next: string, previous: string[], prompt: string[] = []) =>
  words(next, changedBlockSpans([next], { previous, prompt })[0]);

describe("single block", () => {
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
    expect(changed("The sky is blue.", ["The price is high."])).toEqual([]);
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

  it("keeps punctuation and reflow out of the changed words", () => {
    expect(changed("Hello,\nAlex!", ["Dear Alex,"])).toEqual(["Hello"]);
    expect(changed("We meet at noon.", ["We meet\nat noon!"])).toEqual([]);
  });

  it("highlights whole words in non-Latin text", () => {
    expect(changed("Привет Антон", ["Привет Анна"])).toEqual(["Антон"]);
  });

  it("keeps contractions together", () => {
    expect(changed("I won't attend the meeting.", ["I can't attend the meeting."])).toEqual(["won't"]);
    expect(changed("I can’t attend.", ["I can't attend."])).toEqual([]);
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
    expect(changed("Hello Alex,", [], ['change "Dear Alex" to "Hello Alex"'])).toEqual(["Hello"]);
  });

  it("uses a pasted prompt paragraph", () => {
    const prompt = ["Fix the grammar:", "She go to school every days."];
    expect(changed("She goes to school every day.", [], prompt)).toEqual(["goes", "day"]);
  });

  it("marks nothing when the prompt only contains the instruction", () => {
    expect(changed("hello world", [], ["write hello world"])).toEqual([]);
    expect(changed("Email to Alex", [], ["Write an email to Alex"])).toEqual([]);
    expect(changed("I changed the greeting to Hello.", ["Dear Alex,"], ["Change the greeting to Hello"])).toEqual([]);
  });

  it("marks changed code tokens", () => {
    expect(changed("const total = price * 2;", ["const total = price * 3;"])).toEqual(["2"]);
  });

  it("marks a changed table cell within its row", () => {
    expect(changed("Apples\t6\tred", ["Apples\t5\tred"])).toEqual(["6"]);
  });
});

describe("changedBlockSpans", () => {
  it("recognizes a one-word greeting before the unchanged body, even if the body already contains it", () => {
    const body = 'Please say "Hello," to the team.';
    const previous = ["Dear Alex,", body, "Best wishes,"];
    const next = ["Hello,", body, "Best wishes,"];
    const spans = changedBlockSpans(next, { previous, prompt: ["Change the greeting to Hello"] });
    expect(next.map((text, index) => words(text, spans[index]))).toEqual([["Hello"], [], []]);
  });

  it("pairs a short sign-off with the old one at the end", () => {
    const body = "I look forward to hearing from you.";
    const next = [body, "Kind regards,"];
    const spans = changedBlockSpans(next, { previous: [body, "Thanks!"], prompt: [] });
    expect(words(next[1], spans[1])).toEqual(["Kind regards"]);
  });

  it("recognizes the requested greeting when the assistant adds an introduction", () => {
    const body = "Can we catch up next week?";
    const next = ["Here is the revised email:", "Hello,", body];
    const spans = changedBlockSpans(next, { previous: ["Dear Alex,", body], prompt: ["Change the greeting to hello"] });
    expect(next.map((text, index) => words(text, spans[index]))).toEqual([[], ["Hello"], []]);
  });

  it("does not treat an added introduction or an unrelated paragraph as a short replacement", () => {
    const body = "Please review the attached report.";
    const next = ["Sure!", body, "An entirely different paragraph about an unrelated topic."];
    const previous = [body, "Best wishes,"];
    expect(changedBlockSpans(next, { previous, prompt: [] })).toEqual([[], [], []]);
  });

  it("uses the surrounding paragraphs to disambiguate repeated lines", () => {
    const previous = ["Hello Alex,", "Subject: Lunch", "Dear Alex,", "Shall we meet at noon?"];
    const next = [...previous];
    next[2] = "Hello Alex,";
    const spans = changedBlockSpans(next, { previous, prompt: [] });
    expect(next.map((text, index) => words(text, spans[index]))).toEqual([[], [], ["Hello"], []]);
  });

  it("marks a short revised block between unchanged neighbours", () => {
    const previous = ["Subject: Hello", "Hi [Boss's name],", "I hope you had a good weekend."];
    const next = ["Subject: Hello", "Hi Adrian,", "I hope you had a good weekend."];
    const spans = changedBlockSpans(next, { previous, prompt: ["my boss is called adrian"] });
    expect(next.map((text, index) => words(text, spans[index]))).toEqual([[], ["Adrian"], []]);
  });

  it("fills a greeting and surname together even when the subject and introduction change", () => {
    const body = "I am writing to formally resign from my position as [Job Title] at [Company Name].";
    const previous = [
      "Here's a resignation email you can adapt:",
      "Subject: Resignation – Christian [Last Name]",
      "Dear [Boss's Name],",
      body,
      "Kind regards,\nChristian [Last Name]\n[Phone number]",
    ];
    const next = [
      "Here's the email with your names filled in:",
      "Subject: Resignation – Christian Rutzer",
      "Dear Adrian,",
      body,
      "Kind regards,\nChristian Rutzer\n[Phone number]",
    ];
    const prompt = ["my bosses name is adrian and my lastname rutzer"];
    const spans = changedBlockSpans(next, { previous, prompt });
    expect(next.map((text, i) => words(text, spans[i]))).toEqual([[], ["Rutzer"], ["Adrian"], [], ["Rutzer"]]);
  });

  it("ignores a short block without anchored neighbours", () => {
    const spans = changedBlockSpans(["Hi Adrian,"], { previous: ["Hi [Boss's name],"], prompt: [] });
    expect(spans).toEqual([[]]);
  });

  it("requires all replacement words in the prompt when only one neighbour matches", () => {
    const body = "Please confirm your attendance by Friday.";
    const previous = [body, "Contact: [Full Name]", "Registration closes at noon."];
    const next = [body, "Contact: Sam Lee", "Thank you!"];
    const revised = (prompt: string) => words(next[1], changedBlockSpans(next, { previous, prompt: [prompt] })[1]);
    expect(revised("the contact is sam lee")).toEqual(["Sam Lee"]);
    expect(revised("the contact is sam")).toEqual([]);
  });

  it("skips texts above the word limit", () => {
    const filler = "word ".repeat(MAX_WORDS);
    const spans = changedBlockSpans(["tschau world"], { previous: ["hello world", filler], prompt: [] });
    expect(spans).toEqual([[]]);
  });
});

describe("longer revisions", () => {
  function highlights(previous: string[], next: string[], ...prompt: string[]) {
    const spans = changedBlockSpans(next, { previous, prompt });
    return next.map((text, i) => words(text, spans[i]));
  }

  it("tracks adjacent edits to a German email, including the salutation and closing", () => {
    const previous = [
      "Betreff: Besprechung des Angebots",
      "Sehr geehrte Frau Keller,",
      "Vielen Dank für Ihr Interesse. Gerne bespreche ich die Details am Montag um 14:30 Uhr mit Ihnen.",
      "Bitte senden Sie mir die Unterlagen bis Freitag, damit wir die Sitzung vorbereiten können.",
      "Freundliche Grüsse",
      "Anna Meier",
    ];
    const next = [
      previous[0],
      "Hallo,",
      previous[2].replace("Montag um 14", "Dienstag um 16"),
      previous[3].replace("Freitag", "Donnerstag"),
      "Bis bald",
      previous[5],
    ];
    expect(highlights(previous, next, "Lockerer formulieren und die Termine anpassen.")).toEqual([
      [],
      ["Hallo"],
      ["Dienstag", "16"],
      ["Donnerstag"],
      ["Bis bald"],
      [],
    ]);
  });

  it("only marks the second deadline when the same sentence appears twice", () => {
    const line = "Please send the signed agreement by Friday.";
    const previous = ["Zurich office", line, "Basel office", line, "No originals are needed."];
    const next = previous.with(3, line.replace("Friday", "Monday"));
    expect(highlights(previous, next)).toEqual([[], [], [], ["Monday"], []]);
  });

  it("keeps consecutive price changes with their own rows when the new amount matches another row", () => {
    const previous = ["Plan\tCurrency\tPrice", "Basic\tCHF\t50", "Plus\tCHF\t80", "Pro\tCHF\t120"];
    const next = [previous[0], previous[1], "Plus\tCHF\t50", "Pro\tCHF\t80"];
    expect(highlights(previous, next)).toEqual([[], [], ["50"], ["80"]]);
  });

  it("ignores moved agenda items while marking a changed speaker", () => {
    const previous = ["Budget review", "Product demo by Nina at noon", "Open questions"];
    const next = [previous[2], "Product demo by Leo at noon", previous[0]];
    expect(highlights(previous, next)).toEqual([[], ["Leo"], []]);
  });

  it("does not interpret a swap around an unchanged paragraph as two replacements", () => {
    const previous = ["Budget review", "Product demo by Nina at noon", "Open questions"];
    expect(highlights(previous, previous.toReversed())).toEqual([[], [], []]);
  });

  it("keeps a merged paragraph from highlighting an entire unchanged sentence", () => {
    const previous = [
      "The pilot starts in Zurich on Monday.",
      "All participants should bring their company laptop and the printed checklist.",
    ];
    const next = [previous.join(" ").replace("Monday", "Tuesday")];
    expect(highlights(previous, next)).toEqual([["Tuesday"]]);
  });

  it("splits a longer paragraph into a list without marking unchanged items", () => {
    const previous = ["Reserve the main hall. Print twelve copies of the handout. Call the caterer before noon."];
    const next = ["Reserve the main hall", "Print twenty copies of the handout", "Call the caterer before noon"];
    expect(highlights(previous, next)).toEqual([[], ["twenty"], []]);
  });

  it("compares successive edits to the latest draft only", () => {
    const draft = ["Dear Alex,", "I can offer a discount of 10% for orders placed before Friday.", "Regards, Sam"];
    const revised = draft.with(0, "Hello Alex,");
    const final = revised.with(1, revised[1].replace("10%", "15%").replace("Friday", "Monday"));
    expect(highlights(draft, revised)).toEqual([["Hello"], [], []]);
    expect(highlights(revised, final)).toEqual([[], ["15", "Monday"], []]);
  });

  it("does not mark surrounding words when a condition is removed", () => {
    const previous = ["We will reimburse you, subject to written approval, within ten working days of receipt."];
    expect(highlights(previous, ["We will reimburse you within ten working days of receipt."])).toEqual([[]]);
  });

  it("preserves offsets after emoji, decomposed accents and smart quotes", () => {
    const previous = ["📌 The café called “L’Étoile” is booked for six guests at noon."];
    const next = ["📌 The cafe\u0301 called “L'Étoile” is booked for eight guests at noon."];
    expect(highlights(previous, next)).toEqual([["eight"]]);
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
    expect(changedRanges({ previous: [previous], prompt: [] }, [target]).map(String)).toEqual(["tschau", "6"]);
  });
});

describe("other document types", () => {
  it("accepts a requested status change with no shared words", () => {
    expect(changed("Approved", ["Pending"], ["Set the status to Approved"])).toEqual(["Approved"]);
    expect(changed("Approved", ["Pending"])).toEqual([]);
  });

  it("does not rely on a shared article to connect two unrelated headings", () => {
    expect(changed("The ocean", ["The kitchen"])).toEqual([]);
  });

  it("segments Chinese without spaces and preserves the original offsets", () => {
    expect(changed("请在星期五下午三点把文件送到办公室。", ["请在星期一下午三点把文件送到办公室。"])).toEqual([
      "星期五",
    ]);
  });

  it("distinguishes comparison operators even if all identifiers are identical", () => {
    expect(changed("const eligible = points >= threshold;", ["const eligible = points > threshold;"])).toEqual([">="]);
  });

  it("keeps the block indexing through punctuation and empty paragraphs", () => {
    const next = ["", "We meet at noon.", "—", "Bring a blue pencil.", "..."];
    const previous = ["We meet at noon.", "", "Bring a red pencil."];
    const spans = changedBlockSpans(next, { previous, prompt: [] });
    expect(next.map((line, i) => words(line, spans[i]))).toEqual([[], [], [], ["blue"], []]);
  });
});

describe("similar sources", () => {
  it("keeps a later duplicate in place when an earlier line becomes identical", () => {
    const previous = ["Dear Alex,", "Please review the terms before signing.", "Hello Alex,"];
    const next = previous.with(0, "Hello Alex,");
    const spans = changedBlockSpans(next, { previous, prompt: [] });
    expect(next.map((line, i) => words(line, spans[i]))).toEqual([["Hello"], [], []]);
  });

  it("finds the best corresponding pasted paragraph even if a similar one appears first", () => {
    const prompt = [
      "Fix the numbers:",
      "Basel will receive five boxes tomorrow.",
      "Bern will receive four boxes tomorrow.",
    ];
    expect(changed("Bern will receive six boxes tomorrow.", [], prompt)).toEqual(["six"]);
  });
});
