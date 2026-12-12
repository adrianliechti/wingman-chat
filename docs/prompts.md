# Prompt contracts

Prompts should describe the behavior the runtime can support: the task, available
context, applicable tools, output contract, and conditions for asking or stopping.
Optimize for reliable interpretation before reducing length. Keep exact paths,
API signatures, persistence rules, and recovery instructions when they prevent
concrete failures.

The shared chat prompt owns general response and completion behavior. Personas
set conversational defaults; requested roles, languages, artifact styles, and
output formats take precedence. Provider prompts own their tool-specific rules.
Standalone title, rewriting, optimization, and memory calls need their
own instructions because they do not inherit the shared chat prompt.

## September 2026 review

Reviewed all 40 text prompts and the inline memory prompts against their callers,
schemas, and tool implementations. Compared the local Codex checkout's
`codex-rs/ext/skills/src/catalog_prompt.rs` and
`codex-rs/prompts/templates/compact/prompt.md` for skill selection and operational
handoffs. Applied explicit scope and context rules while retaining Wingman's
runtime contracts. OpenAI's [voice prompting guidance](https://developers.openai.com/api/docs/guides/voice-prompting#what-changed-in-realtime-2)
also informed trigger conditions and separation of spoken replies from tool work.

The resulting changes address these failure modes:

- Personas imposed unrelated restrictions or claimed priority over later
  instructions. Teacher now distinguishes requested practice from direct answers.
- Skill optimization encouraged broad keyword triggers and removed useful
  resource references. It now preserves scope, paths, interfaces, and complete
  bodies. Drafts are sent as JSON user data, separate from system instructions.
- Custom rewrite instructions could be corrupted by JavaScript replacement
  tokens such as `$&`. Literal replacements now preserve them.
- Subagents denied having history even when it was supplied. Their brief now
  defines scope, and they use the context actually provided. Research retains its
  parent-reporting role and handles search-only or fetch-only configurations.
- Voice formatting rules could apply to generated files. They now govern spoken
  replies; files and tool arguments retain their required syntax.
- Interpreter guidance confused HTML interfaces with workers without a DOM.
  HTML library guidance now has one owner. PDF and SVG conversion explicitly
  require `await`; OCR selection considers coverage instead of a character count.
- Preview services and standalone exports had conflicting requirements. Prompts
  now distinguish preview, folder export, and self-contained HTML delivery.
- Memory composition and migration allowed declining in prose while their
  schemas required a note. Both now accept `{"notes": []}` as an explicit decline;
  the application preserves existing memory and reports or retries the failure.

The text-prompt inventory decreased from 9,156 to 6,568 whitespace-delimited
words, mostly by reducing personas and repetition. These prompts are loaded
selectively, so this is an inventory measurement, not a per-request token saving.
Memory provenance, repository extraction rules, and document-library constraints
remain explicit.

## December 2026 review: artifact prompts and tool contracts

Every chat with artifacts enabled sends the artifact instructions and the nine
artifact tool definitions with each model call, so their size is a per-request
cost. This pass gave each rule one owner and removed restatements, following the
same exercise in the sibling agent's prompts:

- A tool's description holds what a call needs when it is written; the
  instructions hold what applies across tools. `artifacts_open` owns when the
  panel opens, so the rule disappears together with the tool for sub-agents.
  The file tools own create-versus-edit and the reread-on-mismatch rule, which
  their error messages already repeat at the moment it matters.
- Schema property descriptions say what the name and type do not: an example
  path, a unit, a non-obvious default. Restated names, defaults and "omit when
  unused" are gone.
- `execute_script` requires `language`. Inline code without it was the one
  selector mistake models kept making. A script file still decides its own
  runtime from its shebang or extension; the declared language fills in only
  when the file has neither.

One shortening was reverted by measurement. Reducing the `execute_script`
description to a pointer at the Code execution section made two models write
bare artifact paths (`/docs/out.txt`) in Bash and Python more often. Where files
are mounted stays in the tool description, next to the code being written.

### Measuring a prompt change

`npm run test:compare:prompts -- --models a,b --runs 3 --label name` runs seven
scenarios against real models with the production instructions and file tools.
Scripts execute in the production shell and the bundled Pyodide, so a path
mistake costs a failed script and another model call, as it does in the
application. A run passes when the workspace holds the requested result; model
calls, failed scripts, rejected calls and tokens are reported beside it. Run it
on the commit before a change and again after it.

Five models (GPT 6.3 Astra, Claude Haiku 5.5, Gemini 4 Hydrogen, GLM 5.3 Flash,
Inkling 2 Small), three runs per scenario, low effort, 105 runs per side:

|                                    | Before    | After     |
| ---------------------------------- | --------- | --------- |
| Instructions and tools, characters | 29,659    | 24,723    |
| Runs with the requested result     | 102       | 105       |
| Input tokens                       | 3,623,509 | 3,023,918 |
| Model calls                        | 415       | 401       |
| Scripts that failed                | 11        | 8         |
| Calls the tool rejected            | 3         | 0         |

The three runs that failed before: two models saved a requested Markdown file
without opening it, and one Bash script wrote to a bare artifact path, exited 0
and lost the file. Inline code without a language went from three calls to
none; reads at bare artifact paths from six to two. An earlier run of nearly
the same wording gave 105 runs, 3,152,879 input tokens and 414 model calls, so
the token reduction repeats while single outcome counts move from run to run:
three runs per cell is a small sample.

## Behavioral checks

Twelve paired samples used GPT-6 Astra at low effort through the application's
gateway client. Tool scenarios used deterministic fixtures to check calls and
arguments. Checks covered direct tutoring answers, requested practice, persona
format overrides, CSV escaping and missing values, full-context rewrites,
handoffs with failed work and pending approval, inherited subagent history,
search-only research, voice-created Markdown, awaited PDF rendering, skill
resource preservation, and embedded instructions in skill drafts.

All revised samples met their checks. Two baseline failures were observable:
Teacher asked for a grade level instead of the requested answer, and skill
optimization dropped the referenced script and format document. Other samples
met the checks both before and after. These are focused single-sample checks;
they do not establish a general quality improvement or verify real media services.

Unit tests separately cover literal prompt inputs, schema-compatible memory
declines, unchanged storage, and a successful migration retry. For future edits,
test the behavior at the caller boundary rather than asserting prompt wording.
