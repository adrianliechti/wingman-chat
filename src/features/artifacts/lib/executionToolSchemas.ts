import { z } from "zod";

/**
 * Union-free execution-tool schemas shared by the UI provider and compatibility
 * tests. TanStack handles provider strictness; mutually exclusive
 * selectors can be omitted instead of serialized as
 * fake empty values. Keeping the small selector fields before the large payload
 * also avoids a Bedrock/Anthropic parameter-boundary failure seen with multiline
 * code followed by empty path/array arguments.
 */
export const SCRIPT_EXECUTION_SCHEMA = z.strictObject({
  path: z
    .string()
    .describe(
      "Artifact or selected-skill script to run instead of code, such as /analysis.py or /skills/example/scripts/run.sh.",
    )
    .optional(),
  language: z
    .enum(["python", "javascript", "bash"])
    .describe("Runtime of the code. A script path uses its shebang or extension and falls back to this."),
  args: z
    .array(z.string())
    .describe('Arguments after the script path: sys.argv[1:], process.argv.slice(2) or "$@".')
    .optional(),
  code: z.string().describe("Inline source. When present, path is ignored.").optional(),
});
