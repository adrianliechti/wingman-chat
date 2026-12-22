import { describe, expect, it } from "vitest";
import {
  article,
  details,
  filledLetter,
  letter,
  reflowedArticle,
  timeOff,
  timeOffRequest,
  twoDaysOff,
  unmark,
} from "./test-support/revisionDrafts";
import { changedBlockSpans } from "./textChanges";

// Reconstruct the annotated revision so a failure pinpoints the wrong occurrence, even for repeated words.
function checkDraft(previous: string, expected: string, instruction: string) {
  const next = unmark(expected).split("\n\n");
  const spans = changedBlockSpans(next, { previous: previous.split("\n\n"), prompt: [instruction] });
  const actual = next.map((block, i) =>
    spans[i].reduceRight(
      (text, [start, end]) => text.slice(0, start) + "{{" + text.slice(start, end) + "}}" + text.slice(end),
      block,
    ),
  );
  expect(actual.join("\n\n")).toBe(expected);
}

describe("complete drafts", () => {
  it("tracks the name and second date in both versions even when the introduction disappears", () => {
    checkDraft(timeOff, twoDaysOff, timeOffRequest);
  });

  it("still matches the email if the assistant drops the Teams version and adds an introduction", () => {
    const email = twoDaysOff.split("\n\nShorter version")[0];
    const original = timeOff.slice(timeOff.indexOf("Subject:"));
    checkDraft(original, "Here is the revised email.\n\n" + email, timeOffRequest);
  });

  it("fills consecutive fields in a letter, including a name and phone number on separate lines", () => {
    checkDraft(letter, filledLetter, details);
  });

  it("highlights only the latest changes after the fields were filled in", () => {
    const previous = unmark(filledLetter);
    const next = previous
      .replace("Dear Adrian Keller", "{{Hello}} Adrian")
      .replace("31 March", "{{30 April}}")
      .replace("wrapping up current projects", "wrapping up {{the warehouse move}}");
    checkDraft(previous, next, "Say Hello Adrian, move the last day to April 30, and name the warehouse move.");
  });

  it("preserves passages that move across paragraphs and marks corrections inside them", () => {
    checkDraft(article, reflowedArticle, "Regroup the article and correct the counts and exhibition dates.");
  });

  it("ignores paragraph breaks even when all four paragraphs become one", () => {
    checkDraft(article, article.replaceAll(/\.\n\n/g, ". "), "Keep the title and put the story in a single paragraph.");
  });

  it("ignores a paragraph removed at the same time as a sentence is moved", () => {
    const [title, scene, recording, visit, admission] = article.split("\n\n");
    const sentence = "The first tram is still in the depot.";
    const next = [title, scene.replace(sentence + " ", "") + " " + sentence, recording, admission].join("\n\n");
    expect(next).not.toContain(visit);
    checkDraft(article, next, "Drop the visitor information and end the opening scene with the tram.");
  });

  it("does not mark a different email that uses the same greeting and sign-off", () => {
    const previous = `Dear Adrian,

Many thanks for organising the team retreat in Lucerne last month. The guided walk was a particular highlight for the new starters. Could you send me the group photo when you have a moment?

Kind regards,
Christian`;
    const next = `Dear Adrian,

We have received two invoices for the printer repairs, both with the same reference number. Please check whether one of them is a duplicate before the next payment run.

Kind regards,
Christian`;
    checkDraft(previous, next, "Now write a separate message about the duplicate invoices.");
  });
});

const invitation = `Betreff: Einladung zum Werkstattabend im Quartierzentrum

Liebe Nachbarinnen und Nachbarn

Am Donnerstag öffnen wir die Werkstatt zum ersten Mal auch am Abend. Wer schon lange einen wackeligen Stuhl reparieren oder eine Lampe neu verkabeln wollte, kann das gemeinsam mit uns ausprobieren.

Bitte bringt euer eigenes Werkzeug mit. Für grössere Arbeiten stehen zwei Werkbänke zur Verfügung. Schreibt uns bei der Anmeldung kurz, wie viel Platz ihr braucht.

Die Teilnahme ist kostenlos. Damit wir genügend Material bereitstellen können, bitten wir um eine Anmeldung bis Montag. Auch wer nur zuschauen möchte, ist herzlich willkommen.

Herzliche Grüsse
Das Team der Werkstatt`;

describe("edits inside a newsletter", () => {
  const [subject, greeting, opening, tools, signup, signature] = invitation.split("\n\n");

  it("marks a paragraph inserted into the draft and ignores the assistant's added introduction", () => {
    const paragraph =
      "Neu bieten wir während des Abends eine betreute Spielecke für Kinder ab vier Jahren an. Gebt bei der Anmeldung bitte das Alter der Kinder an.";
    const next = [
      "Hier ist die ergänzte Fassung:",
      subject,
      greeting,
      opening,
      tools,
      "{{" + paragraph.slice(0, -1) + "}}.",
      signup,
      signature,
    ].join("\n\n");
    checkDraft(invitation, next, "Ergänze vor der Anmeldung einen Absatz zur Kinderbetreuung.");
  });

  it("marks a fully replaced paragraph between unchanged passages", () => {
    const next = invitation.replace(
      tools,
      "{{Alle Geräte und Materialien liegen vor Ort bereit. Eine Fachperson zeigt euch zuerst in kleinen Gruppen die wichtigsten Handgriffe}}.",
    );
    checkDraft(invitation, next, "Ersetze den Absatz über Werkzeug durch einen Hinweis zur Einführung.");
  });

  it("keeps two new paragraphs separate without highlighting an appended explanation", () => {
    const extra = [
      "{{Der Eingang im Hof ist stufenlos erreichbar. Dort findet ihr auch einen überdachten Platz für Kinderwagen}}.",
      "{{Mit dem Bus erreicht ihr uns ab Bahnhof in zehn Minuten. Steigt an der Haltestelle Rosenweg aus}}.",
    ];
    const next = [
      subject,
      greeting,
      opening,
      tools,
      ...extra,
      signup,
      signature,
      "Ich habe die Hinweise zur Anreise ergänzt.",
    ].join("\n\n");
    checkDraft(invitation, next, "Füge vor der Anmeldung zwei Absätze zum Eingang und zur Anreise ein.");
  });

  it("keeps a new sentence together when its first words repeat the next sentence", () => {
    const next = invitation.replace(
      "Die Teilnahme ist kostenlos.",
      "{{Die Teilnahme ist auf zwölf Personen begrenzt}}. Die Teilnahme ist kostenlos.",
    );
    checkDraft(invitation, next, "Erwähne die Obergrenze von zwölf Personen.");
  });

  it("does not mistake a new reply about the same event for another draft", () => {
    checkDraft(
      invitation,
      `Für den Werkstattabend würde ich drei Aufgaben verteilen.

Eine Person begrüsst die Gäste am Eingang und prüft die Anmeldungen. Zwei weitere Personen helfen an den Werkbänken und erklären die Geräte.

Für die letzte halbe Stunde plant ihr am besten gemeinsam Zeit zum Aufräumen ein. Legt vorher fest, wer die Schlüssel zurückbringt.`,
      "Wie viele Helfer brauchen wir?",
    );
  });
});

const report = `Weekly distribution briefing

We moved all evening deliveries to the west entrance while repairs continue on the loading ramp. Drivers should follow the temporary signs and leave the marked lane clear for returning vans.

Zurich: The morning shift packed 240 boxes for collection on Tuesday. The supplier confirmed that the remaining cartons will arrive by rail before the afternoon shift begins.

Basel: The morning shift packed 180 boxes for collection on Monday. The supplier confirmed that the remaining cartons will arrive by rail before the afternoon shift begins.

Bern: The morning shift packed 120 boxes for collection on Friday. The supplier confirmed that the remaining cartons will arrive by rail before the afternoon shift begins.

Please enter any damaged stock in the shared register before leaving the warehouse. The duty manager will check the figures against the signed delivery notes at the end of the week.`;

describe("similar paragraphs across a report", () => {
  it("resolves repeated figures near the word limit without relabelling any branch", () => {
    const rows = Array.from(
      { length: 350 },
      (_, i) => `Branch ${i} shipped ${100 + i} sealed parcels to the local sorting office last week.`,
    );
    const updated = rows.map((row, i) => row.replace(`shipped ${100 + i}`, `shipped {{${101 + i}}}`));
    checkDraft(rows.join("\n\n"), updated.join("\n\n"), "Increase each shipment by one parcel.");
  });

  it("keeps the right branch when two figures and dates become identical to another branch", () => {
    const next = report
      .replace("180 boxes for collection on Monday", "{{240}} boxes for collection on {{Tuesday}}")
      .replace("120 boxes for collection on Friday", "{{180}} boxes for collection on {{Monday}}");
    checkDraft(report, next, "Move Basel to 240 on Tuesday and Bern to 180 on Monday.");
  });

  it("keeps the right branches when an introduction shifts every paragraph", () => {
    const next =
      "Here is the corrected distribution report.\n\n" +
      report.replace("180 boxes", "{{240}} boxes").replace("120 boxes", "{{180}} boxes");
    checkDraft(report, next, "Correct the counts to 240 for Basel and 180 for Bern.");
  });

  it("leaves moved branches alone when a single transport detail changes", () => {
    const [title, instructions, zurich, basel, bern, register] = report.split("\n\n");
    const next = [title, instructions, basel, bern.replace("rail", "{{road}}"), zurich, register].join("\n\n");
    checkDraft(report, next, "Alphabetize by branch and correct the method of transport for Bern.");
  });
});
