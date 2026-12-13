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
    .describe("Script to run instead of code, such as /analysis.py or /skills/example/scripts/run.sh.")
    .optional(),
  language: z.enum(["python", "javascript", "bash"]).describe("Runtime; a script's shebang or extension wins."),
  args: z.array(z.string()).describe("Script arguments.").optional(),
  code: z.string().describe("Inline source; path is ignored with it.").optional(),
});
