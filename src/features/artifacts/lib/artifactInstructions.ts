import { z } from "zod";
import artifactsInstructionsText from "../prompts/artifacts.txt?raw";
import bridgeInstructionsText from "../prompts/bridge.txt?raw";
import documentsInstructionsText from "../prompts/documents.txt?raw";
import duckdbInstructionsText from "../prompts/duckdb.txt?raw";
import interpreterInstructionsText from "../prompts/interpreter.txt?raw";
import llmInstructionsText from "../prompts/llm.txt?raw";
import ocrInstructionsText from "../prompts/ocr.txt?raw";
import renderInstructionsText from "../prompts/render.txt?raw";
import synthesizeInstructionsText from "../prompts/synthesize.txt?raw";
import transcribeInstructionsText from "../prompts/transcribe.txt?raw";
import translateInstructionsText from "../prompts/translate.txt?raw";
import visionInstructionsText from "../prompts/vision.txt?raw";

/** Which optional artifact capabilities the deployment has configured. */
export interface ArtifactCapabilities {
  /** HTML pages can call back into the app. */
  bridge: boolean;
  /** Workspace SQL; needs the bridge's DuckDB host. */
  duckdb: boolean;
  ocr: boolean;
  vision: boolean;
  render: boolean;
  synthesize: boolean;
  transcribe: boolean;
  translate: boolean;
}

/** The artifact provider's system instructions: a helper is advertised only when its service is configured. */
export function artifactInstructions(capabilities: ArtifactCapabilities): string {
  return [
    artifactsInstructionsText,
    interpreterInstructionsText,
    ...(capabilities.bridge ? [bridgeInstructionsText] : []),
    ...(capabilities.bridge && capabilities.duckdb ? [duckdbInstructionsText] : []),
    // Document libraries and local PDF rasterization need no backing service.
    documentsInstructionsText,
    llmInstructionsText,
    ...(capabilities.ocr ? [ocrInstructionsText] : []),
    ...(capabilities.vision ? [visionInstructionsText] : []),
    ...(capabilities.render ? [renderInstructionsText] : []),
    ...(capabilities.synthesize ? [synthesizeInstructionsText] : []),
    ...(capabilities.transcribe ? [transcribeInstructionsText] : []),
    ...(capabilities.translate ? [translateInstructionsText] : []),
  ].join("\n\n");
}

/**
 * What a call needs at the moment it is written: the selector, where files are and
 * when changes land. Runtimes, libraries and helpers belong to the Code execution
 * instructions.
 */
export const EXECUTE_SCRIPT_DESCRIPTION =
  "Run Python, JavaScript or Bash over the artifact workspace in a sandboxed Web Worker. Pass code with language, " +
  "or the path of an artifact or selected-skill script. Python and Bash see the workspace under /home/user/: " +
  "artifact /data/in.csv is data/in.csv from the working directory, or /home/user/data/in.csv; a bare /data/in.csv " +
  "is outside the workspace. JavaScript uses artifact paths with vfs. There is no host shell, Node, DOM, package " +
  "installation or network. Workspace changes commit when the run succeeds; external tool actions take effect " +
  "when called. Code execution describes the runtimes, libraries, helpers and limits.";

/** Owns when to open the panel, so the rule disappears with the tool for sub-agents and scripts. */
export const ARTIFACTS_OPEN_DESCRIPTION =
  "Open a saved file in the artifact panel; it never creates or changes content. Call it on the finished file " +
  "after saving and before replying when the user asked for a file the panel can preview: Word and PDF documents, " +
  "Excel spreadsheets, PowerPoint presentations, Markdown, HTML, SVG and Mermaid diagrams, images, supported audio " +
  "and video, email files, tabular data such as CSV and Parquet, and plain text or code requested as the " +
  "deliverable. Skip it when the user asks to leave the panel closed. Open intermediate files and files without a " +
  "preview only when the user asks to see them. If opening fails, point the user to the clickable file item.";

export const ARTIFACTS_OPEN_SCHEMA = z.object({
  path: z.string().min(1).describe("Existing artifact file path, such as /meeting-note.md."),
});
