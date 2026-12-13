import { z } from "zod";
/**
 * Shared file tool factory.
 *
 * Produces a canonical set of namespaced file tools over a pluggable source.
 * Read-only sources get read/grep/glob; writable sources additionally get
 * edit, which also creates and moves files, and delete. The same schemas are
 * used for every file space.
 */

import { FilePen, FilePlus2, FileSearch, FileText, FolderInput, Search, Trash2 } from "lucide-react";
import { artifactDelta, type ArtifactMutation } from "../types/artifact";
import type { ContentPart } from "@tanstack/ai";
import type { Tool, ToolContext, ToolDisplay } from "../types/chat";
import type { File, FileEntry } from "../types/file";
import {
  type ArtifactValidationResult,
  type ArtifactValidator,
  formatArtifactValidationIssue,
  validateArtifact,
} from "./artifact-validation";
import { isDataUrl } from "./fileContent";
import { artifactLanguage } from "./fileTypes";
import { normalizeArtifactPath } from "./sandbox";
import { toolArgumentPath } from "./toolArguments";
import { toolPreviewList, toolPreviewPath, toolPreviewText } from "./toolPreview";
import { formatLineOutput, getLineRange, matchGlob, splitLines, textFormat, truncateLine } from "./text-utils";

// ---------------------------------------------------------------------------
// File-source adapter
// ---------------------------------------------------------------------------

export interface ReadonlyFileSource {
  list(): Promise<FileEntry[]>;
  read(path: string): Promise<File | undefined>;
}

export interface WritableFileSource extends ReadonlyFileSource {
  write(path: string, content: string, contentType?: string): Promise<void | ArtifactMutation[]>;
  /** Commit a staged set of text-file upserts as one all-or-nothing operation. */
  writeBatch(files: readonly File[]): Promise<void | ArtifactMutation[]>;
  remove(path: string): Promise<boolean | ArtifactMutation[]>;
  move(from: string, to: string): Promise<boolean | ArtifactMutation[]>;
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface FileToolsOptions {
  /** Stable model-facing namespace, for example "artifacts" or "repository". */
  namespace: string;
  /** Human-readable singular name used in descriptions. Defaults to namespace. */
  spaceName?: string;
  /** Format paths in tool schemas and replies while keeping storage and mutation keys unchanged. */
  displayPath?: (path: string) => string;
  /** Maximum lines returned by read (default: 2000). */
  maxReadLines?: number;
  /** Maximum characters returned by read (default: 48 KiB). */
  maxReadChars?: number;
  /** Maximum size of an existing text file accepted by edit (default: 10 MiB). */
  maxEditBytes?: number;
  /** Default number of grep result entries returned (default: 250). */
  defaultGrepLimit?: number;
  /** Maximum characters per grep line (default: 500). */
  maxGrepLineChars?: number;
  /** Maximum paths returned by glob (default: 100). */
  maxPathResults?: number;
  /** Optional syntax/structure validators run before text writes and extension-changing moves. */
  validators?: readonly ArtifactValidator[];
  /**
   * Text of a stored binary document, such as Markdown converted from a PDF or
   * Word file, which read then pages like a text file. Returns undefined for
   * files it does not convert; read reports those as binary.
   */
  readDocument?: (file: File, signal?: AbortSignal) => Promise<string | undefined>;
}

type ResolvedFileToolsOptions = Required<Omit<FileToolsOptions, "spaceName" | "readDocument">> &
  Pick<FileToolsOptions, "readDocument"> & { spaceName: string };

const DEFAULTS: Omit<ResolvedFileToolsOptions, "namespace" | "spaceName"> = {
  displayPath: (path) => path,
  maxReadLines: 2_000,
  maxReadChars: 48 * 1024,
  maxEditBytes: 10 * 1024 * 1024,
  defaultGrepLimit: 250,
  maxGrepLineChars: 500,
  maxPathResults: 100,
  validators: [],
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function text(t: string): ContentPart[] {
  return [{ type: "text" as const, content: t }];
}

function error(message: string): ContentPart[] {
  return [{ type: "text" as const, content: JSON.stringify({ error: message }) }];
}

function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

async function validateWrite(
  path: string,
  content: string,
  contentType: string | undefined,
  opts: ResolvedFileToolsOptions,
): Promise<ArtifactValidationResult> {
  return validateArtifact({ path, content, contentType }, opts.validators);
}

function toolName(opts: ResolvedFileToolsOptions, operation: string): string {
  return `${opts.namespace}_${operation}`;
}

function resolveOptions(options: FileToolsOptions): ResolvedFileToolsOptions {
  const namespace = options.namespace.trim();
  if (!namespace || !/^[a-z][a-z0-9_]*$/.test(namespace)) {
    throw new Error(`Invalid file-tool namespace: ${JSON.stringify(options.namespace)}`);
  }
  return {
    ...DEFAULTS,
    ...options,
    namespace,
    spaceName: options.spaceName?.trim() || namespace,
  };
}

function publishArtifactDelta(context: ToolContext | undefined, mutations: ArtifactMutation[]): void {
  if (mutations.length === 0) return;
  context?.setMeta?.({ artifactDelta: artifactDelta(mutations) });
}

function resolvedMutations(
  result: void | boolean | ArtifactMutation[],
  fallback: ArtifactMutation,
): ArtifactMutation[] {
  if (Array.isArray(result)) return result;
  return result === false ? [] : [fallback];
}

// ---------------------------------------------------------------------------
// Tool factories
// ---------------------------------------------------------------------------

/** Upper-case extension used to name a converted document's format, such as DOCX. */
function documentFormat(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toUpperCase() : "Document";
}

/** Names a UTF-8 BOM or line endings other than LF; edits keep both, so plain files say nothing. */
function unusualTextFormat(content: string): string {
  const format = textFormat(content);
  const notes = [
    ...(format.utf8_bom ? ["UTF-8 BOM"] : []),
    ...(format.line_endings === "LF" || format.line_endings === "none" ? [] : [`${format.line_endings} line endings`]),
  ];
  return notes.length ? ` [${notes.join("; ")}]` : "";
}

/** Numbered lines from `startLine`, within the line and character caps, with notices for the header. */
function readPage(
  content: string,
  startLine: number,
  limit: number | undefined,
  opts: ResolvedFileToolsOptions,
): { range: string; notice: string; body: string } | { error: string } {
  const allLines = splitLines(content);
  const totalLines = allLines.length;
  if (startLine > totalLines) {
    return { error: `offset ${startLine} is beyond end of file (${totalLines} lines)` };
  }
  const requestedLimit = Math.min(limit ?? opts.maxReadLines, opts.maxReadLines);
  const endLine = Math.min(startLine + requestedLimit - 1, totalLines);

  const requestedLines = getLineRange(allLines, startLine, endLine);
  const returnedLines: string[] = [];
  let outputChars = 0;
  let charTruncated = false;
  let longLineTruncated = false;
  for (const line of requestedLines) {
    const separatorChars = returnedLines.length > 0 ? 1 : 0;
    if (outputChars + separatorChars + line.length <= opts.maxReadChars) {
      returnedLines.push(line);
      outputChars += separatorChars + line.length;
      continue;
    }

    charTruncated = true;
    if (returnedLines.length === 0) {
      returnedLines.push(line.slice(0, opts.maxReadChars));
      longLineTruncated = true;
    }
    break;
  }

  const actualEndLine = startLine + returnedLines.length - 1;
  const hasMore = actualEndLine < totalLines;
  const notices: string[] = [];
  if (charTruncated) notices.push(`truncated at ${opts.maxReadChars} chars`);
  if (longLineTruncated) notices.push(`line ${startLine} itself exceeds the character cap`);
  if (hasMore) notices.push(`use offset=${actualEndLine + 1} to continue`);
  return {
    range: `lines ${startLine}-${actualEndLine} of ${totalLines}`,
    notice: notices.length > 0 ? ` [${notices.join(". ")}]` : "",
    body: formatLineOutput(returnedLines, startLine),
  };
}

function createReadTool(source: ReadonlyFileSource, opts: ResolvedFileToolsOptions): Tool {
  const documents = opts.readDocument
    ? " PDF and Office documents arrive as read-only Markdown, paged the same way."
    : "";
  return {
    name: toolName(opts, "read"),
    parallel: true,
    display: {
      header: (args, state) => ({
        icon: FileText,
        label: state.error ? "Read failed" : state.running ? "Reading file…" : "Read file",
        preview: toolPreviewPath(toolArgumentPath(args)),
      }),
    },
    description: `Read a file from the ${opts.spaceName} as numbered lines, up to ${opts.maxReadLines} lines or ${opts.maxReadChars} characters at a time; the header gives the offset to continue from.${documents}`,
    inputSchema: z.strictObject({
      path: z.string().describe(`Absolute virtual path, such as ${opts.displayPath("/report.md")}.`),
      offset: z.number().int().min(1).describe("First line, 1-based.").optional(),
      limit: z.number().int().min(1).describe("Number of lines.").optional(),
    }),
    execute: async (args: Record<string, unknown>, execution) => {
      const path = toolArgumentPath(args);
      if (!path) return error("path is required");

      const rawOffset = args.offset;
      if (rawOffset !== undefined && (typeof rawOffset !== "number" || !Number.isInteger(rawOffset) || rawOffset < 1)) {
        return error("offset must be a positive 1-based integer");
      }
      const startLine = (rawOffset as number | undefined) ?? 1;
      const rawLimit = args.limit;
      if (rawLimit !== undefined && (typeof rawLimit !== "number" || !Number.isInteger(rawLimit) || rawLimit < 1)) {
        return error("limit must be a positive integer");
      }
      const limit = rawLimit as number | undefined;

      const file = await source.read(path);
      if (!file) return error(`File not found: ${path}`);
      const displayPath = opts.displayPath(file.path || path);

      const content = file.content.startsWith("\uFEFF") ? file.content.slice(1) : file.content;

      if (isDataUrl(content)) {
        const ct = file.contentType ?? /^data:([^;,]+)/.exec(content)?.[1] ?? "application/octet-stream";
        let failure = "";
        if (opts.readDocument && !ct.startsWith("image/")) {
          try {
            const converted = await opts.readDocument(file, execution?.context?.signal);
            if (converted !== undefined) {
              const format = documentFormat(displayPath);
              if (!converted.trim()) {
                return text(
                  `# ${displayPath} (${format}, no text)\n[No text could be extracted: the pages may be scanned images. Use OCR or render the pages to inspect them.]`,
                );
              }
              const page = readPage(converted, startLine, limit, opts);
              if ("error" in page) return error(page.error);
              return text(
                `# ${displayPath} (${format} as Markdown, ${page.range}) [converted text, read-only: change the document with a script]${page.notice}\n${page.body}`,
              );
            }
          } catch (conversionError) {
            execution?.context?.signal?.throwIfAborted();
            failure = ` Converting it to text failed: ${errorMessage(conversionError)}.`;
          }
        }
        const guidance = ct.startsWith("image/")
          ? "If this image is already visible in the conversation, inspect it directly with built-in vision. Otherwise use a vision/OCR helper only when needed."
          : "Use the appropriate interpreter library only when programmatic processing is needed; the file is available in the sandbox.";
        return text(`# ${displayPath} (binary, ${ct})\n[Binary file — not shown as text.${failure} ${guidance}]`);
      }

      const formatNotice = unusualTextFormat(file.content);
      if (!content) return text(`# ${displayPath} (0 lines)${formatNotice}\n[empty file]`);

      const page = readPage(content, startLine, limit, opts);
      if ("error" in page) return error(page.error);
      return text(`# ${displayPath} (${page.range})${formatNotice}${page.notice}\n${page.body}`);
    },
  };
}

// ---------------------------------------------------------------------------
// edit helpers
// ---------------------------------------------------------------------------

/** One entry of an edit batch, parsed from the tool arguments. */
interface FileEditOp {
  path: string;
  find: string;
  replace: string;
  replaceAll: boolean;
  /** Line endings new_string arrived with; a new file keeps them. */
  lineEnding: "\n" | "\r\n" | "\r";
  /** Where the entry moves the file once its replacement applied. */
  moveTo?: string;
  /** Original position in the model-supplied batch, used in actionable errors. */
  index: number;
}

// Unicode -> ASCII folds applied during fuzzy matching. Built from code points
// so the source stays ASCII (no invisible characters in regex character classes).
const FUZZY_FOLDS: Array<{ chars: number[]; to: string }> = [
  { chars: [0x2018, 0x2019, 0x201a, 0x201b], to: "'" }, // smart single quotes
  { chars: [0x201c, 0x201d, 0x201e, 0x201f], to: '"' }, // smart double quotes
  { chars: [0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212], to: "-" }, // hyphens/dashes/minus
  {
    chars: [0x00a0, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x202f, 0x205f, 0x3000],
    to: " ",
  }, // NBSP and assorted unicode spaces
];
const FUZZY_FOLD_REGEXES: Array<{ re: RegExp; to: string }> = FUZZY_FOLDS.map(({ chars, to }) => ({
  re: new RegExp(`[${chars.map((c) => String.fromCharCode(c)).join("")}]`, "g"),
  to,
}));

interface NormalizedTextMap {
  text: string;
  /** Original UTF-16 start/end offsets for each UTF-16 code unit in `text`. */
  starts: number[];
  ends: number[];
}

/**
 * Normalize text for matching while retaining the original span represented by
 * every normalized code unit. This lets fuzzy matching replace only the matched
 * source text instead of writing the normalized copy of the entire file.
 */
function normalizeForFuzzyMatch(source: string): NormalizedTextMap {
  const rawChars: string[] = [];
  const rawStarts: number[] = [];
  const rawEnds: number[] = [];

  for (let offset = 0; offset < source.length;) {
    const codePoint = source.codePointAt(offset);
    if (codePoint === undefined) break;
    const original = String.fromCodePoint(codePoint);
    const end = offset + original.length;
    let normalized = original.normalize("NFKC");
    for (const { re, to } of FUZZY_FOLD_REGEXES) normalized = normalized.replace(re, to);

    // A compatibility character can expand to several code units. Each one
    // still represents the same original source span.
    for (let i = 0; i < normalized.length; i++) {
      rawChars.push(normalized[i]);
      rawStarts.push(offset);
      rawEnds.push(end);
    }
    offset = end;
  }

  const rawText = rawChars.join("");
  const chars: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];

  // Drop trailing whitespace per line while retaining mappings for the
  // characters that survive. Newlines stay anchored after removed whitespace.
  for (let lineStart = 0; lineStart <= rawText.length;) {
    const newline = rawText.indexOf("\n", lineStart);
    const lineEnd = newline >= 0 ? newline : rawText.length;
    const trimmedEnd = lineStart + rawText.slice(lineStart, lineEnd).trimEnd().length;

    for (let i = lineStart; i < trimmedEnd; i++) {
      chars.push(rawChars[i]);
      starts.push(rawStarts[i]);
      ends.push(rawEnds[i]);
    }
    if (newline < 0) break;

    chars.push(rawChars[newline]);
    starts.push(rawStarts[newline]);
    ends.push(rawEnds[newline]);
    lineStart = newline + 1;
  }

  return { text: chars.join(""), starts, ends };
}

function findAll(text: string, search: string): number[] {
  const indices: number[] = [];
  for (let from = text.indexOf(search); from >= 0; from = text.indexOf(search, from + search.length)) {
    indices.push(from);
  }
  return indices;
}

function isAsciiLetter(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z]/.test(char);
}

function isOpeningQuoteContext(chars: readonly string[], index: number): boolean {
  if (index === 0) return true;
  return [" ", "\t", "\n", "\r", "(", "[", "{"].includes(chars[index - 1]);
}

function applyCurlyDoubleQuotes(text: string): string {
  const chars = Array.from(text);
  return chars
    .map((char, index) => {
      if (char !== '"') return char;
      return isOpeningQuoteContext(chars, index) ? "“" : "”";
    })
    .join("");
}

function applyCurlySingleQuotes(text: string): string {
  const chars = Array.from(text);
  return chars
    .map((char, index) => {
      if (char !== "'") return char;
      if (isAsciiLetter(chars[index - 1]) && isAsciiLetter(chars[index + 1])) return "’";
      return isOpeningQuoteContext(chars, index) ? "‘" : "’";
    })
    .join("");
}

/** Preserve typographic quote style when only fuzzy quote folding made a match possible. */
function preserveReplacementQuoteStyle(requestedOld: string, actualOld: string, replacement: string): string {
  if (requestedOld === actualOld) return replacement;
  let styled = replacement;
  if (/[“”]/.test(actualOld)) styled = applyCurlyDoubleQuotes(styled);
  if (/[‘’]/.test(actualOld)) styled = applyCurlySingleQuotes(styled);
  return styled;
}

/**
 * Parse canonical Wingman-style batch arguments, including semantic checks
 * that JSON Schema cannot express (valid virtual paths, no-op replacements).
 */
function parseEdits(args: Record<string, unknown>): { edits: FileEditOp[] } | { error: string } {
  const rawEdits = args.edits;
  if (!Array.isArray(rawEdits)) {
    return {
      error: "edits is required: a non-empty array of { path, old_string, new_string } objects.",
    };
  }

  if (rawEdits.length === 0) {
    return { error: "edits must contain at least one { path, old_string, new_string } object." };
  }

  const edits: FileEditOp[] = [];
  for (let i = 0; i < rawEdits.length; i++) {
    const item = rawEdits[i];
    if (!item || typeof item !== "object") {
      return { error: `edits[${i}] must be a { path, old_string, new_string } object.` };
    }
    const o = item as Record<string, unknown>;
    const rawPath = toolArgumentPath(o);
    const path = normalizeArtifactPath(rawPath);
    if (!path || path === "/") {
      return { error: `edits[${i}].path is required and must be a valid file path.` };
    }

    const find = o.old_string;
    const replace = o.new_string;
    if (typeof find !== "string") {
      return { error: `edits[${i}].old_string is required and must be a string.` };
    }
    // Require `new_string` explicitly: defaulting a missing value to "" would turn a
    // truncated or incomplete call into a silent deletion of the matched text.
    if (typeof replace !== "string") {
      return {
        error: `edits[${i}].new_string is required and must be a string (use "" to delete the matched text).`,
      };
    }
    if (find === replace && find !== "") {
      return { error: `edits[${i}].old_string and new_string are identical.` };
    }
    if (o.replace_all !== undefined && typeof o.replace_all !== "boolean") {
      return { error: `edits[${i}].replace_all must be a boolean when provided.` };
    }
    // Models fill optional fields with empty values; only a real path asks for a move.
    let moveTo: string | undefined;
    if (o.move_to !== undefined && o.move_to !== null && o.move_to !== "") {
      moveTo = typeof o.move_to === "string" ? normalizeArtifactPath(o.move_to) : undefined;
      if (!moveTo || moveTo === "/") return { error: `edits[${i}].move_to must be a valid file path.` };
      if (moveTo === path) return { error: `edits[${i}].move_to is the path the file already has.` };
    }
    edits.push({
      path,
      find: find.replace(/\r\n?/g, "\n"),
      replace: replace.replace(/\r\n?/g, "\n"),
      replaceAll: o.replace_all === true,
      lineEnding: editLineEnding(replace),
      moveTo,
      index: i,
    });
  }
  return { edits };
}

/**
 * Apply same-file edits in order, matching Wingman Agent and patch-tool
 * semantics: a later operation sees the result of every earlier operation.
 * Matching is exact first; a miss retries in fuzzy-normalized space and maps
 * matches back to spans in the current, otherwise untouched, text.
 */
function applyEdits(
  original: string,
  edits: readonly FileEditOp[],
): { next: string; usedFuzzy: boolean; spans: number } | { error: string } {
  let next = original;
  let usedFuzzy = false;
  let spanCount = 0;

  for (const edit of edits) {
    if (edit.find === "") {
      // Wingman Agent refuses to replace content it was not shown; replace_all states the intent here.
      if (next.trim() !== "" && !edit.replaceAll) {
        return {
          error: `edits[${edit.index}]: the file already has content. Replace specific text, or set replace_all with an empty old_string to replace all of it.`,
        };
      }
      next = edit.replace;
      spanCount += 1;
      continue;
    }

    let find = edit.find;
    let indices = findAll(next, find);
    let fuzzyMatch = false;
    let mappedBase: NormalizedTextMap | undefined;

    if (indices.length === 0) {
      mappedBase = normalizeForFuzzyMatch(next);
      find = normalizeForFuzzyMatch(find).text;
      if (find.length === 0) return { error: `edits[${edit.index}].old_string is empty after normalization.` };
      indices = findAll(mappedBase.text, find);
      fuzzyMatch = true;
      usedFuzzy = true;
    }

    if (indices.length === 0) {
      return {
        error: `edits[${edit.index}]: old_string was not found. An earlier read may be stale — read and retry with the exact current text.`,
      };
    }
    if (!edit.replaceAll && indices.length > 1) {
      return {
        error: `edits[${edit.index}]: old_string matches ${indices.length} places. Provide a longer, unique snippet or set replace_all: true.`,
      };
    }

    const spans = indices.map((start) => {
      const end = start + find.length;
      return {
        start: fuzzyMatch && mappedBase ? mappedBase.starts[start] : start,
        end: fuzzyMatch && mappedBase ? mappedBase.ends[end - 1] : end,
      };
    });
    const before = next;
    for (let i = spans.length - 1; i >= 0; i--) {
      const actualOld = next.slice(spans[i].start, spans[i].end);
      const replacement = preserveReplacementQuoteStyle(edit.find, actualOld, edit.replace);
      next = next.slice(0, spans[i].start) + replacement + next.slice(spans[i].end);
    }
    if (next === before) return { error: `edits[${edit.index}] made no progress.` };
    spanCount += spans.length;
  }

  return { next, usedFuzzy, spans: spanCount };
}

function editLineEnding(content: string): "\n" | "\r\n" | "\r" {
  if (content.includes("\r\n")) return "\r\n";
  if (content.includes("\r")) return "\r";
  return "\n";
}

function restoreLineEndings(content: string, lineEnding: "\n" | "\r\n" | "\r"): string {
  return lineEnding === "\n" ? content : content.replaceAll("\n", lineEnding);
}

/** A file as the batch has left it so far; storage changes only once every entry applied. */
interface StagedFile {
  /** Path the file was stored at when the batch reached it, with that content; both unset for a new file. */
  from?: string;
  origin?: File;
  path: string;
  /** Why the content cannot be edited (a data URL, or over the size limit); such a file can still move. */
  locked?: string;
  bom: boolean;
  lineEnding: "\n" | "\r\n" | "\r";
  /** Text without the BOM, newlines as LF. */
  body: string;
  usedFuzzy: boolean;
  spans: number;
  /** An entry replaced all the content the file had. */
  rewritten?: boolean;
  /** The entry that last moved the file, for errors about where it ended up. */
  movedBy?: number;
}

function stagedContent(file: StagedFile): string {
  if (file.locked) return file.origin?.content ?? "";
  return `${file.bom ? "\uFEFF" : ""}${restoreLineEndings(file.body, file.lineEnding)}`;
}

function batchValidationDetails(results: ReadonlyArray<{ path: string; validation: ArtifactValidationResult }>):
  | {
      errors?: string[];
      warnings?: string[];
    }
  | undefined {
  const errors = results.flatMap(({ path, validation }) =>
    validation.errors.map((issue) => `${path}: ${formatArtifactValidationIssue(issue)}`),
  );
  const warnings = results.flatMap(({ path, validation }) =>
    validation.warnings.map((issue) => `${path}: ${formatArtifactValidationIssue(issue)}`),
  );
  if (errors.length === 0 && warnings.length === 0) return undefined;
  return {
    errors: errors.length ? errors : undefined,
    warnings: warnings.length ? warnings : undefined,
  };
}

function editEntries(args: Record<string, unknown> | null): Record<string, unknown>[] {
  const edits = Array.isArray(args?.edits) ? args.edits : [];
  return edits.filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === "object");
}

function editPaths(args: Record<string, unknown> | null): string[] {
  if (!args) return [];
  const paths = [
    ...new Set(
      editEntries(args).flatMap((entry) => {
        const path = normalizeArtifactPath(toolArgumentPath(entry));
        return path ? [path] : [];
      }),
    ),
  ];
  if (paths.length) return paths.map(toolPreviewPath).filter((path): path is string => path !== null);
  const path = toolPreviewPath(toolArgumentPath(args));
  return path ? [path] : [];
}

/** What a batch amounts to when every entry does the same thing; mixed batches are edits. */
export function editKind(args: Record<string, unknown> | null): "create" | "move" | "edit" {
  const entries = editEntries(args);
  if (!entries.length) return "edit";
  const moves = (entry: Record<string, unknown>) => typeof entry.move_to === "string" && entry.move_to !== "";
  if (entries.every((entry) => entry.old_string === "" && entry.new_string === "" && moves(entry))) return "move";
  if (entries.every((entry) => entry.old_string === "" && !moves(entry) && entry.replace_all !== true)) return "create";
  return "edit";
}

const EDIT_LABELS = {
  create: { icon: FilePlus2, failed: "Create failed", running: "Creating", done: "Created" },
  move: { icon: FolderInput, failed: "Move failed", running: "Moving", done: "Moved" },
  edit: { icon: FilePen, failed: "Edit failed", running: "Editing", done: "Edited" },
};

function createEditTool(source: WritableFileSource, opts: ResolvedFileToolsOptions): Tool {
  return {
    name: toolName(opts, "edit"),
    display: {
      header: (args, state) => {
        const kind = editKind(args);
        const labels = EDIT_LABELS[kind];
        const paths = editPaths(args);
        const noun = paths.length > 1 ? "files" : "file";
        const entries = editEntries(args);
        const to = kind === "move" && entries.length === 1 ? toolPreviewPath(entries[0].move_to) : null;
        return {
          icon: labels.icon,
          label: state.error ? labels.failed : state.running ? `${labels.running} ${noun}…` : `${labels.done} ${noun}`,
          preview: to && paths.length === 1 ? `${paths[0]} → ${to}` : toolPreviewList(paths, "files"),
        };
      },
      // Whole-file content reads as the file (the path is the header preview); other entries keep the arguments view.
      input: (args) => {
        const entries = editEntries(args);
        const whole = entries.every((entry) => entry.old_string === "" && typeof entry.new_string === "string");
        if (!entries.length || !whole || editKind(args) === "move") return null;
        return entries.flatMap((entry) => {
          const path = toolArgumentPath(entry);
          if (!entry.new_string) return [];
          return [
            {
              code: entry.new_string as string,
              language: path ? artifactLanguage(path) : "text",
              name: entries.length > 1 ? (path ?? undefined) : undefined,
            },
          ];
        });
      },
    },
    description: [
      `Create, edit and move files in the ${opts.spaceName}. Entries apply in order as one atomic batch: if one fails, no file changes. Batch every change you already know.`,
      `Match current text from earlier reads or successful writes, without ${toolName(opts, "read")}'s line-number prefixes. old_string must occur exactly once unless replace_all is set. An empty old_string creates a file. To rewrite a whole file you have read, leave old_string empty and set replace_all; never copy the old content into old_string.`,
      "move_to moves or renames the file once the entry's replacement applied. With both strings empty the entry only moves, which also works for binary files and folders.",
      "Minor whitespace, quote and dash differences are tolerated; a UTF-8 BOM and line endings are kept. Structured formats are validated after saving: a successful save can still need corrections.",
    ].join("\n"),
    inputSchema: z.strictObject({
      edits: z
        .array(
          z.strictObject({
            path: z.string().describe(`Absolute virtual path, such as ${opts.displayPath("/report.md")}.`),
            old_string: z
              .string()
              .describe("Exact text to replace; empty to create, rewrite (with replace_all) or only move a file."),
            new_string: z.string().describe("Replacement text, or the file's complete content."),
            replace_all: z.boolean().default(false).describe("Replace every occurrence.").optional(),
            move_to: z.string().describe("New path for the file; nothing may exist there.").optional(),
          }),
        )
        .min(1),
    }),
    execute: async (args: Record<string, unknown>, execution) => {
      const context = execution?.context;
      const parsed = parseEdits(args);
      if ("error" in parsed) return error(parsed.error);
      const show = opts.displayPath;

      // null marks a path without a file: never stored, or moved away by an earlier entry.
      const files = new Map<string, StagedFile | null>();
      const occupied = new Set<string>();
      const load = async (path: string): Promise<StagedFile | null> => {
        const known = files.get(path);
        if (known !== undefined) return known;
        const file = await source.read(path);
        if (!file) {
          files.set(path, null);
          return null;
        }
        occupied.add(path);
        const locked = isDataUrl(file.content)
          ? `${show(path)} is a binary file and cannot be text-edited; with both strings empty it can still be moved.`
          : new TextEncoder().encode(file.content).byteLength > opts.maxEditBytes
            ? `${show(path)} is larger than the ${opts.maxEditBytes}-byte edit limit. Use an interpreter for deliberate large-file transformations.`
            : undefined;
        const bom = !locked && file.content.startsWith("\uFEFF");
        const text = locked ? "" : bom ? file.content.slice(1) : file.content;
        const staged: StagedFile = {
          from: path,
          origin: file,
          path,
          locked,
          bom,
          lineEnding: editLineEnding(text),
          body: text.replace(/\r\n?/g, "\n"),
          usedFuzzy: false,
          spans: 0,
        };
        files.set(path, staged);
        return staged;
      };

      let listed: Promise<string[]> | undefined;
      /** Files below a folder as the batch has left them so far. */
      const filesBelow = async (folder: string): Promise<string[]> => {
        listed ??= source.list().then((entries) => entries.map((entry) => entry.path));
        const below = (path: string) => path.startsWith(`${folder}/`);
        return [
          ...(await listed).filter((path) => below(path) && !files.has(path)),
          ...[...files].flatMap(([path, file]) => (file && below(path) ? [path] : [])),
        ];
      };

      /** Returns why the move cannot happen, if it cannot. */
      const move = async (file: StagedFile, to: string, index: number): Promise<string | undefined> => {
        if (await load(to)) return `edits[${index}].move_to: ${show(to)} already exists. No files changed.`;
        if ((await filesBelow(to)).length) {
          return `edits[${index}].move_to: ${show(to)} is a folder. Give the complete new path, such as ${show(`${to}/${file.path.slice(file.path.lastIndexOf("/") + 1)}`)}. No files changed.`;
        }
        files.set(file.path, null);
        files.set(to, file);
        file.path = to;
        file.movedBy = index;
        return undefined;
      };

      try {
        for (const edit of parsed.edits) {
          let file = await load(edit.path);

          if (edit.moveTo && edit.find === "" && edit.replace === "") {
            // A folder moves as the files below it, each keeping its place in the tree.
            const sources = file ? [file.path] : await filesBelow(edit.path);
            if (!sources.length) return error(`File or folder not found: ${show(edit.path)}. No files changed.`);
            for (const path of sources) {
              const moving = await load(path);
              const failure =
                moving && (await move(moving, `${edit.moveTo}${path.slice(edit.path.length)}`, edit.index));
              if (failure) return error(failure);
            }
            continue;
          }

          if (!file) {
            if (edit.find !== "") {
              return error(
                `File not found: ${show(edit.path)}. To create it, make edits[${edit.index}].old_string an empty string. No files changed.`,
              );
            }
            file = { path: edit.path, bom: false, lineEnding: edit.lineEnding, body: "", usedFuzzy: false, spans: 0 };
            files.set(edit.path, file);
          }
          if (file.locked) return error(`${file.locked} No files changed.`);
          const result = applyEdits(file.body, [edit]);
          if ("error" in result)
            return error(`${result.error.replace(/\.$/, "")} (in ${show(edit.path)}; no files changed).`);
          // The file keeps the BOM it had; a whole-file new_string may repeat it.
          file.body = file.bom ? result.next.replace(/^\uFEFF/, "") : result.next;
          file.usedFuzzy ||= result.usedFuzzy;
          file.spans += result.spans;
          file.rewritten ||= edit.find === "" && edit.replaceAll && file.origin !== undefined;

          const failure = edit.moveTo && (await move(file, edit.moveTo, edit.index));
          if (failure) return error(failure);
        }
      } catch (readError) {
        return error(errorMessage(readError));
      }

      const staged = [...files.values()]
        .filter((file) => file !== null)
        .map((file) => ({
          file,
          content: stagedContent(file),
          moved: file.from !== undefined && file.from !== file.path,
        }));
      for (const { file, content, moved } of staged) {
        if (file.origin && !moved && content === file.origin.content) {
          return error(`Edits made no changes to ${show(file.path)}. No files changed.`);
        }
        // Moves commit one by one before the writes, so no move may wait on another to clear its destination.
        if (moved && occupied.has(file.path)) {
          return error(
            `edits[${file.movedBy}].move_to: ${show(file.path)} held a file when this call began. Move a file onto a path that another one left in a separate call. No files changed.`,
          );
        }
      }

      const moves = staged.filter(({ moved }) => moved).map(({ file }) => ({ from: file.from!, file }));
      const writes = staged.filter(({ file, content }) => !file.locked && content !== file.origin?.content);
      const validations = await Promise.all(
        staged
          .filter(({ file }) => !file.locked)
          .map(async ({ file, content }) => ({
            path: show(file.path),
            validation: await validateWrite(file.path, content, file.origin?.contentType, opts),
          })),
      );

      const mutations: ArtifactMutation[] = [];
      const relocated: Array<{ from: string; to: string }> = [];
      try {
        for (const { from, file } of moves) {
          const result = resolvedMutations(await source.move(from, file.path), {
            operation: "move",
            from,
            path: file.path,
            contentType: file.origin?.contentType,
          });
          if (!result.length) throw new Error(`${show(from)} could not be moved to ${show(file.path)}.`);
          relocated.push({ from, to: file.path });
          mutations.push(...result);
        }
        if (writes.length) {
          const result = await source.writeBatch(
            writes.map(({ file, content }) => ({ path: file.path, content, contentType: file.origin?.contentType })),
          );
          mutations.push(
            ...(Array.isArray(result)
              ? result
              : writes.map(({ file, content }) => ({
                  operation: file.origin ? ("update" as const) : ("create" as const),
                  path: file.path,
                  contentType: file.origin?.contentType,
                  size: new TextEncoder().encode(content).byteLength,
                }))),
          );
        }
      } catch (commitError) {
        // The source commits the writes as a whole; moves already made are put back.
        let restored = true;
        for (const { from, to } of relocated.reverse()) {
          const back = await source.move(to, from).catch(() => false as const);
          if (back === false || (Array.isArray(back) && !back.length)) restored = false;
        }
        return error(
          `Artifact batch commit failed: ${errorMessage(commitError)}${restored ? "" : " Some moves could not be undone: list the files before retrying."}`,
        );
      }
      publishArtifactDelta(context, mutations);

      const count = (total: number, noun: string) => `${total} ${noun}${total === 1 ? "" : "s"}`;
      const validation = batchValidationDetails(validations);
      const created = staged.filter(({ file }) => !file.origin).map(({ file }) => file.path);
      const matchCount = staged.reduce((total, { file }) => total + file.spans, 0);
      const rewritten = staged.filter(({ file }) => file.rewritten).length;
      const parts = [
        `Applied ${count(parsed.edits.length, "edit")}${matchCount ? ` (${count(matchCount, "replacement")})` : ""} across ${count(staged.length, "file")} atomically`,
        ...(created.length ? [`created ${count(created.length, "file")}`] : []),
        ...(relocated.length ? [`moved ${count(relocated.length, "file")}`] : []),
        ...(rewritten ? [`replaced the whole content of ${count(rewritten, "file")}`] : []),
        ...(staged.some(({ file }) => file.usedFuzzy) ? ["used normalized matching"] : []),
        ...(validation?.errors?.length ? ["saved with validation errors that need a follow-up edit"] : []),
      ];
      return text(
        JSON.stringify({
          success: true,
          message: `${parts.join("; ")}.`,
          paths: staged.map(({ file }) => show(file.path)),
          created: created.length ? created.map(show) : undefined,
          moved: relocated.length ? relocated.map(({ from, to }) => ({ from: show(from), to: show(to) })) : undefined,
          validation,
        }),
      );
    },
  };
}

function createDeleteTool(source: WritableFileSource, opts: ResolvedFileToolsOptions): Tool {
  return {
    name: toolName(opts, "delete"),
    display: {
      header: (args, state) => ({
        icon: Trash2,
        label: state.error ? "Delete failed" : state.running ? "Deleting file…" : "Deleted file",
        preview: toolPreviewPath(toolArgumentPath(args)),
      }),
    },
    description: `Delete a file, or a folder with every file below it, from the ${opts.spaceName}.`,
    inputSchema: z.strictObject({
      path: z.string().describe("Absolute virtual file or folder path."),
    }),
    execute: async (args: Record<string, unknown>, execution) => {
      const context = execution?.context;
      const path = toolArgumentPath(args);
      if (!path) return error("path is required");

      const removeResult = await source.remove(path);
      const mutations = resolvedMutations(removeResult, { operation: "delete", path });
      if (mutations.length === 0) return error(`File or folder not found: ${path}`);
      publishArtifactDelta(context, mutations);
      const deleted = opts.displayPath(path);
      return text(JSON.stringify({ success: true, message: `Deleted: ${deleted}`, path: deleted }));
    },
  };
}

/**
 * How create and move calls render in conversations saved before edit took
 * over both; nothing offers these tools any more.
 */
const RETIRED_FILE_TOOL_DISPLAYS: Record<string, ToolDisplay> = {
  artifacts_create: {
    header: (args, state) => ({
      icon: FilePlus2,
      label: state.error ? "Create failed" : state.running ? "Creating file…" : "Created file",
      preview: toolPreviewPath(toolArgumentPath(args)),
    }),
    input: (args) => {
      const content = typeof args?.content === "string" ? args.content : undefined;
      if (!content) return [];
      const path = toolArgumentPath(args);
      return [{ code: content, language: path ? artifactLanguage(path) : "text" }];
    },
  },
  artifacts_move: {
    header: (args, state) => {
      const from = toolPreviewPath(args?.from);
      const to = toolPreviewPath(args?.to);
      return {
        icon: FolderInput,
        label: state.error ? "Move failed" : state.running ? "Moving file…" : "Moved file",
        preview: from && to ? `${from} → ${to}` : (from ?? to),
      };
    },
  },
};

export function retiredFileToolDisplay(name: string): ToolDisplay | undefined {
  return Object.hasOwn(RETIRED_FILE_TOOL_DISPLAYS, name) ? RETIRED_FILE_TOOL_DISPLAYS[name] : undefined;
}

type GrepOutputMode = "content" | "files_with_matches" | "count";

interface GrepScan {
  occurrences: number;
  lineNumbers: number[];
}

const FILE_GREP_TYPES: Record<string, readonly string[]> = {
  c: ["c"],
  cpp: ["cpp", "cc", "cxx", "c++", "hpp", "hh", "hxx", "h++"],
  cs: ["cs"],
  csharp: ["cs"],
  css: ["css"],
  dart: ["dart"],
  go: ["go"],
  h: ["h", "hpp", "hh", "hxx"],
  html: ["htm", "html"],
  java: ["java"],
  javascript: ["js", "jsx", "mjs", "cjs"],
  js: ["js", "jsx", "mjs", "cjs"],
  json: ["json"],
  kotlin: ["kt", "kts"],
  kt: ["kt", "kts"],
  lua: ["lua"],
  markdown: ["md", "markdown"],
  md: ["md", "markdown"],
  php: ["php"],
  py: ["py", "pyw"],
  python: ["py", "pyw"],
  rb: ["rb"],
  ruby: ["rb"],
  rs: ["rs"],
  rust: ["rs"],
  scala: ["scala", "sc"],
  sh: ["sh", "bash", "zsh"],
  sql: ["sql"],
  swift: ["swift"],
  toml: ["toml"],
  ts: ["ts", "mts", "cts"],
  tsx: ["tsx"],
  typescript: ["ts", "mts", "cts", "tsx"],
  vue: ["vue"],
  yaml: ["yaml", "yml"],
  yml: ["yaml", "yml"],
};

function nonNegativeInteger(value: unknown, fallback: number): number | undefined {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return undefined;
  return value;
}

function pathInScope(path: string, scope: string): boolean {
  return scope === "/" || path === scope || path.startsWith(`${scope}/`);
}

function relativePath(path: string, scope: string): string {
  if (path === scope) return path.split("/").at(-1) ?? path;
  return scope === "/" ? path.replace(/^\/+/, "") : path.slice(scope.length).replace(/^\/+/, "");
}

function pathMatchesGlob(path: string, scope: string, pattern: string): boolean {
  const relative = relativePath(path, scope);
  if (matchGlob(relative, pattern) || matchGlob(path, pattern)) return true;
  return !pattern.includes("/") && matchGlob(relative.split("/").at(-1) ?? relative, pattern);
}

function pathMatchesType(path: string, type: string): boolean {
  if (!type) return true;
  const extensions = FILE_GREP_TYPES[type];
  if (!extensions) return false;
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
  return extensions.includes(extension);
}

function cloneRegex(regex: RegExp): RegExp {
  return new RegExp(regex.source, regex.flags);
}

function lineForOffset(starts: readonly number[], offset: number): number {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle] <= offset) low = middle;
    else high = middle;
  }
  return low + 1;
}

function scanText(content: string, regex: RegExp, multiline: boolean): GrepScan {
  const text = content.replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const matchedLines = new Set<number>();
  let occurrences = 0;

  if (!multiline) {
    for (let index = 0; index < lines.length; index++) {
      const lineRegex = cloneRegex(regex);
      for (let match = lineRegex.exec(lines[index]); match; match = lineRegex.exec(lines[index])) {
        occurrences += 1;
        matchedLines.add(index + 1);
        if (match[0].length === 0) lineRegex.lastIndex += 1;
      }
    }
    return { occurrences, lineNumbers: [...matchedLines] };
  }

  const starts = [0];
  for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) starts.push(index + 1);

  const documentRegex = cloneRegex(regex);
  for (let match = documentRegex.exec(text); match; match = documentRegex.exec(text)) {
    occurrences += 1;
    const firstLine = lineForOffset(starts, match.index);
    const finalOffset = match[0].length > 0 ? match.index + match[0].length - 1 : match.index;
    const lastLine = lineForOffset(starts, finalOffset);
    for (let line = firstLine; line <= lastLine; line++) matchedLines.add(line);
    if (match[0].length === 0) documentRegex.lastIndex += 1;
  }
  return { occurrences, lineNumbers: [...matchedLines].sort((a, b) => a - b) };
}

function fileSearchPreview(args: Record<string, unknown> | null): string | null {
  const pattern = toolPreviewText(args?.pattern);
  const scope = toolPreviewPath(args?.path);
  const glob = toolPreviewText(args?.glob);
  const details = [scope && scope !== "/" ? scope : null, glob].filter(Boolean).join(", ");
  return pattern && details ? `${pattern} in ${details}` : (pattern ?? (details || null));
}

function createGrepTool(source: ReadonlyFileSource, opts: ResolvedFileToolsOptions): Tool {
  return {
    name: toolName(opts, "grep"),
    parallel: true,
    display: {
      header: (args, state) => ({
        icon: Search,
        label: state.error ? "Search failed" : state.running ? "Searching files…" : "Searched files",
        preview: fileSearchPreview(args),
      }),
    },
    description: `Search file contents in the ${opts.spaceName} with a JavaScript regular expression. A partial page returns the skip value that continues it.`,
    inputSchema: z.strictObject({
      pattern: z.string().describe("Regex source, without / delimiters or flags."),
      path: z
        .string()
        .describe(`File or folder; defaults to ${opts.displayPath("/")}.`)
        .optional(),
      glob: z.string().describe("File filter, such as *.md or **/*.{ts,tsx}.").optional(),
      type: z.string().describe("File type, such as md, py or js.").optional(),
      output_mode: z
        .enum(["content", "files_with_matches", "count"])
        .default("files_with_matches")
        .describe("files_with_matches lists paths, content shows lines, count counts per file.")
        .optional(),
      "-B": z.number().int().min(0).describe("Lines before each match.").optional(),
      "-A": z.number().int().min(0).describe("Lines after each match.").optional(),
      "-C": z.number().int().min(0).describe("Lines around each match.").optional(),
      "-n": z.boolean().default(true).describe("Line numbers.").optional(),
      "-i": z.boolean().default(false).describe("Ignore case.").optional(),
      head_limit: z
        .number()
        .int()
        .min(0)
        .default(opts.defaultGrepLimit)
        .describe("Most entries; 0 for all.")
        .optional(),
      skip: z.number().int().min(0).default(0).describe("Entries to skip.").optional(),
      multiline: z.boolean().default(false).describe("Let matches span lines; dot matches newlines.").optional(),
    }),
    execute: async (args: Record<string, unknown>) => {
      const pattern = args.pattern as string;
      if (!pattern) return error("pattern is required");

      const searchPath = normalizeArtifactPath(typeof args.path === "string" ? args.path : "/");
      if (!searchPath) return error("path must be a valid artifact file or directory");

      const glob = typeof args.glob === "string" ? args.glob.trim() : "";
      const type = typeof args.type === "string" ? args.type.trim().toLowerCase() : "";
      if (type && !FILE_GREP_TYPES[type]) {
        return error(`unsupported type ${JSON.stringify(type)}; use ${Object.keys(FILE_GREP_TYPES).join(", ")}`);
      }

      const outputMode = (args.output_mode ?? "files_with_matches") as GrepOutputMode;
      if (!["content", "files_with_matches", "count"].includes(outputMode)) {
        return error("output_mode must be content, files_with_matches, or count");
      }

      const commonContext = nonNegativeInteger(args["-C"], 0);
      const beforeContext = nonNegativeInteger(args["-B"], commonContext ?? 0);
      const afterContext = nonNegativeInteger(args["-A"], commonContext ?? 0);
      const headLimit = nonNegativeInteger(args.head_limit, opts.defaultGrepLimit);
      const skip = nonNegativeInteger(args.skip, 0);
      if (
        commonContext === undefined ||
        beforeContext === undefined ||
        afterContext === undefined ||
        headLimit === undefined ||
        skip === undefined
      ) {
        return error("-A, -B, -C, head_limit, and skip must be non-negative integers");
      }

      const ignoreCase = args["-i"] === true;
      const showLineNumbers = args["-n"] !== false;
      const multiline = args.multiline === true;
      let regex: RegExp;
      try {
        regex = new RegExp(pattern, `g${ignoreCase ? "i" : ""}${multiline ? "s" : ""}`);
      } catch (regexError) {
        return error(`invalid regex pattern: ${errorMessage(regexError)}`);
      }

      const entries = await source.list();
      if (searchPath !== "/" && !entries.some((entry) => pathInScope(entry.path, searchPath))) {
        return error(
          `Search path not found: ${opts.displayPath(searchPath)}. Use ${toolName(opts, "glob")} with pattern "**/*" to find available paths.`,
        );
      }
      const searchEntries = entries
        .filter((entry) => pathInScope(entry.path, searchPath))
        .filter(
          (entry) =>
            !glob || pathMatchesGlob(entry.path, searchPath, glob) || matchGlob(opts.displayPath(entry.path), glob),
        )
        .filter((entry) => pathMatchesType(entry.path, type))
        .sort((a, b) => a.path.localeCompare(b.path));

      const scans: Array<{ path: string; lines: string[]; scan: GrepScan }> = [];
      let searchedFiles = 0;
      for (const entry of searchEntries) {
        const file = await source.read(entry.path);
        if (!file) continue;
        if (isDataUrl(file.content)) continue;
        searchedFiles++;
        const content = file.content.startsWith("\uFEFF") ? file.content.slice(1) : file.content;
        const scan = scanText(content, regex, multiline);
        if (scan.occurrences > 0) scans.push({ path: opts.displayPath(entry.path), lines: splitLines(content), scan });
      }

      if (searchedFiles === 0) {
        return text(
          `No searchable text files in ${opts.displayPath(searchPath)}${glob ? ` matching glob ${JSON.stringify(glob)}` : ""}${type ? ` of type ${type}` : ""}. No file contents were searched; check the scope and filters.`,
        );
      }
      if (scans.length === 0)
        return text(`No matches found in ${searchedFiles} text file${searchedFiles === 1 ? "" : "s"}.`);

      const limit = headLimit === 0 ? Number.POSITIVE_INFINITY : headLimit;
      if (outputMode !== "content") {
        const allRows = scans.map(({ path, scan }) => (outputMode === "count" ? `${path}:${scan.occurrences}` : path));
        const rows = allRows.slice(skip, skip + limit);
        if (!rows.length)
          return text(`No more results: skip=${skip} is at or beyond ${allRows.length} matching files.`);
        const suffix =
          skip + rows.length < allRows.length
            ? `\n(Results truncated; use skip=${skip + rows.length} to continue.)`
            : "";
        return text(`${rows.join("\n")}${suffix}`);
      }

      const matches = scans.flatMap(({ path, scan }) => scan.lineNumbers.map((lineNumber) => ({ path, lineNumber })));
      const selected = matches.slice(skip, skip + limit);
      if (!selected.length)
        return text(`No more results: skip=${skip} is at or beyond ${matches.length} matching lines.`);
      const selectedByPath = new Map<string, Set<number>>();
      for (const match of selected) {
        const lines = selectedByPath.get(match.path) ?? new Set<number>();
        lines.add(match.lineNumber);
        selectedByPath.set(match.path, lines);
      }

      const outputLines: string[] = [];
      let anyLineTruncated = false;
      for (const { path, lines } of scans) {
        const matching = selectedByPath.get(path);
        if (!matching) continue;
        const visible = new Set<number>();
        for (const lineNumber of matching) {
          for (
            let line = Math.max(1, lineNumber - (beforeContext ?? 0));
            line <= Math.min(lines.length, lineNumber + (afterContext ?? 0));
            line++
          ) {
            visible.add(line);
          }
        }
        for (const lineNumber of [...visible].sort((a, b) => a - b)) {
          const raw = lines[lineNumber - 1] ?? "";
          const content = truncateLine(raw, opts.maxGrepLineChars);
          if (content !== raw) anyLineTruncated = true;
          const separator = matching.has(lineNumber) ? ":" : "-";
          const location = showLineNumbers ? `${path}:${lineNumber}` : path;
          outputLines.push(`${location}${separator}${content}`);
        }
      }

      const notices: string[] = [];
      if (skip + selected.length < matches.length)
        notices.push(`Results truncated; use skip=${skip + selected.length} to continue`);
      if (anyLineTruncated) notices.push(`Some lines truncated to ${opts.maxGrepLineChars} chars; use read`);
      const suffix = notices.length ? `\n\n[${notices.join(". ")}]` : "";
      return text(outputLines.join("\n") + suffix);
    },
  };
}

function createGlobTool(source: ReadonlyFileSource, opts: ResolvedFileToolsOptions): Tool {
  return {
    name: toolName(opts, "glob"),
    parallel: true,
    display: {
      header: (args, state) => ({
        icon: FileSearch,
        label: state.error ? "Glob failed" : state.running ? "Finding files…" : "Found files",
        preview: fileSearchPreview(args),
      }),
    },
    description: `Find files in the ${opts.spaceName} by glob pattern, newest first.`,
    inputSchema: z.strictObject({
      pattern: z
        .string()
        .describe('Glob with *, **, ? and {a,b}. "**/*" lists every file; "**/" also matches the top level.'),
      path: z
        .string()
        .describe(`Directory to search. Defaults to "${opts.displayPath("/")}".`)
        .optional(),
    }),
    execute: async (args: Record<string, unknown>) => {
      const pattern = args.pattern as string;
      if (!pattern) return error("pattern is required");
      const searchPath = normalizeArtifactPath(typeof args.path === "string" ? args.path : "/");
      if (!searchPath) return error("path must be a valid virtual directory");

      const entries = await source.list();
      if (searchPath !== "/" && !entries.some((entry) => entry.path.startsWith(`${searchPath}/`))) {
        return error(`Directory not found: ${opts.displayPath(searchPath)}`);
      }
      const scoped =
        searchPath === "/"
          ? entries
          : entries.filter((entry) => entry.path === searchPath || entry.path.startsWith(`${searchPath}/`));
      const matched = scoped.filter((entry) => {
        const relative = searchPath === "/" ? entry.path.replace(/^\/+/, "") : entry.path.slice(searchPath.length + 1);
        return (
          matchGlob(relative, pattern) ||
          matchGlob(entry.path, pattern) ||
          matchGlob(opts.displayPath(entry.path), pattern)
        );
      });
      matched.sort((a, b) => (b.lastModified ?? 0) - (a.lastModified ?? 0) || a.path.localeCompare(b.path));

      const visible = matched.slice(0, opts.maxPathResults);
      const lines = visible.map((e) => {
        const size = e.size != null ? ` (${e.size}B)` : "";
        return `${opts.displayPath(e.path)}${size}`;
      });
      if (visible.length < matched.length) {
        lines.push(`(Results truncated at ${opts.maxPathResults}; use a more specific path or pattern.)`);
      }

      return text([`# ${matched.length} files matching "${pattern}"`, ...lines].join("\n"));
    },
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Create the identical read/grep/glob contract for any logical file space. */
export function createReadonlyFileTools(source: ReadonlyFileSource, options: FileToolsOptions): Tool[] {
  const opts = resolveOptions(options);
  return [createReadTool(source, opts), createGrepTool(source, opts), createGlobTool(source, opts)];
}

/** Create the complete read-write toolset while retaining the traditional operation order. */
export function createFileTools(source: WritableFileSource, options: FileToolsOptions): Tool[] {
  const opts = resolveOptions(options);
  return [
    createReadTool(source, opts),
    createEditTool(source, opts),
    createDeleteTool(source, opts),
    createGrepTool(source, opts),
    createGlobTool(source, opts),
  ];
}
