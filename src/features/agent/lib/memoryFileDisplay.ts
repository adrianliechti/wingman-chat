import { BrainCircuit } from "lucide-react";
import type { ToolDisplay, ToolDisplayState } from "@/shared/types/chat";
import { isMemoryPath, memoryPath } from "./memoryDocument";
import { editKind } from "@/shared/lib/file-tools";
import { toolArgumentPath } from "@/shared/lib/toolArguments";
import { toolPreviewList, toolPreviewText } from "@/shared/lib/toolPreview";

export function memoryOperationPaths(operation: string, args: Record<string, unknown>): unknown[] {
  if (operation === "edit") {
    const edits: unknown[] = Array.isArray(args.edits) ? args.edits : [];
    return edits.flatMap((edit) => {
      const entry = edit && typeof edit === "object" ? (edit as Record<string, unknown>) : undefined;
      return [toolArgumentPath(entry), ...(entry?.move_to ? [entry.move_to] : [])];
    });
  }
  // create and move calls remain in conversations saved before edit took over both.
  if (operation === "move") return [args.from, args.to];
  return [operation === "glob" || operation === "grep" ? (args.path ?? "/") : toolArgumentPath(args)];
}

const labels: Record<string, [string, string, string]> = {
  read: ["Reading memory…", "Read memory", "Memory read failed"],
  create: ["Remembering…", "Remembered", "Could not remember"],
  edit: ["Updating memory…", "Updated memory", "Memory update failed"],
  delete: ["Forgetting…", "Forgot memory", "Could not forget"],
  move: ["Organizing memory…", "Organized memory", "Memory move failed"],
  glob: ["Searching memory…", "Searched memory", "Memory search failed"],
  grep: ["Searching memory…", "Searched memory", "Memory search failed"],
};

/** Derived from persisted arguments, so old calls still render with memory off. */
export function memoryFileHeader(
  name: string,
  args: Record<string, unknown> | null,
  state: ToolDisplayState,
): ReturnType<NonNullable<ToolDisplay["header"]>> | undefined {
  if (!args || !name.startsWith("artifacts_")) return;
  const called = name.slice("artifacts_".length);
  // An edit that only creates notes, or only moves them, reads as that.
  const operation = called === "edit" ? editKind(args) : called;
  const label = labels[operation];
  if (!label) return;
  const paths = [...new Set(memoryOperationPaths(called, args).filter(isMemoryPath))] as string[];
  if (!paths.length) return;
  const note = (path: string) => {
    try {
      const relative = memoryPath(path);
      return !relative ? "All notes" : relative === "index.md" ? "Memory index" : relative.replace(/\.md$/, "");
    } catch {
      return "Memory note";
    }
  };
  const target =
    operation === "move" && paths.length === 2
      ? `${note(paths[0])} → ${note(paths[1])}`
      : paths.length === 1
        ? note(paths[0])
        : toolPreviewList(paths.map(note), "notes");
  const pattern = operation === "grep" || operation === "glob" ? toolPreviewText(args.pattern) : null;
  const preview = pattern ? `${pattern} in ${target}` : target;
  return { icon: BrainCircuit, label: label[state.error ? 2 : state.running ? 0 : 1], preview };
}
