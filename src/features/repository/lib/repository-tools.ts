import { z } from "zod";
import { Search } from "lucide-react";
import type { RepositoryFile } from "@/features/repository/types/repository";
import { createReadonlyFileTools, type FileToolsOptions, type ReadonlyFileSource } from "@/shared/lib/file-tools";
import { inferContentTypeFromPath } from "@/shared/lib/fileTypes";
import { normalizeArtifactPath } from "@/shared/lib/sandbox";
import { splitLines, truncateLine } from "@/shared/lib/text-utils";
import { toolPreviewText } from "@/shared/lib/toolPreview";
import type { ContentPart } from "@tanstack/ai";
import type { Tool } from "@/shared/types/chat";
import type { File, FileEntry } from "@/shared/types/file";
import { reconcileRepositoryFilePaths, type ResolvedRepositoryFile } from "./repository-paths";

export interface FileChunk {
  file: RepositoryFile;
  text: string;
  similarity?: number;
  startLine?: number;
  endLine?: number;
}

type QueryChunksFunction = (query: string, topK?: number, signal?: AbortSignal) => Promise<FileChunk[]>;

interface RepositoryToolsOptions {
  /** Results for semantic search (default: 10, maximum: 20). */
  defaultSearchResults?: number;
  /** Shared read/grep/glob limits. Primarily useful for deterministic tests. */
  fileTools?: Partial<Omit<FileToolsOptions, "namespace" | "spaceName">>;
}

const DEFAULT_SEARCH_RESULTS = 10;
const MAX_SEARCH_RESULTS = 20;
const MAX_SEARCH_SNIPPET_CHARS = 400;

function textResult(text: string): ContentPart[] {
  return [{ type: "text" as const, content: text }];
}

function errorResult(message: string): ContentPart[] {
  return [{ type: "text" as const, content: JSON.stringify({ error: message }) }];
}

function pathKey(path: string): string {
  return path.normalize("NFKC").toLocaleLowerCase("en-US");
}

/** Adapt extracted repository documents to the shared read-only file contract. */
export function createRepositoryFileSource(files: readonly RepositoryFile[]): {
  source: ReadonlyFileSource;
  files: ResolvedRepositoryFile[];
} {
  const resolved = reconcileRepositoryFilePaths(files);
  const readable = resolved.filter((file) => file.status === "completed" && file.text !== undefined);
  const byPath = new Map(readable.map((file) => [pathKey(file.path), file]));

  const source: ReadonlyFileSource = {
    async list(): Promise<FileEntry[]> {
      return readable.map((file) => ({
        path: file.path,
        contentType: inferContentTypeFromPath(file.path) ?? "text/plain",
        size: new TextEncoder().encode(file.text ?? "").byteLength,
        lastModified: file.uploadedAt instanceof Date ? file.uploadedAt.getTime() : new Date(file.uploadedAt).getTime(),
      }));
    },

    async read(path: string): Promise<File | undefined> {
      const normalized = normalizeArtifactPath(path);
      if (!normalized) return undefined;
      const file = byPath.get(pathKey(normalized));
      if (!file) return undefined;
      return {
        path: file.path,
        content: file.text ?? "",
        // Extracted Office/PDF content is text even though its virtual path
        // retains the source extension.
        contentType: "text/plain",
      };
    },
  };

  return { source, files: resolved };
}

function inferredChunkLines(file: RepositoryFile, chunk: string): { startLine?: number; endLine?: number } {
  if (!file.text || !chunk) return {};
  const offset = file.text.indexOf(chunk);
  if (offset < 0 || file.text.indexOf(chunk, offset + 1) >= 0) return {};
  const startLine = splitLines(file.text.slice(0, offset)).length;
  return { startLine, endLine: startLine + splitLines(chunk).length - 1 };
}

function createSearchTool(
  queryChunks: QueryChunksFunction,
  resolvedById: ReadonlyMap<string, ResolvedRepositoryFile>,
  defaultResults: number,
): Tool {
  return {
    name: "repository_search",
    parallel: true,
    display: {
      header: (args, state) => ({
        icon: Search,
        label: state.error ? "Search failed" : state.running ? "Searching repository…" : "Searched repository",
        preview: toolPreviewText(args?.query),
      }),
    },
    description:
      "Semantic search across repository documents using natural language. Returns ranked source snippets with paths and line ranges when known. Similarity measures relevance, not confidence in a claim; read the source for surrounding context. Use repository_grep for exact text or regex patterns.",
    inputSchema: z.strictObject({
      query: z.string().describe("A specific natural-language description of the information to find."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_SEARCH_RESULTS)
        .default(defaultResults)
        .describe(`Maximum results to return. Defaults to ${defaultResults}; maximum ${MAX_SEARCH_RESULTS}.`)
        .optional(),
    }),
    execute: async (args, execution) => {
      const context = execution?.context;
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) return errorResult("query is required");

      const rawLimit = args.limit;
      if (
        rawLimit !== undefined &&
        (typeof rawLimit !== "number" || !Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_SEARCH_RESULTS)
      ) {
        return errorResult(`limit must be an integer from 1 to ${MAX_SEARCH_RESULTS}`);
      }
      const limit = (rawLimit as number | undefined) ?? defaultResults;

      try {
        context?.signal?.throwIfAborted();
        const results = await queryChunks(query, limit, context?.signal);
        context?.signal?.throwIfAborted();
        if (results.length === 0) return textResult(`No repository results for ${JSON.stringify(query)}`);

        const rows = results.slice(0, limit).flatMap((result, index) => {
          const file = resolvedById.get(result.file.id);
          if (!file || file.status !== "completed" || file.text === undefined) return [];
          const inferred = inferredChunkLines(file, result.text);
          const startLine = result.startLine ?? inferred.startLine;
          const endLine = result.endLine ?? inferred.endLine;
          const location = startLine
            ? `${file.path}:${startLine}${endLine && endLine !== startLine ? `-${endLine}` : ""}`
            : file.path;
          const rank = `rank ${index + 1}${result.similarity !== undefined ? `; similarity ${result.similarity.toFixed(3)}` : ""}`;
          const snippet = truncateLine(result.text.replace(/\s+/g, " ").trim(), MAX_SEARCH_SNIPPET_CHARS);
          return [`[${rank}] ${location}: ${snippet}`];
        });

        return rows.length > 0
          ? textResult(rows.join("\n"))
          : textResult(`No repository results for ${JSON.stringify(query)}`);
      } catch (cause) {
        context?.signal?.throwIfAborted();
        const message = cause instanceof Error ? cause.message : String(cause);
        return errorResult(`Repository search failed: ${message}`);
      }
    },
  };
}

/** Create repository_read/grep/glob from the shared core plus semantic search. */
export function createRepositoryTools(
  files: readonly RepositoryFile[],
  queryChunks: QueryChunksFunction,
  options: RepositoryToolsOptions = {},
): Tool[] {
  const { source, files: resolved } = createRepositoryFileSource(files);
  const defaultResults = Math.min(
    Math.max(options.defaultSearchResults ?? DEFAULT_SEARCH_RESULTS, 1),
    MAX_SEARCH_RESULTS,
  );
  const fileOptions: FileToolsOptions = {
    namespace: "repository",
    spaceName: "repository",
    ...options.fileTools,
  };
  const readTools = createReadonlyFileTools(source, fileOptions);
  const resolvedById = new Map(resolved.map((file) => [file.id, file]));
  return [...readTools, createSearchTool(queryChunks, resolvedById, defaultResults)].map((tool) => ({
    ...tool,
    script: true,
  }));
}
