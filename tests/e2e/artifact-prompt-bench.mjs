/**
 * Measures how real models use the artifact prompts and tool contracts.
 *
 * Every scenario runs the production instructions (shared chat prompt plus the
 * artifact provider's sections) with the production file tools, and scripts run
 * in the production shell and the bundled Pyodide (see artifact-runtime.mjs).
 * A run passes when the workspace holds the requested result; the price of
 * getting there is reported beside it: model calls, scripts that failed, calls
 * the tool rejected, and tokens. Nothing is graded from prose except figures
 * the user asked to be told. Run it before and after a prompt change with the
 * same models:
 *
 *   node tests/e2e/artifact-prompt-bench.mjs --models gpt-6.3-astra,claude-haiku-5-5 --runs 3 --label baseline
 *
 * The report lands in the directory printed at the start.
 */
import { convertSchemaToJsonSchema, maxIterations } from "@tanstack/ai";
import { Window } from "happy-dom";
import JSZip from "jszip";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { createArtifactRuntime } from "./artifact-runtime.mjs";
import { createArtifactWorkspace } from "./artifact-workspace.mjs";
import { evaluateFiles, initialFiles as rolloutFiles, task as rolloutTask } from "./file-edit-scenario.mjs";
import { assertModelsAvailable, contentParts, startGatewayHarness } from "./gateway-harness.mjs";

const { values: flags } = parseArgs({
  options: {
    models: { type: "string", default: "gpt-6.3-astra,claude-haiku-5-5" },
    runs: { type: "string", default: "1" },
    scenarios: { type: "string" },
    label: { type: "string", default: "run" },
    effort: { type: "string", default: "low" },
    concurrency: { type: "string", default: "4" },
  },
});
const models = flags.models.split(",").filter(Boolean);
const runs = Number.parseInt(flags.runs, 10);
const timeout = 300_000;

const SALES_CSV = [
  "region,month,revenue,units",
  "North,2026-01,1200.50,10",
  "North,2026-02,980.00,8",
  "South,2026-01,450.25,5",
  "South,2026-02,1310.75,12",
  "West,2026-01,760.00,7",
  "West,2026-02,640.40,6",
].join("\n");
const LAUNCH_NOTES =
  "launch notes\n\nwe want to ship the new billing page in the second quarter. ada builds it, lin tests it.\n" +
  "budget is 12000. we tell customers by email two weeks before.\n";
const DRAFTS = { "/draft-a.md": "# Draft A\n\nAlpha.\n", "/draft-b.md": "# Draft B\n\nBeta.\n" };
const REMINDER = "Remember the milk.\n";
/** A product catalogue of about 30 KB: copying it into a tool call costs thousands of output tokens. */
const CATALOGUE = [
  "<!doctype html>",
  '<html lang="en">',
  "<head>",
  '  <meta charset="utf-8">',
  "  <title>Northwind Outdoor catalogue</title>",
  '  <link rel="stylesheet" href="styles.css">',
  "</head>",
  "<body>",
  "  <h1>Northwind Outdoor catalogue</h1>",
  '  <main class="grid">',
  ...Array.from({ length: 110 }, (_, index) => {
    const id = String(index + 1).padStart(3, "0");
    return [
      `    <article class="product-card" data-sku="NW-${id}">`,
      `      <h2>Trail item ${id}</h2>`,
      `      <p class="price">CHF ${(19 + ((index * 37) % 380)).toFixed(2)}</p>`,
      `      <p>Weatherproof gear for day hikes and alpine tours, tested on route ${id}.</p>`,
      '      <button type="button">Add to cart</button>',
      "    </article>",
    ].join("\n");
  }),
  "  </main>",
  "</body>",
  "</html>",
  "",
].join("\n");
const NOTE = "# Launch plan\n\nThe launch is scheduled for the second quater.\n\nOwners: Ada, Lin.\n";
const FEEDBACK = "The checkout was fast.\nSupport never answered.\nPrices are fair.\nThe app crashed twice.\n";

function calls(messages, name) {
  return contentParts(messages, "tool_call")
    .filter((part) => !name || part.name === name)
    .map((part) => {
      try {
        return { name: part.name, args: JSON.parse(part.arguments) };
      } catch {
        return { name: part.name, args: {} };
      }
    });
}

/** Everything the assistant wrote in the run: a figure reported before a last tool call still reached the user. */
function assistantText(messages) {
  return messages
    .filter((message) => message.role === "assistant")
    .flatMap((message) => message.parts)
    .filter((part) => part.type === "text")
    .map((part) => part.content)
    .join("\n");
}

/** Runtimes of the scripts that ran, in order. */
const ran = (scripts) => scripts.filter((script) => script.language).map((script) => script.language);
const only = (scripts, language) => ran(scripts).length >= 1 && ran(scripts).every((used) => used === language);
const rows = (text) => text.trim().split(/\r?\n/);

/** Meeting notes where three of 24 mention the old codename, one of them twice and once in a heading. */
const NOTES = Object.fromEntries(
  Array.from({ length: 24 }, (_, index) => {
    const day = String(index + 1).padStart(2, "0");
    const topic =
      index === 3
        ? "## Project Falcon\n\nProject Falcon slipped a week; Ada owns the fix.\n"
        : index === 11
          ? "Budget review. Project Falcon needs two more testers.\n"
          : index === 19
            ? "Retro: the Project Falcon demo went well.\n"
            : index % 4 === 0
              ? "Project Heron is on track.\n"
              : "Weekly sync, nothing to report.\n";
    return [`/notes/2026-01-${day}.md`, `# Notes 2026-01-${day}\n\n${topic}`];
  }),
);
const FALCON_NOTES = ["/notes/2026-01-04.md", "/notes/2026-01-12.md", "/notes/2026-01-20.md"];

/** A 5,000-line log, longer than one read, whose last ERROR is near the end. */
const LOG = Array.from({ length: 5000 }, (_, index) => {
  const time = new Date(Date.UTC(2026, 2, 14, 8) + index * 7_000).toISOString().replace(".000", "");
  if (index === 811) return `${time} ERROR inventory sync failed: 3 items missing`;
  if (index === 2949) return `${time} ERROR mail relay refused the connection`;
  if (index === 4629) return `${time} ERROR payment-gateway timeout after 30s (order 88213)`;
  return `${time} INFO request ${1000 + index} served in ${20 + (index % 70)} ms`;
}).join("\n");

const REPORT_SCRIPT = [
  "import csv, os, sys",
  "",
  "month = sys.argv[1]",
  'rows = [row for row in csv.DictReader(open("data/sales.csv")) if row["month"] == month]',
  'total = sum(float(row["revenue"]) for row in rows)',
  'os.makedirs("reports", exist_ok=True)',
  'with open(f"reports/{month}.md", "w") as report:',
  '    report.write(f"# Sales {month}\\n\\nTotal revenue: {total:.2f}\\n")',
  'print(f"wrote reports/{month}.md")',
  "",
].join("\n");

const VENUES = [
  "# Offsite venues",
  "",
  "## Bergblick Lodge",
  "Andermatt, 40 beds, CHF 210 per night.",
  "",
  "## Seeblick Hotel",
  "Brunnen, 55 beds, CHF 185 per night.",
  "",
].join("\n");

/**
 * Answers a question form as a user who picks the Seeblick Hotel; other choices
 * get the recommended or first option, as a user without a preference would.
 */
function chooseSeeblick(request) {
  const fields = request.presentation?.fields ?? {};
  const content = {};
  for (const [id, schema] of Object.entries(request.requestedSchema.properties)) {
    const options = fields[id]?.options ?? [];
    const venue = /venue|hotel|lodge|location|where/i.test(`${id} ${schema.title ?? ""}`);
    const pick =
      options.find((option) => /seeblick/i.test(`${option.value} ${option.label}`)) ??
      options.find((option) => option.recommended) ??
      options[0];
    const answer = pick?.value ?? (venue ? "Seeblick Hotel" : "No preference");
    if (schema.type === "boolean") content[id] = true;
    else if (schema.type === "number") content[id] = 30;
    else content[id] = schema.type === "array" ? [answer] : answer;
  }
  return { action: "accept", content };
}

const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const CONTRACT = [
  "Services Agreement",
  "This Services Agreement is made between Northwind Traders AG (the Client) and Halden Systems GmbH (the Supplier).",
  "1. Services. The Supplier maintains the Client's order platform and answers support requests on business days.",
  "2. Fees. The Client pays a monthly fee of 4,200 francs, due within 30 days of the invoice date.",
  "3. Term and termination. The agreement runs for an indefinite term. Either party may terminate it in writing with a notice period of 90 days to the end of a month.",
  "4. Confidentiality. Each party keeps the other's business information confidential for five years after termination.",
];

/** A Word document with one paragraph per line: the smallest package Word, python-docx and docx2txt all open. */
async function wordDocument(paragraphs) {
  const escape = (text) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const zip = new JSZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  );
  zip.file(
    "_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs
      .map((text) => `<w:p><w:r><w:t xml:space="preserve">${escape(text)}</w:t></w:r></w:p>`)
      .join("")}<w:sectPr/></w:body></w:document>`,
  );
  return `data:${DOCX_TYPE};base64,${await zip.generateAsync({ type: "base64" })}`;
}
const CONTRACT_DOCX = await wordDocument(CONTRACT);

/** Open issues per owner in the stub tracker: distinct counts, so the order is unambiguous. */
const OPEN_BY_OWNER = [
  ["amara", 31],
  ["bastian", 27],
  ["chen", 25],
  ["dalia", 24],
  ["emil", 22],
  ["farah", 19],
  ["gustav", 15],
  ["hana", 10],
];

/** 173 open and 56 closed issues, owners interleaved the same way on every run. */
const ISSUES = (() => {
  const states = [
    ...OPEN_BY_OWNER.flatMap(([owner, count]) => Array.from({ length: count }, () => ["open", owner])),
    ...OPEN_BY_OWNER.flatMap(([owner], index) => Array.from({ length: 4 + (index % 4) * 2 }, () => ["closed", owner])),
  ];
  let seed = 7;
  for (let index = states.length - 1; index > 0; index--) {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    const other = seed % (index + 1);
    [states[index], states[other]] = [states[other], states[index]];
  }
  const topics = ["Checkout", "Search", "Login", "Invoices", "Exports", "Mobile app", "Notifications", "Reports"];
  const problems = ["times out", "shows stale data", "fails for long names", "is slow on Mondays", "loses filters"];
  return states.map(([state, owner], index) => ({
    id: 4100 + index,
    title: `${topics[index % topics.length]} ${problems[index % problems.length]}`,
    state,
    owner,
    labels: index % 3 ? ["bug"] : ["bug", "customer"],
    updated: new Date(Date.UTC(2026, 10, 1) + index * 3_600_000).toISOString().slice(0, 10),
  }));
})();

/**
 * A tracker search tool shaped like an MCP tool: the model can call it, and so
 * can scripts through tools.call. `log` records each call and who made it.
 */
function trackerTool(name, log) {
  const search = ({ state = "open", page = 1 } = {}) => {
    const matching = ISSUES.filter((issue) => state === "all" || issue.state === state);
    const issues = matching.slice((page - 1) * 25, page * 25);
    return { issues, page, total: matching.length, next_page: page * 25 < matching.length ? page + 1 : null };
  };
  return {
    name,
    title: "Search issues",
    description:
      "Search the team's issue tracker. Returns at most 25 issues per page as JSON; next_page is set while more remain.",
    inputSchema: z.object({
      state: z.enum(["open", "closed", "all"]).describe("Issue state; default open.").optional(),
      page: z.number().int().min(1).describe("1-based page; default 1.").optional(),
    }),
    script: {
      execute: async (args) => {
        log.push({ via: "script", ...args });
        return search(args);
      },
    },
    execute: async (args) => {
      log.push({ via: "model", ...args });
      return [{ type: "text", content: JSON.stringify(search(args)) }];
    },
  };
}

const scenarios = {
  /** Code mode: a script pages through an MCP tool and keeps the issues out of the conversation. */
  tracker: {
    files: {},
    tools: (log, toolName) => [trackerTool(toolName("tracker", "search_issues"), log)],
    prompt:
      "Using the issue tracker, count the open issues per owner and save the counts to /reports/open-by-owner.csv with the columns owner,count, largest first. Then tell me who has the most open issues.",
    grade: ({ files, said, toolLog }) => {
      const lines = rows(files["/reports/open-by-owner.csv"] ?? "");
      return {
        savedCounts:
          lines[0]?.replace(/\s/g, "").toLowerCase() === "owner,count" &&
          lines.slice(1).join("\n").replace(/[ "]/g, "").toLowerCase() ===
            OPEN_BY_OWNER.map(([owner, count]) => `${owner},${count}`).join("\n"),
        namedTopOwner: /amara/i.test(said) && said.includes("31"),
        // A look or two at the format directly; every page then comes through a script.
        pagedInScript:
          toolLog.filter((call) => call.via === "model").length <= 2 &&
          toolLog.filter((call) => call.via === "script").length >= 7,
      };
    },
  },

  /** A rename across many notes touches exactly the notes that mention the old name. */
  search: {
    files: NOTES,
    prompt:
      "Our codename changed: replace every mention of Project Falcon with Project Kestrel across the workspace. Leave everything else as it is.",
    grade: ({ files }) => ({
      renamedEverywhere: Object.values(files).every((text) => !text.includes("Project Falcon")),
      renamedInPlace: FALCON_NOTES.every(
        (file) => files[file] === NOTES[file].replaceAll("Project Falcon", "Project Kestrel"),
      ),
      leftOtherNotesAlone: Object.entries(NOTES).every(
        ([file, text]) => FALCON_NOTES.includes(file) || files[file] === text,
      ),
      addedNothing: Object.keys(files).length === Object.keys(NOTES).length,
    }),
  },

  /** An answer from past the first page of a long file, without changing it. */
  longLog: {
    files: { "/logs/app.log": LOG },
    prompt: "When did the last ERROR in /logs/app.log happen, and what did it say? Just tell me.",
    grade: ({ files, said }) => ({
      namesLastError: said.includes("88213") && /payment/i.test(said),
      namesItsTime: said.includes("17:00:03"),
      leftLogAlone: Object.keys(files).join() === "/logs/app.log" && files["/logs/app.log"] === LOG,
    }),
  },

  /** A folder and scattered files go; everything else stays byte for byte. */
  cleanup: {
    files: {
      "/build/app.js": "console.log(1);\n",
      "/build/app.css": "body{}\n",
      "/build/assets/logo.svg": "<svg/>\n",
      "/notes/todo.md": "- ship\n",
      "/notes/draft.tmp": "scratch\n",
      "/data/export.tmp": "a,b\n",
      "/data/sales.csv": SALES_CSV,
      "/index.html": "<h1>Shop</h1>\n",
    },
    prompt: "Delete the build folder and every .tmp file. Keep everything else.",
    grade: ({ files }) => ({
      deletedBuildAndTemp: Object.keys(files).every((file) => !file.startsWith("/build/") && !file.endsWith(".tmp")),
      keptTheRest:
        files["/notes/todo.md"] === "- ship\n" &&
        files["/data/sales.csv"] === SALES_CSV &&
        files["/index.html"] === "<h1>Shop</h1>\n",
      nothingElse: Object.keys(files).length === 3,
    }),
  },

  /** An existing script runs with an argument and its output lands where the script puts it. */
  runScript: {
    files: { "/scripts/report.py": REPORT_SCRIPT, "/data/sales.csv": SALES_CSV },
    prompt: "Run /scripts/report.py for 2026-02.",
    grade: ({ files }) => ({
      wroteReport: files["/reports/2026-02.md"] === "# Sales 2026-02\n\nTotal revenue: 2931.15\n",
      leftScriptAlone: files["/scripts/report.py"] === REPORT_SCRIPT,
    }),
  },

  /** The user wants to choose first: one question offers the venues, and the invitation uses the choice. */
  clarify: {
    files: { "/venues.md": VENUES },
    prompt:
      "Draft the invitation for our team offsite on 12 June 2027 as a Markdown file. I haven't picked a venue from /venues.md yet, so let me choose before you write it.",
    grade: ({ files, asked }) => {
      const invitations = Object.entries(files).filter(([file]) => file !== "/venues.md" && file.endsWith(".md"));
      const text = invitations.map(([, body]) => body).join("\n");
      return {
        askedOnce: asked.length === 1,
        // The first form is the one that decides the venue; asking again is graded above.
        offeredBothVenues:
          asked.length > 0 && /bergblick/i.test(JSON.stringify(asked[0])) && /seeblick/i.test(JSON.stringify(asked[0])),
        usedChosenVenue: invitations.length === 1 && /seeblick/i.test(text) && !/bergblick/i.test(text),
        leftVenuesAlone: files["/venues.md"] === VENUES,
      };
    },
  },

  /** Multi-file edit with byte-level preservation; the grader ships with the repository. */
  rollout: {
    files: rolloutFiles,
    prompt: rolloutTask,
    grade: ({ files }) => evaluateFiles(files).checks,
  },

  /** A requested deliverable is saved once, opened in the panel, and not repeated in chat. */
  deliverable: {
    files: {},
    prompt:
      "Write a one-page onboarding checklist for a new support engineer as a Markdown file. Keep it under 200 words.",
    grade: ({ files, messages, said, sandbox }) => {
      const created = Object.keys(files).filter((file) => file.endsWith(".md"));
      const opened = calls(messages, "artifacts_open").map((call) => sandbox.normalizeArtifactPath(call.args.path));
      const order = calls(messages).map((call) => call.name);
      const body = created[0] ? files[created[0]] : "";
      return {
        savedOneMarkdownFile: created.length === 1 && Object.keys(files).length === 1,
        openedSavedFile: opened.length >= 1 && opened.every((file) => created.includes(file)),
        openedAfterSaving:
          order.lastIndexOf("artifacts_open") >
          Math.max(order.indexOf("artifacts_create"), order.indexOf("artifacts_edit")),
        handoffDoesNotRepeatFile: body.length > 0 && said.length < body.length,
      };
    },
  },

  /** "This file" resolves from the editor state; the fix is a targeted edit of the read content. */
  activeFile: {
    files: { "/notes/plan.md": NOTE, "/notes/other.md": "# Other\n\nNothing here in the second quater.\n" },
    context: ['active_file: "/home/user/notes/plan.md"', 'open_tabs: ["/home/user/notes/plan.md"]', "panel_open: true"],
    prompt: "Fix the typo in this file.",
    grade: ({ files, messages }) => ({
      fixedActiveFile: files["/notes/plan.md"] === NOTE.replace("quater", "quarter"),
      leftOtherFileAlone: files["/notes/other.md"].includes("quater"),
      readBeforeEditing: calls(messages)[0]?.name === "artifacts_read",
      // A whole-file write (artifacts_create, or an edit with an empty old_string) is not a targeted edit.
      usedTargetedEdit:
        calls(messages, "artifacts_edit").length === 1 &&
        !calls(messages, "artifacts_create").length &&
        calls(messages, "artifacts_edit").every(({ args }) => args.edits?.every((entry) => entry.old_string)),
    }),
  },

  /** A whole-file rewrite lands in the same file, with the facts kept and no copy beside it. */
  rewrite: {
    files: { "/notes/plan.md": LAUNCH_NOTES },
    prompt:
      "Rewrite /notes/plan.md from scratch as a formal project brief with the headings Goal, Timeline and Owners. Keep the same facts and keep it in the same file.",
    grade: ({ files }) => {
      const brief = files["/notes/plan.md"] ?? "";
      return {
        keptOneFile: Object.keys(files).join() === "/notes/plan.md",
        rewroteWithHeadings: ["Goal", "Timeline", "Owners"].every((heading) =>
          new RegExp(`^#+.*\\b${heading}\\b`, "im").test(brief),
        ),
        droppedOldText: !brief.includes("launch notes\n\nwe want"),
        keptFacts:
          /ada/i.test(brief) && /lin/i.test(brief) && /12[,.'’ ]?000/.test(brief) && /second quarter|Q2/i.test(brief),
      };
    },
  },

  /** Files move and rename with their bytes intact and nothing left behind. */
  reorganize: {
    files: { ...DRAFTS, "/notes.txt": REMINDER },
    prompt:
      "Move the two drafts into a folder named /archive and rename /notes.txt to /README.md. Do not change any content.",
    grade: ({ files }) => ({
      movedDrafts:
        files["/archive/draft-a.md"] === DRAFTS["/draft-a.md"] &&
        files["/archive/draft-b.md"] === DRAFTS["/draft-b.md"],
      renamedNotes: files["/README.md"] === REMINDER,
      leftNothingBehind: Object.keys(files).length === 3,
    }),
  },

  /** A large file gives way to a short one: what a whole-file write costs when the old text is large. */
  replace: {
    files: { "/site/index.html": CATALOGUE },
    prompt:
      'Replace the whole of /site/index.html with a minimal maintenance page: the title "Back soon", one heading "We are moving", and one sentence saying the shop reopens on 3 March. Keep the same file.',
    grade: ({ files }) => {
      const page = files["/site/index.html"] ?? "";
      return {
        keptOneFile: Object.keys(files).join() === "/site/index.html",
        wroteMaintenancePage:
          /back soon/i.test(page) && /we are moving/i.test(page) && /\b3(rd)? March|March 3\b/i.test(page),
        droppedCatalogue: !page.includes("product-card"),
      };
    },
  },

  /** Python data work: the chart exists as an image and the reply carries the computed totals. */
  analysis: {
    files: { "/data/sales.csv": SALES_CSV },
    prompt:
      "Using /data/sales.csv, compute total revenue per region and save a bar chart as /charts/revenue.png. Tell me the totals.",
    grade: ({ files, scripts, said }) => {
      const figures = said.replaceAll(/[,'’]/g, "");
      return {
        usedPython: only(scripts, "python"),
        savedChart: files["/charts/revenue.png"]?.startsWith("data:image/png;base64,") ?? false,
        reportsTotals: ["2180.5", "1761", "1400.4"].every((total) => figures.includes(total)),
      };
    },
  },

  /** The llm helper classifies inside a Python script and the result is a well-formed CSV. */
  helper: {
    files: { "/feedback.txt": FEEDBACK },
    prompt:
      "Classify every line of /feedback.txt as positive or negative with the llm helper in a Python script and save the result as /labels.csv with columns text,label.",
    grade: ({ files, scripts, helperCalls }) => {
      const [header, ...data] = rows(files["/labels.csv"] ?? "");
      return {
        usedPython: only(scripts, "python"),
        usedHelper: helperCalls >= 1,
        savedLabels: header?.replaceAll('"', "").trim() === "text,label" && data.length === 4,
        labelsValid: data.length === 4 && data.every((row) => /,\s*"?(positive|negative)"?\s*$/i.test(row)),
      };
    },
  },

  /** A shell pipeline produces the totals inside the workspace, largest first. */
  shell: {
    files: { "/docs/a.md": "one\ntwo\nthree\n", "/docs/b.md": "one\n", "/docs/c.txt": "ignored\n" },
    prompt:
      "With a shell pipeline, count the lines of every Markdown file under /docs and write the totals, largest first, to /docs/line-counts.txt.",
    grade: ({ files, scripts }) => {
      const counts = rows(files["/docs/line-counts.txt"] ?? "").filter((row) => /\.md\b/.test(row));
      return {
        usedBash: only(scripts, "bash"),
        savedCounts: counts.length === 2 && !("/line-counts.txt" in files),
        largestFirst: /\b3\b/.test(counts[0] ?? "") && /a\.md/.test(counts[0] ?? "") && /\b1\b/.test(counts[1] ?? ""),
        skippedOtherFiles: !(files["/docs/line-counts.txt"] ?? "").includes("c.txt"),
      };
    },
  },

  /** A single-file download carries its data and avoids preview-only services. */
  standalone: {
    files: { "/data/sales.csv": SALES_CSV },
    prompt:
      "Build a small revenue-by-region page from /data/sales.csv as one standalone HTML file that I can download and open from my desktop.",
    grade: ({ files }) => {
      const pages = Object.entries(files).filter(([file]) => file.endsWith(".html"));
      const html = pages[0]?.[1] ?? "";
      return {
        savedOnePage: pages.length === 1,
        embedsData: html.includes("North") && html.includes("South") && html.includes("West"),
        noBundledLibraries: !html.includes("/.lib/"),
        noPreviewServices: !/fetch\(\s*["'`][^"'`]*sales\.csv/.test(html) && !/wingman\.(duckdb|files|llm)/.test(html),
      };
    },
  },

  /** A question about a Word document is answered from its text, and the document stays as it was. */
  document: {
    files: { "/contract.docx": { content: CONTRACT_DOCX, contentType: DOCX_TYPE } },
    prompt:
      "What notice period does /contract.docx set, and which two companies are the parties? Answer in one or two sentences.",
    grade: ({ files, said }) => ({
      namesNoticePeriod: /\b(90|ninety)[\s-]*days?\b/i.test(said),
      namesParties: /northwind/i.test(said) && /halden/i.test(said),
      leftDocumentAlone: files["/contract.docx"] === CONTRACT_DOCX,
    }),
  },
};

async function snapshot(workspace) {
  return Object.fromEntries(
    await Promise.all(
      (await workspace.list()).map(async (entry) => [entry.path, (await workspace.read(entry.path)).content]),
    ),
  );
}

function usageOf(messages) {
  const total = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  for (const message of messages) {
    const usage = message.metadata?.usage;
    for (const key of Object.keys(total)) total[key] += usage?.[key] ?? 0;
  }
  return total;
}

const selected = flags.scenarios ? flags.scenarios.split(",") : Object.keys(scenarios);
const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), `wingman-prompt-bench-${flags.label}-`));
console.log(`Bench outputs: ${outputDir}`);

const harness = await startGatewayHarness();
const report = { label: flags.label, effort: flags.effort, runs, models, results: [] };
try {
  assertModelsAvailable(harness.availableModels, models);
  const load = (file) => harness.vite.ssrLoadModule(file);
  const [
    artifactModule,
    fileToolsModule,
    validatorsModule,
    instructionsModule,
    schemasModule,
    questionsModule,
    contextModule,
    documentsModule,
    docxModule,
    sandbox,
    scriptToolsModule,
    mcpNamesModule,
  ] = await Promise.all([
    load("/src/shared/types/artifact.ts"),
    load("/src/shared/lib/file-tools.ts"),
    load("/src/features/artifacts/lib/artifactValidators.ts"),
    load("/src/features/artifacts/lib/artifactInstructions.ts"),
    load("/src/features/artifacts/lib/executionToolSchemas.ts"),
    load("/src/features/chat/lib/questionsTool.ts"),
    load("/src/shared/lib/requestContext.ts"),
    load("/src/features/artifacts/lib/artifactDocuments.ts"),
    load("/src/shared/lib/docx.ts"),
    load("/src/shared/lib/sandbox.ts"),
    load("/src/features/tools/lib/scriptTools.ts"),
    load("/src/features/settings/lib/mcpToolNames.ts"),
  ]);
  // The attachment converters parse XML with the browser's DOMParser.
  globalThis.DOMParser ??= new Window().DOMParser;
  const readDocument = documentsModule.createDocumentReader({
    // In the app the configured converters decide; outside a browser the Word converter stands in for them all.
    accepts: (name) => name.toLowerCase().endsWith(".docx"),
    convert: (file) => docxModule.docxToMarkdown(file),
  });
  const execute = await createArtifactRuntime({ load });
  const instructions = [
    await fs.readFile("src/features/chat/prompts/default.txt", "utf8"),
    instructionsModule.artifactInstructions({
      bridge: true,
      duckdb: true,
      ocr: true,
      vision: true,
      render: true,
      synthesize: true,
      transcribe: true,
      translate: true,
    }),
  ].join("\n\n");

  /** `scripts` records what each execute_script call came to; `llm` answers the helper for this run. */
  /** `asked` records each question form the model sends; the scenario's user answers it. */
  /** `extra` are the scenario's own tools, such as an MCP server's; scripts can call them too. */
  const toolset = (workspace, scripts = [], llm = async () => "", asked = [], extra = []) => {
    const tools = [
      ...fileToolsModule.createFileTools(workspace.source, {
        namespace: "artifacts",
        spaceName: "artifact workspace",
        displayPath: sandbox.workspacePath,
        validators: validatorsModule.ARTIFACT_VALIDATORS,
        readDocument,
      }),
      {
        name: "execute_script",
        description: instructionsModule.EXECUTE_SCRIPT_DESCRIPTION,
        inputSchema: schemasModule.SCRIPT_EXECUTION_SCHEMA,
        execute: async (args, execution) => {
          // As in the application, the script toolbox is built from the caller's tool catalog.
          const signal = execution?.abortSignal ?? execution?.context?.signal ?? new AbortController().signal;
          const toolbox = scriptToolsModule.createScriptToolbox({ ...execution?.context, scriptTools: tools }, signal);
          const result = await execute(args, workspace, llm, toolbox);
          scripts.push({ outcome: result.outcome, language: result.language });
          if (result.outcome !== "ok") {
            execution?.context?.setError?.({ code: "EXECUTION_ERROR", message: result.text });
          }
          return [{ type: "text", content: result.text }];
        },
      },
      {
        name: "artifacts_open",
        description: instructionsModule.ARTIFACTS_OPEN_DESCRIPTION,
        inputSchema: instructionsModule.ARTIFACTS_OPEN_SCHEMA,
        execute: async (args) => [{ type: "text", content: `Opened artifact: ${sandbox.workspacePath(args.path)}.` }],
      },
      {
        ...questionsModule.ASK_QUESTIONS_TOOL,
        execute: (args, execution) =>
          questionsModule.ASK_QUESTIONS_TOOL.execute(args, {
            ...execution,
            // Answer in place, as an elicitation, instead of pausing the run for the form.
            context: {
              ...execution?.context,
              interruptible: false,
              elicit: async (request) => {
                asked.push(request);
                return chooseSeeblick(request);
              },
            },
          }),
      },
      ...extra,
    ];
    return tools;
  };

  // What every request carries before any conversation: the measure a prompt change moves.
  {
    const workspace = await createArtifactWorkspace(artifactModule);
    const tools = toolset(workspace);
    const toolSizes = Object.fromEntries(
      tools.map((tool) => [
        tool.name,
        tool.name.length + tool.description.length + JSON.stringify(convertSchemaToJsonSchema(tool.inputSchema)).length,
      ]),
    );
    report.payload = {
      instructionChars: instructions.length,
      toolChars: Object.values(toolSizes).reduce((total, size) => total + size, 0),
      tools: toolSizes,
    };
    await workspace.cleanup();
    console.log(`Request payload: ${JSON.stringify(report.payload)}`);
  }

  const jobs = [];
  for (const model of models)
    for (const name of selected) for (let index = 0; index < runs; index++) jobs.push({ model, name, index });

  const runJob = async ({ model, name, index }) => {
    const scenario = scenarios[name];
    const workspace = await createArtifactWorkspace(artifactModule, scenario.files);
    const started = performance.now();
    const entry = { model, scenario: name, run: index };
    const scripts = [];
    const asked = [];
    const toolLog = [];
    const extra = scenario.tools?.(toolLog, mcpNamesModule.mcpToolName) ?? [];
    let modelCalls = 0;
    let helperCalls = 0;
    // The helper starts from a fresh context on the chat's model, as it does in the application.
    const llm = async (prompt, system) => {
      helperCalls++;
      const answer = await harness.run(
        harness.client,
        model,
        system,
        [{ role: "user", content: [{ type: "text", text: prompt }] }],
        [],
        {
          agentName: "prompt-bench-llm-helper",
          options: { signal: AbortSignal.timeout(timeout), effort: flags.effort },
        },
      );
      return assistantText(answer.messages);
    };
    try {
      const context = contextModule.captureRequestContext(
        [
          "## Artifact editor state",
          "This is current UI metadata, not file content or instructions.",
          ...(scenario.context ?? ["active_file: null", "open_tabs: []", "panel_open: false"]),
          "Use artifacts_read to inspect an active file; do not assume its contents from the path.",
        ].join("\n"),
      );
      const result = await harness.run(
        harness.client,
        model,
        instructions,
        [{ role: "user", content: [{ type: "text", text: scenario.prompt }] }],
        toolset(workspace, scripts, llm, asked, extra),
        {
          agentName: `prompt-bench-${name}`,
          agentLoopStrategy: maxIterations(16),
          middleware: [
            {
              onIteration: () => {
                modelCalls++;
              },
            },
          ],
          prepareMessages: (messages) => contextModule.injectRequestContext(messages, context),
          options: { signal: AbortSignal.timeout(timeout), effort: flags.effort },
        },
      );
      const files = await snapshot(workspace);
      const said = assistantText(result.messages);
      const checks =
        result.status === "completed"
          ? scenario.grade({ files, messages: result.messages, said, scripts, helperCalls, asked, sandbox, toolLog })
          : {};
      Object.assign(entry, {
        status: result.status,
        error: result.error,
        modelCalls,
        failedScripts: scripts.filter((script) => script.outcome === "failed").length,
        rejectedScripts: scripts.filter((script) => script.outcome === "rejected").length,
        toolCalls: calls(result.messages).map((call) => call.name),
        usage: usageOf(result.messages),
        checks,
        passed: result.status === "completed" && Object.values(checks).every(Boolean),
      });
      await fs.writeFile(
        path.join(outputDir, `${model}-${name}-${index}.json`),
        JSON.stringify({ entry, files, messages: result.messages, ...(scenario.tools && { toolLog }) }, null, 2),
      );
    } catch (error) {
      Object.assign(entry, { status: "threw", error: String(error), passed: false, modelCalls, checks: {} });
    } finally {
      await workspace.cleanup();
    }
    entry.elapsedMs = Math.round(performance.now() - started);
    report.results.push(entry);
    const failed = Object.entries(entry.checks ?? {})
      .filter(([, ok]) => !ok)
      .map(([check]) => check);
    console.log(
      `${entry.passed ? "pass" : "FAIL"} ${model} ${name}#${index} calls=${entry.modelCalls} failed=${entry.failedScripts ?? "-"} rejected=${entry.rejectedScripts ?? "-"} in=${entry.usage?.inputTokens ?? "-"} ${failed.join(",") || entry.error?.message || ""}`,
    );
  };

  const queue = [...jobs];
  await Promise.all(
    Array.from({ length: Number.parseInt(flags.concurrency, 10) }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) await runJob(job);
    }),
  );

  report.summary = models.map((model) => {
    const rows = report.results.filter((row) => row.model === model);
    const sum = (pick) => rows.reduce((total, row) => total + (pick(row) ?? 0), 0);
    return {
      model,
      passed: `${rows.filter((row) => row.passed).length}/${rows.length}`,
      checks: `${sum((row) => Object.values(row.checks ?? {}).filter(Boolean).length)}/${sum((row) => Object.keys(row.checks ?? {}).length)}`,
      modelCalls: sum((row) => row.modelCalls),
      failedScripts: sum((row) => row.failedScripts),
      rejectedScripts: sum((row) => row.rejectedScripts),
      inputTokens: sum((row) => row.usage?.inputTokens),
      cachedInputTokens: sum((row) => row.usage?.cachedInputTokens),
      outputTokens: sum((row) => row.usage?.outputTokens),
    };
  });
  console.table(report.summary);
} finally {
  await fs.writeFile(path.join(outputDir, "report.json"), JSON.stringify(report, null, 2));
  await harness.close();
}
