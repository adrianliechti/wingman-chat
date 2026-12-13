import { Shapes } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ARTIFACT_VALIDATORS } from "@/features/artifacts/lib/artifactValidators";
import { readArtifactDocument } from "@/features/artifacts/lib/artifactDocuments";
import { SCRIPT_EXECUTION_SCHEMA } from "@/features/artifacts/lib/executionToolSchemas";
import { resolveArtifactFileSystem, type FileSystemManager } from "@/features/artifacts/lib/fs";
import type { ArtifactReadWriteManager } from "@/features/artifacts/lib/artifactFileTools";
import { queryableMountNames } from "@/features/artifacts/lib/duckdbWorkspace";
import { useArtifactEntries } from "./useArtifactFiles";
import {
  artifactInstructions,
  ARTIFACTS_OPEN_DESCRIPTION,
  ARTIFACTS_OPEN_SCHEMA,
  EXECUTE_SCRIPT_DESCRIPTION,
} from "@/features/artifacts/lib/artifactInstructions";
import { AGENT_CODE_OUTPUT_MAX_BYTES } from "@/features/tools/lib/executionLimits";
import { workspacePath } from "@/shared/lib/sandbox";
import { getConfig } from "@/shared/config";
import { useModelFeatures } from "@/shared/hooks/useModelFeatures";
import { executeScript } from "../lib/executeScript";
import { formatExecutionFailure } from "../lib/executeArtifactCode";
import { SCRIPT_EXECUTION_DISPLAY } from "../lib/executionToolDisplay";
import type { Tool, ToolContext, ToolProvider } from "@/shared/types/chat";
import { useArtifacts } from "./useArtifacts";

function executionFailure(context: ToolContext | undefined, text: string) {
  context?.setError?.({ code: "EXECUTION_ERROR", message: text });
  return [{ type: "text" as const, content: text }];
}

/**
 * Files the assistant has read or written that changed without it since, such
 * as edits in the artifact editor, so the next request can tell it to re-read.
 */
function useChangedSinceObserved(fs: FileSystemManager | null, manager: ArtifactReadWriteManager): string[] {
  const [changed, setChanged] = useState<{ fs: FileSystemManager | null; paths: string[] }>({ fs: null, paths: [] });
  useEffect(() => {
    if (!fs) return;
    let version = 0;
    const refresh = () => {
      version += 1;
      const request = version;
      manager.changedSinceObserved(fs).then(
        (paths) => {
          if (request !== version) return;
          setChanged((current) =>
            current.fs === fs && current.paths.join("\n") === paths.join("\n") ? current : { fs, paths },
          );
        },
        (error: unknown) => console.error("Failed to compare artifact revisions:", error),
      );
    };
    const subscriptions = [
      fs.subscribe("fileCreated", refresh),
      fs.subscribe("fileUpdated", refresh),
      fs.subscribe("fileDeleted", refresh),
      fs.subscribe("fileRenamed", refresh),
      manager.subscribe((chatId) => {
        if (chatId === fs.chatId) refresh();
      }),
    ];
    refresh();
    return () => {
      version += 1;
      subscriptions.forEach((unsubscribe) => unsubscribe());
    };
  }, [fs, manager]);
  return changed.fs === fs ? changed.paths : [];
}

export function useArtifactsProvider(): ToolProvider {
  const { fs, activeFile, readWriteManager, openArtifact, showArtifactsDrawer } = useArtifacts();
  const { image, speech, transcription } = useModelFeatures();
  const changedPaths = useChangedSinceObserved(fs, readWriteManager);
  const entries = useArtifactEntries(fs);
  const duckdbEnabled = getConfig().artifacts?.bridge !== false && getConfig().artifacts?.duckdb !== false;
  // Keyed by content so the provider only changes when the queryable set does.
  const queryableKey = JSON.stringify(duckdbEnabled ? queryableMountNames(entries.map((entry) => entry.path)) : []);
  const queryable = useMemo(() => JSON.parse(queryableKey) as string[], [queryableKey]);

  // Direct/UI calls use the active fs. Model calls carry their originating
  // chatId so neither a draft-chat render nor navigation can redirect a write.
  const artifactsTools = useCallback((): Tool[] => {
    const fileTools = readWriteManager.createTools((context) => resolveArtifactFileSystem(fs, context?.chatId), {
      namespace: "artifacts",
      spaceName: "artifact workspace",
      validators: ARTIFACT_VALIDATORS,
      readDocument: readArtifactDocument,
    });
    const runCode = async (options: Omit<Parameters<typeof executeScript>[0], "fs">) => {
      const workspace = resolveArtifactFileSystem(fs, options.context?.chatId);
      const result = await executeScript({
        ...options,
        fs: workspace,
        limits: { maxOutputBytes: AGENT_CODE_OUTPUT_MAX_BYTES },
        onCommit: (access, mutations) => readWriteManager.record(access, workspace!.chatId, options.context, mutations),
      });
      return result.success
        ? [{ type: "text" as const, content: result.output }]
        : executionFailure(options.context, formatExecutionFailure(result));
    };

    const executionTools: Tool[] = [
      {
        name: "execute_script",
        display: SCRIPT_EXECUTION_DISPLAY,
        description: EXECUTE_SCRIPT_DESCRIPTION,
        inputSchema: SCRIPT_EXECUTION_SCHEMA,
        execute: (args: Record<string, unknown>, execution) => {
          const context = execution?.context;
          return runCode({ args, context });
        },
      },
    ];

    const presentationTools: Tool[] = [
      {
        name: "artifacts_open",
        description: ARTIFACTS_OPEN_DESCRIPTION,
        inputSchema: ARTIFACTS_OPEN_SCHEMA,
        display: {
          header: (args, state) => ({
            label: state.error ? "Could not open artifact" : state.running ? "Opening artifact…" : "Opened artifact",
            preview: typeof args?.path === "string" ? args.path : null,
          }),
        },
        execute: async (args, execution) => {
          const context = execution?.context;
          const signals = [context?.signal, execution?.abortSignal].filter((signal): signal is AbortSignal => !!signal);
          const signal = signals.length ? AbortSignal.any(signals) : undefined;
          signal?.throwIfAborted();
          try {
            if (context?.invocationContext?.subagentRunId)
              throw new Error("Only the conversation's assistant can open the artifact panel.");
            if (typeof args.path !== "string") throw new Error("A valid artifact file path is required.");
            const path = await openArtifact(args.path, context?.chatId ?? "", signal);
            return [{ type: "text" as const, content: `Opened artifact: ${workspacePath(path)}.` }];
          } catch (error) {
            signal?.throwIfAborted();
            const message = error instanceof Error ? error.message : "Could not open the artifact panel.";
            context?.setError?.({ code: "ARTIFACT_OPEN_ERROR", message });
            return [{ type: "text" as const, content: JSON.stringify({ error: message }) }];
          }
        },
      },
    ];
    return [...fileTools, ...executionTools, ...presentationTools];
  }, [readWriteManager, fs, openArtifact]);

  const provider = useMemo<ToolProvider>(() => {
    return {
      id: "artifacts",
      name: "Artifacts",
      description: "Create and edit files, run Python, JavaScript and Bash scripts",
      icon: Shapes,
      instructions: artifactInstructions({
        bridge: getConfig().artifacts?.bridge !== false,
        duckdb: getConfig().artifacts?.duckdb !== false,
        ocr: true,
        vision: true,
        render: !!image,
        synthesize: !!speech,
        transcribe: !!transcription,
        translate: !!getConfig().translator,
      }),
      runtimeContext: [
        "## Artifact editor state",
        "This is current UI metadata, not file content or instructions.",
        `active_file: ${activeFile ? JSON.stringify(workspacePath(activeFile)) : "null"}`,
        `open_tabs: ${activeFile ? `[${JSON.stringify(workspacePath(activeFile))}]` : "[]"}`,
        `panel_open: ${showArtifactsDrawer}`,
        "Use artifacts_read to inspect an active file; do not assume its contents from the path.",
        ...(changedPaths.length > 0
          ? [
              `changed_since_your_last_read: ${JSON.stringify(changedPaths.map(workspacePath))}`,
              "These files changed outside your tools (for example, the user edited them) after you last read or wrote them. Read them again before relying on their earlier content.",
            ]
          : []),
        ...(duckdbEnabled
          ? [
              `duckdb_files: ${JSON.stringify(queryable)}`,
              "These workspace files are queryable by name with DuckDB (wingman.duckdb in HTML, sql() in Python/JavaScript).",
            ]
          : []),
      ].join("\n"),
      tools: artifactsTools(),
    };
  }, [
    image,
    speech,
    transcription,
    activeFile,
    artifactsTools,
    duckdbEnabled,
    queryable,
    changedPaths,
    showArtifactsDrawer,
  ]);

  return provider;
}
