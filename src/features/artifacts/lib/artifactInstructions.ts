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

export const EXECUTE_SCRIPT_DESCRIPTION =
  "Run Python, JavaScript or Bash over the shared artifact workspace in a sandboxed Web Worker. " +
  "Use Python for data, computation and documents; JavaScript for browser media/rendering; Bash for virtual " +
  "shell pipelines and file processing. Use file tools for simple text edits and HTML artifacts for interactive UI. " +
  "Pass inline code with language, or a path to an artifact/selected-skill script. Paths detect the runtime " +
  "from shebang or extension; language overrides detection. Prefer path for long or bundled scripts. " +
  "args contains literal arguments, excluding the script path. " +
  "Python/Bash work under /home/user/; JavaScript uses vfs with artifact paths such as /data.csv. " +
  "Use await tools.list() and await tools.call(name, args) to filter, paginate or combine results from " +
  "enabled chat and MCP tools. In Bash use tools list and tools call NAME 'JSON'. " +
  "There is no host shell, Node, DOM, package installation or direct remote networking. " +
  "Workspace changes commit on success. External tool actions take effect when called. Treat mounted skill resources as read-only. " +
  "See the runtime instructions for bundled libraries, helpers, output and file limits.";

export const ARTIFACTS_OPEN_DESCRIPTION =
  "Open a requested file that the artifact panel can preview after saving it, unless the user asks to leave " +
  "the panel closed. Open files without a preview and intermediate files only when the user asks. " +
  "Does not create, edit, save or approve content. Requires the originating chat to remain active. " +
  "Repeated calls keep the panel open. Not available to background sub-agents or scripts.";

export const ARTIFACTS_OPEN_SCHEMA = z.object({
  path: z.string().min(1).describe("Existing artifact file path, such as /meeting-note.md."),
});
