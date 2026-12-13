# Browser AI integration

All AI execution stays in the browser. The Go server continues to host the SPA
and proxy `/api/v1`; no TypeScript service or provider secret is added to the
frontend.

## Framework ownership

- `@ag-ui/core` supplies the event discriminators and protocol types for events
  Wingman produces. The dependency is pinned to the same version TanStack uses.
- `@tanstack/ai` owns the model/tool loop, streamed messages, tool validation,
  structured output, embeddings, speech, transcription, and OpenTelemetry
  middleware. `@tanstack/ai-openai` supplies the gateway's Responses and media
  adapters, including provider serialization and SDK retries. Interrupted response
  streams fail the run; there is no custom replay of partially streamed requests.
- `@tanstack/ai-client` owns chat messages, streaming, batch queueing, interrupts,
  client persistence, realtime state, and dictation through `AudioRecorder`.
- `@tanstack/ai-react` owns the React chat lifecycle through `useChat`, including
  loading, queue and interrupt subscriptions, thread changes, and cleanup.
- `@tanstack/ai-compaction` owns provider-context trimming and summarization.
- `@tanstack/ai-mcp` owns MCP initialization, discovery, calls, resources, prompts,
  and connection cleanup. The SDK HTTP transport supplies browser OAuth.
- `@tanstack/ai-skills` owns skill catalogs, loading, resource tools, and per-run
  activation through its portable skills API.
- `@tanstack/markdown` owns Markdown parsing and rendering for chat replies,
  artifact previews, clipboard HTML and Word export. Chat behaviour the docs
  profile lacks (bare URL autolinks, single-newline line breaks, `$$` and
  `\( \)` math, `:shortcode:` emoji, Noto emoji spans) lives in
  `src/shared/lib/markdownExtensions.ts` as synchronous extensions; the
  streaming profile keeps unfinished constructs stable while a reply arrives.
  KaTeX and TanStack Highlight stay lazy and outside the parser.
- `@tanstack/react-query` owns remote inventories: the model catalog, MCP
  availability and the skill template index. One shared `QueryClient`
  (`src/shared/lib/queryClient.ts`) serves hooks and helper calls alike, so
  `resolveModel`, `useModelFeatures` and the pickers read the same cached list,
  refreshed on focus, reconnect and age. That list decides which model-backed
  features exist (see [model catalogue](model-catalog.md)).
- MCP apps use `AppFrame` and `AppBridge` from `@mcp-ui/client`, the renderer used
  by TanStack's `MCPAppResource`. It owns iframe initialization and delivery of
  initial tool input and results.

The integration follows [TanStack AI](https://tanstack.com/ai/latest),
[MCP](https://tanstack.com/ai/latest/docs/tools/mcp),
[realtime](https://tanstack.com/ai/latest/docs/media/realtime-chat), and
[MCP Apps](https://tanstack.com/ai/latest/docs/mcp/apps). Examples that put
orchestration in a server route are adapted to the application's browser-only
execution requirement. The installed package sources define the precise APIs.

All `@tanstack/ai*` packages use 1.x and are upgraded together. Chat streams
require the conversation's stable `threadId`; native subagents receive their
child thread id. Standalone parsing, speech, transcription, and interpreter
calls create their own thread ids. Compaction summaries use
`<conversation-thread-id>:compaction`, separate from the history they summarize.

## Markdown compatibility

Code blocks and source editor mirrors share a lazy `@tanstack/highlight@1.2.12`
registry with all 79 shipped definitions (including plaintext). Unknown languages
and sources over 30,000 characters stay readable as plain text. React renders
`tokenize()` output directly, preserving source whitespace and escaping code as
text. The built-in Markdown highlighter callback is unnecessary because our
components own the code-block wrapper and preview controls. Theme changes use
CSS variables, with GitHub Light and One Dark Pro; they do not retokenize code.
There is no Shiki runtime or dependency. Markdown block editing only mutes the
structural markers identified by Highlight; it no longer uses TextMate scopes
to dim individual inline delimiters and link destinations.

This follows Highlight's [custom-renderer API](https://tanstack.com/highlight/latest/docs/guides/output-and-css)
and [theme API](https://tanstack.com/highlight/latest/docs/guides/themes).
The [Markdown adapter](https://tanstack.com/markdown/latest/docs/guides/syntax-highlighting)
is for the default Markdown-owned wrapper. Highlight is a documentation
highlighter, so syntax coloring is less detailed than an editor grammar.

TanStack remains the sole Markdown parser. Its [documented syntax scope](https://github.com/TanStack/markdown#readme)
is a subset of CommonMark/GFM, so this migration does not claim complete parity
with the former remark pipeline. Shared extensions add indented code, basic
setext headings (text lines followed by `===` or `---`), entities in prose,
destinations and titles, explicit/bare URL and email links, and emoji shortcodes.
Chat additionally enables soft line breaks, math and Noto emoji. Clipboard and
Word export use the same syntax extensions, but keep math as source and soft
newlines as prose. KaTeX remains lazy and ordinary math disallows trusted commands.

`markdownSource.ts` shares the literal-region guards used by math-alias
normalization and streaming-link cleanup. Code fences (including quoted/list
fences), indented code, multiline code spans, complete links, reference
definitions and HTML tags are protected from these source edits. The React
components retain table actions, code previews, artifact resolution and state
across streaming updates. Word export preserves workspace links and renders
footnote references and bodies as numbered text.

Multiline setext headings are accepted only when TanStack classifies the text
before the underline as one paragraph. Tables, HTML blocks and math must not
become headings when a trailing `---` arrives. Display math uses a block node,
so React never nests its block container inside a paragraph. Titles are decoded
once with their escapes intact; image alt text is left as TanStack parsed it,
because its AST no longer distinguishes escaped entities from ordinary ones.

The compatibility layer deliberately avoids rewriting quote markers or trailing
spaces: doing so requires duplicating the parser's block/container rules, and
the attempted rewrites changed blank paragraphs, headings and nested quotes
during streaming. Remaining gaps have executable expected-failure tests in
`markdownParity.test.ts`:

| Syntax                          | Remaining difference                                                                                                                                                                 | Workaround                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| Lazy blockquote continuation    | Unmarked continuation lines become outside paragraphs, including in nested quotes.                                                                                                   | Prefix every quoted line with the full `>` depth.                             |
| Entities in image alt text      | `&amp;` stays literal. Escaped entities and entities inside code spans are preserved.                                                                                                | Use the actual character in alt text.                                         |
| Two-space hard break in exports | TanStack trims trailing spaces, so the break becomes a soft newline. A backslash immediately before those spaces can also be consumed as a break. Chat already breaks soft newlines. | Use a backslash immediately before the newline; escape any literal backslash. |

Other boundaries: display math should have a blank line before its opening
delimiter; incomplete math stays literal. Raw HTML uses the explicit allowlist
in `markdownHtml.ts`; arbitrary tags/attributes are not preserved. This differs
from both the old chat HTML handling and the old clipboard HTML passthrough.
The DOCX converter's pre-existing limitations remain: nested list content and
non-paragraph blockquote children are not fully exported. These tests are a
targeted application parity suite, not a full CommonMark conformance claim.

`markdownStreaming.test.ts` feeds every character prefix (including split UTF-16
pairs) and every word prefix through the same `prepareMarkdownSource` entry point
as the UI, then parsing and rendering. It checks fence contents against the
unmodified parser, safe output, table stability and quote boundaries during the
stream. Browser tests feed both chunk sizes through the React component,
including deferred rendering, then verify math, links, emoji, tables and tasks,
and that existing code-preview state survives the stream. Incomplete constructs
can change presentation as their closing syntax arrives; code source must stay
intact, and completed input must match the non-streaming render.

## Shared execution and removed code

Chat connects native [`useChat`](https://tanstack.com/ai/latest/docs/ui/react)
to browser-local `streamRun` through the SDK's `stream()` connection helper,
which handles in-process cancellation. The runner calls native `chat()`.
The connection forwards TanStack's run, parent, thread, and
resume context. There is no application token buffer, tool-execution loop,
queue controller, manual React client lifecycle, or recursive queue drain.
A draft receives its thread ID before saving, so its first send keeps the same
native client. Voice messages enter that transcript through `setMessages`;
completed voice tools retain their call arguments alongside the result.
Delegation uses `defineAgent` and native nested streams. Retrieval-only agents
return strings directly; the SDK creates their child text events and parent
tool results, including empty results. One-shot interpreter
`llm`/`vision` calls use the same stream through a short `run` helper, with only
their own prompt and no tools. Noninteractive callers collect messages using
TanStack's `StreamProcessor`; they do not create an interactive `ChatClient`.

TanStack starts a turn's server tools together, in call order. `streamRun`
orders them with a scheduler: tools marked `parallel` overlap with their
`parallel` neighbours, and any other call waits for every earlier call and
holds back the calls after it, as wingman-agent does with read-only effects.
Artifact, project, repository and skill lookups, `list_skills`, the internet
server, MCP tools annotated `readOnlyHint`, and `create_image`, which writes
only new files that later calls cannot know, are parallel. Edits, scripts,
`project_copy`, `ask_questions`, `artifacts_open` and other MCP tools keep
their call order, so a script sees a copy, image or MCP change requested
before it. The per-chat workspace lock already serializes every artifact
operation in request order. Delegated agents are not scheduled.

`AgentRunController` and its parallel lifecycle event protocol have been removed.
Chat progress follows native middleware callbacks and stream chunks. Tool-result
cleanup uses `onToolPhaseComplete.results` instead of scanning the transcript.
Run results contain only status, messages, and an optional error. Plain runtime
context carries cancellation and child workspace identity; it has no counters.

Application event producers and consumers use `EventType` and `AGUIEvent` from
`@ag-ui/core`. `streamRun` applies TanStack's `normalizeStreamChunk` and the
SDK's `EventSchema` before publishing native events. This converts TanStack's
in-process token usage objects to AG-UI's `usage` arrays and retains extension
data in metadata. Direct subagent replies, transcript snapshots and local
errors use the SDK types without type assertions. Provider adapters retain
TanStack's `AdapterYieldChunk` for finish reasons and authoritative text
replacements. The `structured-output.complete` custom event belongs to
TanStack's structured-output contract. Inline UI uses A2UI v1.0 surface messages rendered from assistant text;
AG-UI carries the surrounding agent event stream. See [Inline UI](inline-ui.md).

`Client.complete()` and `Client.summarizeHistory()` have been deleted. `Client`
retains provider configuration, structured-output tasks, media activities, and
gateway endpoint contracts. Unused per-turn/message callbacks were removed;
observers use native middleware hooks.

The application no longer creates `invoke_agent` or `execute_tool` spans around
TanStack's own spans. Native [OpenTelemetry middleware](https://tanstack.com/ai/latest/docs/advanced/otel)
owns the root, model, and tool lifecycles and their metrics. A small tracer bridge
passes the native tool context to delegated work and MCP annotations, including
when the browser has no asynchronous context manager. This removes duplicate
tool spans and duration reporting. Structured results also rely on TanStack's
schema validation instead of parsing the validated value a second time.

TanStack's native `UIMessage[]` is the only transcript: the runtime holds it,
the chat store and OPFS persist it, and every view renders it. There is no
application message format and no projection. `ChatClient` owns the live
messages; the persistence adapter in `useChatRun.ts` writes them to the existing
chat store and OPFS persistence queue, skips the echo the runtime writes back
during hydration, and applies every later mutation (a failed run, retry, voice or
external messages, editing an earlier turn) to the native transcript. App data
rides in the `metadata` records TanStack reserves for it (`src/shared/lib/messages.ts`):
on a message `runId`, `usage`, `error` and `kind` (`summary` or `runtime_feedback`);
on a text part `phase`, `artifactRef`, `artifactSelection` or `source`; on a
tool-result part `meta`; on a media part `filename`. MIME types use native
`source.mimeType`, including persisted blob references. Rich tool output uses native result `content`, and failures
use native `state` and `error`. Older saved tool `metadata.result` and
`metadata.error` migrate to native fields when loaded. The old structured
`metadata.content` copy migrates into the UI part's `meta.mcpResult` for apps, or is dropped
when unused. MCP app bindings use native `UIResourcePart.serverId`,
`resource.uri`, `toolName` and `toolCallId`. Its `meta.ui` retains resource CSP
and permissions; `meta.appDisplayMode` is an initial hint, and `meta.mcpResult`
preserves the original MCP response for app replay: structured content, app-only
`_meta`, and original content blocks that native conversion resolves or simplifies.
Legacy app fields move off tool-result metadata onto the UI resource part on
load, including nested conversations. Older duplicate MIME types move onto the native
source; generated-file lists become artifact deltas. This conversion remains at the
storage boundary so old chats stay readable. The renderer reads current fields only.
Supported modes come from the app handshake.

The application-owned metadata fields are:

| Owner                       | Field                     | Purpose                                                                               |
| --------------------------- | ------------------------- | ------------------------------------------------------------------------------------- |
| Message `metadata`          | `runId`                   | Correlates a turn with its run and trace.                                             |
| Message `metadata`          | `usage`                   | Model, input/cached/output/reasoning token counts and reasoning replay scope.         |
| Message `metadata`          | `error`                   | The run failure (`code`, `message`), displayed with retry.                            |
| Message `metadata`          | `kind`                    | Marks a compaction summary or hidden internal feedback.                               |
| Text `metadata`             | `phase`                   | Distinguishes commentary from the final answer.                                       |
| Text `metadata`             | `artifactRef`             | Identifies a workspace file reference, revision and display name.                     |
| Text `metadata`             | `artifactSelection`       | Stores a highlighted passage, path and optional line range.                           |
| Text `metadata`             | `source`                  | Identifies verification or guardrail feedback.                                        |
| Media `metadata`            | `filename`                | Names previews and downloads.                                                         |
| Tool result `metadata.meta` | `artifactDelta`           | Records file mutations for verification and generated-file tracking.                  |
| UI resource `meta`          | `ui`                      | Preserves server resource metadata; CSP and permissions are applied.                  |
| UI resource `meta`          | `appDisplayMode`          | Initial display preference; the handshake defines supported modes.                    |
| UI resource `meta`          | `mcpResult`               | Original content, structured content, private metadata and error flag for the widget. |
| Chat `metadata`             | `@tanstack/ai-compaction` | Middleware checkpoints, scoped by thread and child.                                   |
| Chat `metadata`             | `@tanstack/ai-compaction:usage` | Provider usage of the last model call, which the next check counts from.        |

TanStack and adapters also retain their own protocol metadata, such as provider
tool-call identifiers and `metadata.tanstack` wire state. These are library-owned.

Message-level `error` records a failed run
for retry; usage events are attached to messages so token counts survive reload.
A `RunSidecar` per thread collects tool display data, rich failure details,
text phases and each turn's run and usage while streaming. It restores these
on native parts when the transcript is persisted. Commentary and final-answer
phases live on text parts, without duplicating text in message metadata; saved
`textSegments` migrate on loading. Older messages without original provider
item ids replay as ordinary assistant text; migration never invents response
ids. Native `metadata.tanstack.responseItems` retain each item's text length;
older phased records gain missing lengths on load. The Responses adapter owns
id/phase replay. Execution and history replay send the same text
descriptions of binary tool outputs to the provider. Inline user
files retain their filename, MIME type, and bytes as gateway `input_file` items,
including Office documents and text files beyond the native adapter's PDF-only
document contract. Upload preservation and text extraction remain independent
of this request serialization.

`@tanstack/ai` 1.3.0 and `@tanstack/openai-base` 1.0.3 shipped
[native answer-item replay](https://github.com/TanStack/ai/pull/2087). The adapter
records item lengths and restores boundaries when core merges adjacent text,
so no Vite transform or dependency prebundling patch is needed. Live display
phases and final-only structured-output selection still use the gateway adapter.

Dictation uses the native recorder's encoded blob directly, following the
[audio recording guide](https://tanstack.com/ai/latest/docs/media/audio-recording).
It prefers WebM/Opus and falls back to the browser's supported recording format.
Microphone selection, pending-permission cancellation, duplicate stops, and
navigation cancellation remain at the composer boundary. The unused PCM/WAV
encoding module and its exports have been deleted. Realtime voice keeps its
PCM worklet because that is the gateway's streaming protocol.

## Additional native features

Skills follow the [portable skills guide](https://tanstack.com/ai/latest/docs/skills/agent-skills)
and [custom source contract](https://tanstack.com/ai/latest/docs/skills/writing-adapters).
A bytes-only source connects the selected OPFS library, lazy Studio templates,
and installed plugins to `withSkills`. The middleware adds the catalog and
`load_skill`; `createResourceTool` supplies `read_skill_resource`. The handwritten
catalog XML, loading schemas, resource tool implementation, and skill-content
envelope have been removed. Wingman disables TanStack's default 4,000-estimated-token
catalog cap with `maxCatalogTokens: Infinity`, keeping every selected skill
available. Model context limits still apply; history compaction does not shrink
the skills catalog in the system prompt.

Providers can supply native chat middleware through `ToolProvider.chat`. The
same filtered selection reaches main chat and delegated runs, including agents
invoked from voice. Realtime itself uses the native tool factories and catalog
renderer because it has no chat middleware. Activation belongs to one run or
voice tools instance, so duplicate loads return TanStack's short marker without
suppressing a different conversation. The skill editor reuses instructions and
edits already present in the current run.

Plugin skill names are qualified (`plugin:skill`, with URL-encoded plugin ids)
in both the catalog and interpreter mount paths. This fixes resource collisions
between same-named plugin and personal skills. Compaction retains the full
native skill result, including resources and compatibility, and ignores later
already-loaded markers. Saved `read_skill` results remain readable; their plugin
argument is used to distinguish legacy identities. New calls use `load_skill`
with `name`, and `read_skill_resource` with `skill` and `path`.

`execute_script` always takes a `language` (`python`, `javascript`, or `bash`)
with either inline `code` or `path` to an artifact or selected skill resource
(including qualified plugin resources). A file script uses its recognized
shebang, then its extension (`.py`, `.js`/`.mjs`/`.cjs`, `.sh`/`.bash`);
`language` decides only when the file has neither, so a guess for a script the
model has not read cannot run it in the wrong runtime. Source syntax is never
guessed. Optional `args` supplies script arguments without shell parsing.
Resource resolution happens after mounting the selected files; an existing
artifact at the same path retains precedence. Mounted resource files are removed
from the committed snapshot, so execution does not edit the skill bundle.

During model runs, `execute_script` captures the caller's filtered tool catalog.
`tools.list()` and `tools.call(name, args)` in Python and JavaScript, and the
Bash `tools` command, use the execution's private message port. The host
validates arguments and runs calls in submission order so live approvals and
MCP elicitations have a single owner. Each script gets 1,000 tool requests,
including discovery. The script receives MCP structured results or text and
returns its own output to the model.
Repository, project read and skill tools can also be called this way. Tools
that acquire the workspace lock use the direct chat path. Scripts access their
mounted files through the runtime's filesystem. An editor Run has an empty tool catalog.

All three interpreters start in `/home/user` with that directory as `HOME`.
File tools, attachment references, script metadata and helpers use the same
absolute paths. For example, `data/sales.csv` and `/home/user/data/sales.csv`
name one file at startup. Selected skills appear under `/home/user/skills/`.
`/tmp/` is scratch space for one execution. An artifact in a folder called
`tmp` remains available at `/home/user/tmp/`.

The workspace transaction keeps storage keys such as `/data/sales.csv`.
Each worker mounts a snapshot and returns file contents on success. The host
removes injected skill files and commits the snapshot, including deletions,
under the chat's workspace lock. Python reuses loaded packages while resetting
the workspace and scratch files between runs. Python and Bash compare bytes
to preserve unchanged files even when a script restores older timestamps.

For compatibility, file tools, helpers and the JavaScript VFS accept old
artifact keys. Native Python and Bash file operations treat a leading slash
as the runtime root. A new file left under a previously absent top-level
name can be recovered on success. A conflict with an input or another output
fails the run and reports the workspace path to use.

Python file scripts receive `__file__`, their own `__main__` module, `sys.argv`,
and sibling imports. The loader inspects the entry script and its static local
imports for bundled dependencies before execution; it does not execute modules
to discover imports or install packages. Relative file I/O remains rooted at
`/home/user/`. Local modules, argument lists and import paths are reset between
runs; bundled library imports remain cached. Successful `sys.exit(0)` completes
normally, while a nonzero exit fails without committing workspace changes.
JavaScript scripts receive `process.argv`, `__filename` and `__dirname`, with
resources available through `vfs`. They retain the existing browser runtime:
no Node module loader or Code Mode dependency is involved.

Bash uses just-bash in a fresh worker. File scripts receive `$0` and literal positional arguments and can
invoke `bash`/`sh` scripts. Use `$(dirname "$0")` for adjacent resources; the
current just-bash version does not reliably populate `BASH_SOURCE`. Shell
state resets each run. Successful snapshots commit text and binary file
creations, modifications and deletions through the same workspace transaction
as Python and JavaScript; failed or cancelled runs do not commit. Native
programs, Python/Node subprocesses, package installation and direct networking
are unavailable. `ocr` and `extract` read virtual files and use the configured
extraction bridge; `llm` accepts prompts and piped text and uses the owning
run's model by default. These service commands support stdout redirection and
`-o` output files. LLM calls have fresh context, as in Python and JavaScript.

MCP tools use [lazy tool discovery](https://tanstack.com/ai/latest/docs/tools/lazy-tool-discovery).
Chat initially sends the native discovery tool with a short catalog (tool names
and their first description sentence). TanStack supplies schemas on demand,
executes discovered tools, and restores discoveries from saved history. Built-in
workspace tools remain eager. Discovery adds a model round trip the first time a
tool is needed, counted as one native model iteration. Realtime voice continues
to receive full tool definitions. The interpreter's isolated `llm()` requests have an empty tool catalog.

Text-only results retain TanStack's JSON string representation across storage
round trips, so discovery does not require an application cache. Media results
remain native content parts. Removed or disabled tools cannot be re-enabled by
an old discovery result. The chat displays discovery as **Find tools**.

Streaming uses the native client's immediate strategy so Stop retains every
received token. Markdown reveals large incoming chunks across animation frames,
catching up within 100 ms of the latest update. This affects presentation only:
the native transcript and persistence receive complete chunks immediately.
Finishing or stopping shows the full received text, and reduced-motion settings
disable the reveal. MCP `isError` results reach TanStack's failure lifecycle while
preserving widget and display data.

Enable [native debug logging](https://tanstack.com/ai/latest/docs/advanced/debug-logging)
with `VITE_AI_DEBUG=true npm run dev`. It covers chat, structured output, speech,
and transcription, including provider frames and tool arguments/results in the
browser console. The switch is disabled in production builds. Chat runs now
also pass the stable workspace chat id as TanStack's `threadId`.

## Queueing, interrupts, and persistence

[Message queueing](https://tanstack.com/ai/latest/docs/chat/queueing) uses
`whenBusy: "queue"` and `drain: "batch"`. Pending sends are displayed and can be
removed using native queue IDs. Stop, failure, and switching conversations discard
queued messages. The previous held-message policy and manual retry controls have
been removed. Retry retains completed tool work and removes the failed answer.
A fresh send excludes abandoned calls from model execution; only an explicit
interrupt resume may execute an unanswered historical tool call.

`ask_questions` uses TanStack's resumable tool-input protocol. `ChatInterrupts`
renders native generic form interrupts and opt-in
[tool approvals](https://tanstack.com/ai/latest/docs/tools/tool-approval), with
native batching, cancellation, staging, and resume. Questions in a parallel tool
batch wait for all answers. No blanket approval policy is added. The existing
schema-driven form renders the controls; native interrupts own their lifecycle.
The tool asks 1–3 questions and shares its controls with Inline UI. Choices may
include a short `description` and a `recommended` badge; recommendations never
preselect an answer. Choice questions permit a written answer by default
(`allow_other: false` enforces a fixed set). Booleans require an explicit Yes/No
choice, and unanswered optional fields are omitted. Local presentation hints
preserve question order without changing remote MCP schemas. Accepted answers
are validated again after resume and retain the typed `{ answered, answers }`
result contract. Completed tool messages show readable answer summaries using
the original question and option labels, including after reload. Skip retains
the existing `{ answered: false, action: "decline" }` contract.
Image confirmations use native approval. MCP form and URL elicitation use a live
callback because transport requests cannot be resumed by replaying the tool.

[Client persistence](https://tanstack.com/ai/latest/docs/persistence/client-persistence)
saves messages and pending interrupt descriptors through the existing store.
Approval definitions are registered before hydration. A reload can restore a
question or approval and resume it without replaying completed sibling tools.
The storage boundary accepts writes only from its mounted client, so native
cleanup after a thread switch cannot erase a pending approval. Explicit Stop
still clears it.
When an older record contains an interrupt without a supported native binding,
loading clears the whole pending batch and preserves the transcript. The original
record is kept in `chat.legacy.json`. The user can send a fresh message without
replaying the abandoned tools; valid bound approvals still resume normally.
Only paused interrupts retain a resume pointer: this browser-only application
has no durable executor that could continue a running generation after reload.

`chats/<id>/chat.json` is the stored chat record, version 2: chat metadata, the
native `UIMessage[]` with media parts replaced by `blob:` references, the
runtime's optional `resume` pointer (pending interrupt descriptors) and a
`metadata` map of middleware state such as compaction checkpoints, keyed by
namespace and thread (a subagent's context is scoped under the same thread).
Subagent parts and their child messages are stored as TanStack holds them.
Reasoning stays a thinking part whose signature packs the gateway's reasoning
id, ciphertext, text, summary and producing deployment.

Chats saved before version 2 (the application's own `Message[]` with tool
outputs as user turns, `pendingRun` and `compactions` in opaque signatures)
migrate when loaded (`src/shared/lib/chatMigration.ts`). The migration is one
way, deterministic and idempotent: a chat that is loaded but never saved again
yields the same record each time, and the next save writes version 2. Old
backups therefore stay restorable; restore validation accepts both shapes.
Memory evidence recorded before the migration pointed at projected message ids
(`result-<id>`, `<id>-2`) that no longer exist; such notes become drafts on the
next reconciliation.

## Compaction and application middleware

[withCompaction](https://tanstack.com/ai/latest/docs/advanced/compaction) checks
provider context before each model call, including after tool output. Its
`clearToolResults()` strategy runs first, followed by `summarizeOldest()` when
needed. The check counts from the usage the provider reported for the previous
model call (`countTokens: "usage"`) and estimates only the messages added since,
so instructions, tool definitions and tokenizer differences are in the count.
Before a thread's first model call, after an edit to covered history, and for a
provider that reports no input usage, the estimate applies. Summaries use
native `chat()` and telemetry. The configured model and
threshold remain respected; disabling compaction disables these strategies.
The full saved transcript stays intact. The native token estimator receives the
same text descriptions of tool media as the provider, so binary bytes do not
trigger compaction. Custom summary replacement, the summarizer client method,
and overflow retry branches are gone.
Old saved summary markers remain readable.
The native metadata capability stores checkpoints in the chat record's
`metadata` field, namespaced by middleware and scoped by thread and child. TanStack
validates the source prefix and strategy identity before reuse, including the
summarizer and threshold. Edited history invalidates the cache. Each child gets
its own checkpoint scope, including parallel calls to the same agent.
Compaction runs on canonical messages before attachment loading and request
context injection. Those later steps use the compacted provider view and cannot
restore cleared outputs from presentation metadata.
The summary request replaces media parts with their names, so neither local
`blob:` references nor attachment bytes reach the gateway — the summarizer is a
bare model id whose modality support is unknown, and a rejected summary would
abort the run. Stored messages and checkpoint source prefixes keep their
original references.
Checkpoint provider views retain text descriptions of tool media rather than
duplicating its bytes in middleware metadata.

[Application middleware](https://tanstack.com/ai/latest/docs/advanced/middleware)
handles provider-only request preparation, progress display, and rich tool
metadata. A small policy keeps loaded skill instructions when
compaction removes their original tool result: native skill activation is
deduplicated within a run. Compaction and this policy also run in native children,
with each child's cancellation signal. The strategies choose what to keep by the
framework's estimates and recent-message retention, which does not guarantee
that an oversized latest request fits. When the provider rejects a request as
too long for its context window, the middleware compacts and repeats that model
call once. The strategies are composed as in `@tanstack/ai-compaction` 1.1.1
(`escalate` in `chatCompaction.ts`): 1.1.0 skips every strategy while the
estimate is under the budget, which left both a provider count over the budget
and the overflow retry without effect. Replace `escalate` with
`composeStrategies` once 1.1.1 can be installed.

The [agentic cycle](https://tanstack.com/ai/latest/docs/chat/agentic-cycle) is
TanStack's `chat()` loop with `maxIterations(100)`, tool validation, and execution.
The limit applies independently to each parent and child, including tool calls
used to repair their work.
The application no longer maintains a shared model-call budget, custom turn
counter, or synthetic `MAX_TURNS` failure/Continue action. Native iteration-limit
completion keeps the produced messages and follows TanStack's normal outcome.
Workspace verification is middleware inside this cycle. `onToolPhaseComplete`
collects changed paths from tool-result metadata; `onConfig` checks those files
before the next model call and supplies provider-only findings. The model repairs
failures through ordinary tool calls within the native iteration limit, or
explains unresolved findings. Verification no longer restarts a finished answer
or enforces a separate repair budget. Job/manifest persistence and readiness
phases are gone. HTML dependency, Office, PDF, image, and syntax checks remain
browser-local. Only changed files are read, with the workspace index used for
dependency checks. Interrupted runs restore changed paths from saved tool
results when continuing. Artifact chips also use those results, including
subagent writes, moves, and deletions.

The loading indicator derives from ChatClient's loading state. Before an
assistant message exists, the UI projects a temporary placeholder without adding
it to the saved transcript. Its message identity varies the label between
responses while keeping it stable during a response.

[Native subagents](https://tanstack.com/ai/latest/docs/chat/subagents) receive
parent context and a delegated task, stream nested message parts, and can pause
for input. They inherit selected capabilities, attachment preparation, workspace
access, and cancellation. Their artifact mutations
reach parent verification. Realtime's `agent` tool uses the same one-shot runner
and returns the final text because the voice protocol has no nested chat cards.
Realtime delivers native assistant messages with tool-call/result parts and UI resources
to storage. Tool metadata and failures live on the result; only the tool's text output
reaches the voice model. Its confirmation callback remains live during the session.
The chat renders one disclosure per child conversation. A child's parent tool
call/result stays in the saved history and model context but does not add a
duplicate UI row. Research uses readable queries and Markdown sources in the
existing tool display; delegation JSON and internal agent names stay out of the
default view. Approvals and elicitation forms sit inline after the current turn,
inside the scrolling transcript, so they cannot overlay earlier answers.
Direct voice tools retain live confirmations. A delegated text run that pauses
for native input or approval asks the user to continue in chat; the one-shot
voice adapter cannot present and resume that child interrupt.

The remaining optional TanStack integrations include native memory storage and its separate Code Mode runtime.
Modern MCP input-required
resume still needs a separate integration: the public raw `callTool` API does
not accept input responses, while native tool execution normalizes away the full
initial result required by saved widgets. Existing legacy MCP form/URL requests
continue through the transport bridge.

## Runtime limits

The installed TanStack packages and Wingman's call sites were audited for runtime
caps. The catalog cap is disabled; the following other bounds apply independently:

| Area                        | Current bound                                                       | Owner and behavior                                                                                                                                                                                                                                                                                                    |
| --------------------------- | ------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Selected skills catalog     | Unlimited                                                           | Wingman passes `maxCatalogTokens: Infinity`; no skills are dropped. Portable loading/resource tools impose no separate skill-count or content-size cap.                                                                                                                                                               |
| Skill metadata              | Name: 64 characters; description: 1,024 characters                  | Wingman's skill parser and shipped-skill validator enforce the file format.                                                                                                                                                                                                                                           |
| Agent loop                  | 100 model turns per run                                             | `agent.ts` overrides TanStack's default of 5. One turn can contain multiple tool calls.                                                                                                                                                                                                                               |
| Output tokens               | Chat: 64,000; titles: 8,000; other structured extraction: 16,000    | Wingman defaults for models with a known output capacity. Explicit budgets are clamped to that capacity; `0` omits the request budget.                                                                                                                                                                                |
| History compaction          | Model-dependent threshold: 90,000–272,000 tokens         | Enabled when `chat.compaction` is configured. Model/deployment overrides apply; `0` disables it. TanStack preserves about half the budget as recent messages and 3 recent tool results with our chosen strategies. The count starts from provider-reported usage, which includes instructions and tool schemas; the first model call of a thread is estimated without them. This is not a hard context-window guarantee. |
| MCP tool discovery          | 100 pages                                                           | TanStack throws if tool-list pagination exceeds the cap or repeats a cursor. This limits pages, not the number of tools.                                                                                                                                                                                              |
| MCP requests                | Tool calls: 15 minutes; other requests: 60 seconds by default       | Wingman's native MCP bridge explicitly extends tool calls and requests progress. Progress does not reset the deadline. Other requests use the MCP SDK default.                                                                                                                                                        |
| Text SDK requests           | 5 minutes to response headers per attempt; 2 automatic retries      | The native SDK clears its timeout at response headers. Streaming has no duration or inactivity limit; Stop and caller-provided abort signals cancel it. A tool call does not consume the next model request's header deadline. Embedding requests explicitly disable retries.                                         |
| Queued user messages        | Unlimited                                                           | Wingman's native `useChat` queue does not set `maxSize`.                                                                                                                                                                                                                                                              |
| Voice context/configuration | 8,000 post-instruction tokens; 15-second configuration confirmation | Wingman's gateway realtime session requests truncation and bounds its audio-configuration handshake.                                                                                                                                                                                                                  |

The gateway router's default first-output deadline is two minutes per provider
attempt, with sequential failover. Multiple slow attempts can exceed the browser's
five-minute header allowance. Once streaming starts, the gateway sends SSE
keepalives every 15 seconds to protect idle connections.

Other library bounds are narrower in scope: parent-run ancestry traversal stops
after 64 hops to guard against cycles; compaction debug previews show at most 24
messages with 4,000 characters each. These do not cap the saved transcript.

Optional APIs that Wingman does not currently use have additional defaults:
filesystem skill discovery walks at most 6 levels; HTTP stream reconnects allow
5 attempts without progress with a 250 ms delay; reload rejoin waits 2 seconds;
the in-memory durable stream retains up to 1,024 completed runs for 5 minutes and
waits 100 ms for a missing run's first chunk; tool-cache storage holds 100 entries;
video generation polls for up to 10 minutes. Native image-edit adapters enforce
model-specific source-image counts (usually 16); Wingman image rendering instead
uses its gateway endpoint. OpenTelemetry content capture has a 100,000-character
default cap, but Wingman disables content capture.

## Compatibility boundaries

`chatMigration.ts` converts chats saved before the native transcript on load, so
existing media, reasoning payloads, artifacts and tool display metadata remain
readable. `agent.ts` supplies native tool definitions and application middleware;
TanStack owns the full model/tool cycle, and `RunSidecar` attaches what the
runtime only holds as text.

`aiProvider.ts` selects dynamic gateway model aliases with `extendAdapter`, keeps
cancellation attached to provider requests, and omits an empty multipart model
field when selecting the gateway default. The embedding boundary retains the
resolved model identity returned by the gateway for retrieval indexes.
`gatewayText.ts` extends the native Responses adapter to retain commentary and
final-answer phases on live text parts, resolved model identity, and the
gateway's reasoning context mode. It forwards inline documents using the same
file contract as the pre-migration client; supported formats still depend on the
gateway deployment. Native parsing still handles the stream. Completed response
text is authoritative even when deltas are partial or differ; replacements use
the standard `MESSAGES_SNAPSHOT` event to update the native client and persistence.

Chat runs request `reasoning.summary: "auto"` by default, with any configured
summary style taking precedence. This opts into visible Claude thinking rather
than signed blocks with empty text, including deployments behind opaque aliases.
Structured helper calls keep summaries opt-in.

`Client.chatOptions()` owns SDK option placement for chat, subagents and
structured helpers. TanStack 1.x provides a native
[`chat({ reasoning })` option](https://tanstack.com/ai/latest/docs/migration/reasoning-option),
but the gateway keeps its wire-level reasoning in `modelOptions`: it accepts
opaque aliases and `concise`/`detailed` summary styles, while the native option
requires model reasoning metadata and exposes only a summary boolean. Moving
the property alone would silently lose alias reasoning and summary styles. Cross-provider
history support does not replace the gateway's deployment-bound ciphertext guard.

The provider SDK already retries HTTP rate limits twice. Once exhausted,
`streamRun` formats `metadata.tanstack.retryAfterMs` before ChatClient converts
the event to an Error and drops that metadata. The displayed wait rounds up to
whole seconds and survives transcript persistence. Missing or invalid delays
retain the generic message. TanStack's optional `chat({ retry })` policy would
add retries after the provider SDK's attempts, so it remains disabled. Its
prompt-cache API likewise stays opt-in until gateway behavior is verified.

Conversation loading includes native `isHydrating`, disabling composer sends
and retries until hydration completes. The saved hydration snapshot remains:
it prevents the native persistence echo from overwriting enriched messages or
pending interrupts, which the loading flag alone cannot do. The controlled test
adapter likewise remains because `fakeText()` does not cover its unfinished
streams and application-specific message metadata.

Reasoning signatures retain the producing deployment alias, visible signed text,
and its separate summary through native model/UI conversions. Saved pre-migration
reasoning remains readable. Ciphertext is replayed only for the same deployment;
selecting a model does not relabel earlier reasoning. A recognized reasoning
rejection before any response content triggers one retry without ciphertext and
removes the rejected payload from saved history, including Claude's rejection of
an assistant message ending in thinking. A failed run ends with its own error
turn in the saved transcript. Retry resends from the last committed tool result;
a partial answer, reasoning without an answer, or an unanswered tool call is
regenerated rather than continued, so the provider never receives a trailing
assistant message. While an interrupt continuation has failed, the interrupt
card owns the retry and the transcript records no separate error.

Structured extraction uses TanStack's `combinedStructuredOutputSource()` event
contract to select the final answer instead of concatenating commentary with JSON.
TanStack continues to normalize optional fields and validate the result schema.
These repairs span two boundaries. The gateway owns missing upstream text deltas
and provider signature rejection; its Responses adapter can append a missing
final-text suffix, but a contradictory snapshot must fail because already emitted
SSE text cannot be replaced. Its signature wrapper scopes replay by deployment
and retries a recognized rejection once before forwarding any completion. It
preserves tool results and compaction state during that retry.

The client still needs final-answer JSON selection: commentary and final messages
are valid separate Responses items, while the native TanStack adapter concatenates
their text. The extended reasoning signature also retains separate visible text
and summary across TanStack conversions. Keep the client fallback until gateway
rollout and retry ownership are coordinated; a gateway fix alone does not remove
those adapter limitations or invalidate older saved conversations.

`npm run test:e2e:sdk` compares the app with the official OpenAI SDK using identical
captured live gateway responses, including text, phases, reasoning, function calls,
usage, and persisted replay. `WINGMAN_SDK_MODELS` selects a comma-separated model
list; the default covers OpenAI, Anthropic, and Gemini. Absent and null optional
fields are normalized, while text and opaque signatures are compared exactly.
The gateway's `TestRepairSDKCrossProvider` and
`TestRepairSDKDoesNotRetryAfterOutput` exercise both API directions with fixed
upstream responses. Its opt-in `TestRepairLiveAnthropicSDKReplay` uses
`WINGMAN_SDK_LIVE_URL` to test the reverse live path with the Anthropic SDK,
including signed reasoning replay through OpenAI and Anthropic backends.

Compaction requests a new summary with a final user instruction, avoiding an
assistant-prefill request that gateway providers can reject.

`gatewayRealtime.ts` implements `RealtimeAdapter` for the existing WebSocket
protocol and audio recorder/player. The upstream OpenAI realtime adapter uses
WebRTC and does not expose the gateway URL or input/output device choices this
application needs. The compatibility adapter also preserves interruption offsets,
configuration readiness, and per-session cleanup. Rebinding native clients updates
executable tools without reconnecting the physical socket.

`mcpConfig.ts` normalizes static gateway/direct server declarations, plugin servers, and
companion endpoints. `usePluginProviders` supplies declarations and parent ownership;
`useMcpClients` owns all live clients, connection attempts, callbacks, retries, and disposal.
Endpoint or header changes replace the client even when its ID is unchanged. Removed clients
abort pending retries and authorization; callbacks from superseded clients cannot publish state.

`ToolsProvider` owns selection and agent requirements separately from connection status.
Plugin MCP servers inherit selection and policy from the plugin parent. Historical child
selections are pruned. OAuth storage is keyed by the normalized full endpoint URL (path and
query included), independently of server IDs and plugin installation. Endpoint-bound legacy
credentials migrate without reauthentication. `mcpAuthFetch.ts` serializes SDK OAuth grants
per endpoint across clients/tabs, while ordinary MCP requests remain concurrent. PKCE state
belongs to the individual popup. The internal companion name retains the public
`BRIDGE_URL` environment variable and `bridge.url` JSON contract.

`mcpTransport.ts` forwards the SDK transport while exposing server metadata
and change notifications to the workspace. The MCP SDK handles both legacy
elicitation and modern `input_required` retries through one registered handler.
Wingman queues form display after capturing the active tool owner; the SDK owns
request IDs, state echoing, round limits and cancellation. Forms stop when their
request or owning tool ends. Follow-up prompts replace accepted URL status
without cancelling the tool. Resource reads use
local cancellation because the native MCP resource API has no signal argument.
Calls and discovery use the native client's APIs.

`McpApp.tsx` uses the renderer's `AppFrame` primitive because TanStack's current
`MCPAppResource` wrapper does not accept the initial tool result or the display
mode callbacks needed by saved widgets. The host boundary supplies existing
capabilities, tool visibility policy, display mode, theme, CSP, and permissions.
Tools emit TanStack's native `ui-resource` event after eagerly reading the linked
HTML. The part persists the HTML and original MCP result; reopening uses those
bytes without another resource read or tool call. A failed resource read leaves
the normal tool result available. Migrated URI-only parts read their HTML when
opened; records without an original MCP result reconstruct it from native content.
Voice execution also forwards UI resource events into its stored tool round.
The iframe stays mounted when switching between inline and fullscreen display. Restoring a
saved widget never changes provider selection. Disabled providers show an explicit enable
button; disabling a plugin tears down its widgets, and retrying authentication is a user action.

Connecting the MCP client alone does not wire interactive widgets. TanStack's
`useMcpAppBridge` sends calls to an explicit HTTP endpoint; its
`createMcpAppCallHandler` reconnects from a serializable transport descriptor on
each call. Wingman's browser OAuth transport is a live custom transport, whose
native `getInfo()` cannot supply that descriptor. The host instead forwards
`tools/call` through the current authenticated connection, checks app visibility,
and preserves the full MCP response. Widget `ui/message` actions call chat's
`sendMessage`; links use the host's URL policy. These paths are covered by browser
tests with real SDK bridges and sandboxed iframes against a fixture MCP transport.
The initial `ui/notifications/tool-input` and `ui/notifications/tool-result`
delivery follows the MCP Apps protocol; it replays the original call's data.

Gateway-only extraction, rendering, search, translation, segmentation, and guard
endpoints keep their existing request helpers; TanStack has no equivalent for
these endpoint contracts. Workspace persistence, file tools, memory, and audio
device ownership remain application responsibilities.

Chat classification uses the gateway's `/v1/systemone` endpoint. Each request
passes one JSON object as `state`, with `latest_user_message` and
`earlier_messages` containing sanitized message objects. This keeps content parts
and conversation context structured, excludes tools and runtime feedback, and
replaces binary attachments with text placeholders. The questions reference
these fields explicitly: one Choice selects the main category and one independent
Noul evaluates each risk. Category thresholds use the Choice's `confidence`;
risk thresholds use the Noul's yes probability. Configured classification
`effort` is forwarded for API compatibility, but the gateway currently ignores
it. Its completion adapter explicitly disables reasoning.
Each risk's true criterion includes its configured name and description:
question IDs are application keys and are not sent to the underlying model.

This follows the [TypeSafe state guidance](https://docs.typesafe.ai/concepts/state)
and [OpenRouter classification example](https://openrouter.ai/docs/cookbook/evaluate-and-optimize/jev-classification).
JevBench's [native adapter](https://github.com/fstandhartinger/jevbench/blob/main/jevbench/adapters/typesafe.py)
likewise passes the original structured state directly, with rubric definitions
in the questions rather than encoding them into the content. Questions in one
request cannot depend on each other's answers; risk warnings take precedence
over category consent in application code.

Categories and risks require an explicit `id`, unique within their respective lists.
The classifier, warning acknowledgments, and telemetry use this permanent ID;
`name` is a display label that can be renamed independently. When migrating
existing configuration, set each ID to its previous name-based slug (trim the
name, lowercase it, and replace whitespace with underscores) to preserve telemetry
history. Keep IDs unchanged for wording changes; assign a new ID when the
meaning changes materially.

### Classification metrics and wingman-insights

With `telemetry` enabled, classification uses the same `wingman` OTel meter
and `/telemetry/v1/metrics` exporter as native model usage. The chat hook records
`wingman.classification.score`, a Wingman histogram, once for the winning
category and once per risk whose probability meets its effective threshold. Cancelled, superseded, failed, and skipped
classifications record no scores. Reporting runs before consent selection, so
acknowledged risks and categories without consent still appear in analytics.
Reporting failures never block warnings. Gateway provider calls own classifier
usage and cost; browser Evaluate spans describe the client-side operation.

Each observation's value is category confidence or the risk's yes probability.
Its attributes are:

| Attribute                          | Meaning                                                                                                         |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `gen_ai.operation.name`            | `evaluate`                                                                                                      |
| `gen_ai.request.model`             | Configured classifier model                                                                                     |
| `gen_ai.conversation.id`           | Opaque saved chat ID, used to count classified prompts per conversation                                         |
| `user.id`                          | Attached by the Go telemetry proxy from `X-Forwarded-User`, when available                                      |
| `user.email`                       | Attached by the Go telemetry proxy from `X-Forwarded-Email`, falling back to an email-shaped `X-Forwarded-User` |
| `wingman.classification.kind`      | `category` or `risk`                                                                                            |
| `wingman.classification.id`        | Permanent configured category/risk ID                                                                           |
| `wingman.classification.threshold` | Effective configured threshold                                                                                  |
| `wingman.classification.matched`   | Whether confidence is at least the threshold                                                                    |

The resource's `service.name` defaults to `wingman-chat` and can be changed with
`telemetry.name` in `config.json` or the `TELEMETRY_NAME` environment variable.
The Go proxy overwrites it on every metrics and traces export, like the user
identity.
Message/run IDs, message text, attachment names, descriptions, and consent text
are not metric labels.
Category scores below threshold are recorded too; risk scores below threshold
are omitted. Risk observations count threshold matches, so they do not provide
a denominator for risk rates. These are counts of reported classification results,
not distinct prompts: editing or retrying a message can produce another score,
just as it produces another model operation. Identity and delivery are best effort.

The frontend does not supply user identity. The Go server enriches every metric
data point at `/telemetry/v1/metrics`, including browser model-observation metrics, and
every span at `/telemetry/v1/traces`, with the authenticated proxy headers. It
replaces payload-supplied `user.id` and `user.email` and removes those keys from
resource and scope attributes, and from span events and links. Missing
identity headers leave observations unattributed. The authentication proxy must
overwrite these headers and prevent direct untrusted access to the Go server,
matching Wingman's header-auth trust boundary. Directory enrichment and group
membership remain in Insights; no groups are added as metric labels.

Gateway provider spans are authoritative for tokens and cost in Insights. Browser
model/root spans retain their raw usage attributes for trace inspection, but
Insights excludes their counters from accounting. Browser model histograms are
exported as `wingman.chat.client.token.usage` and
`wingman.chat.client.operation.duration`; gateway metrics retain `gen_ai.*`.
Categories, risks, tool execution, and MCP metadata continue to be collected.

Provider requests carry an explicitly injected `traceparent` to connect gateway
spans to the browser operation. Classification scores include the opaque chat ID
as `gen_ai.conversation.id` so Insights can calculate classified prompts per
conversation. Chat IDs are not included in model-usage metrics or provider request
headers. MCP tool spans carry `wingman.mcp.server.id` and `gen_ai.tool.name`.

The Go telemetry proxy stamps `wingman.telemetry.source=chat` on resource
attributes and removes client-supplied `service.peer.name`. Insights recognizes
gateway accounting by its instrumentation scope
`github.com/adrianliechti/wingman`; a browser resource cannot claim that scope
to become authoritative. Custom service names do not affect this rule.

The metrics and traces proxies accept the browser exporters' OTLP/HTTP JSON
format with lowerCamelCase structural field names, optionally
gzip-compressed, with an 8 MiB limit on both compressed and decompressed input.
Unsupported media types/encodings and malformed payloads are rejected before
forwarding; an export too large to buffer cannot be enriched, so it is rejected
rather than forwarded unattributed (browser batches stay far below the limit,
since span content capture is off). Logs are forwarded unmodified. Local Vite
development proxies directly to the collector, bypassing Go identity enrichment.

The browser metrics exporter uses delta temporality, matching the gateway and
insights' `SUM(count)` / `SUM(sum)` aggregation. See the
[OTel metrics data model](https://opentelemetry.io/docs/specs/otel/metrics/data-model/)
for histogram and temporality semantics. Collectors must preserve delta
histograms when forwarding to insights.

The wingman-insights `/v1/metrics` handler stores `wingman.*` metrics, including
classification scores and browser loop measurements. `count` is the number of
observations, `sum` is their total score/value, and additional dimensions remain
in the JSON `attributes` column. Raw chat spans and their tool/MCP metadata
remain queryable even though only gateway provider counters are billed.

Future dashboard queries should filter
`metric_name = 'wingman.classification.score'` and reuse the existing
app/user/session/model filters. Group by classification kind, ID, and matched
status from `attributes`. Sum category counts for category distribution and
risk counts for threshold matches. Average
score is `SUM(sum) / SUM(count)`. Count only category observations for a
classification-volume chart when categories are configured; adding category and
risk counts would count the same evaluation multiple times. The current store
does not retain histogram buckets, so these rows support averages and rates,
not score percentiles or individual-message inspection. Classifier-model
filters refer to the classifier, not the response model. Cost by category needs
additional correlation with response-model requests.

### Direct insights delivery

The Go telemetry proxy honors `INSIGHTS_ENDPOINT`. A bare endpoint receives the
signal's default OTLP path (`/v1/traces`, `/v1/metrics`); an explicit path is used
verbatim. Logs continue to go only to the primary collector.

For metrics, Insights is the synchronous primary destination: its admission
acknowledgement or failure reaches the browser, including HTTP 503 and
`Retry-After`. The original collector receives a separate bounded best-effort copy.
For traces, the collector remains primary and Insights receives its existing
best-effort copy. Both destinations receive the same identity-enriched payload;
only transport headers travel to Insights, never browser credentials. With
`INSIGHTS_ENDPOINT` unset, the configured collector remains primary for both.

Use only one route per producer into Insights. A collector receiving a direct
producer's mirrored exports must not fan them back into Insights; this would
inflate usage, tool counts, and older-client metrics.

### Immediate classification export

Classifications use a separate OTel meter provider and delta HTTP exporter.
`recordClassification` starts a non-blocking flush after recording a browser-
accepted result. A new result during an export schedules a serialized follow-up;
a hidden-page visibility change also flushes. Other metrics keep their 60-second
interval. The installed exporter uses fetch keepalive for small requests and
retries transient failures, retaining the same payload. All observations for one
result share `wingman.classification.event_id`, an opaque UUID. Category/risk IDs,
thresholds, conversation metadata, privacy, and cancelled/superseded-run guards
are preserved.

Insights acknowledges admission to its bounded memory queue, then combines users'
metrics into one transaction every 5 seconds, or at 1,000 datapoints or 4 MiB of
queued protobuf payload. At 10,000 pending datapoints or 32 MiB, including writes
in progress, it rejects admission with retryable 503. Failed database batches are
retained for retry. A transactional, retention-pruned event ledger deduplicates
new classification results, while older clients without IDs remain compatible.
Graceful shutdown stops admission and drains before closing the database.
Queue health and failure counters are exposed at Insights `GET /metrics`.
Deploy Insights before this chat change.

This protects already-started small exports during normal tab closure. Browser
keepalive has size/concurrency limits; offline delivery and process termination
are not guaranteed. Exhausted exporter retries can still lose data. The server
queue is deliberately volatile: a crash can lose acknowledged, uncommitted data.
Dashboard queries normally see admitted classifications within five seconds plus
transaction time; the dashboard's own refresh interval determines display delay.

## Verification

Unit integration tests exercise the actual TanStack model loop, OpenAI adapter,
MCP client, realtime client, and renderer bridge. Browser suites exercise compiled
chat UI, queueing/cancellation, saved conversations, memory, voice devices and
interruptions, and MCP sandbox behavior. Gateway end-to-end tests additionally
require a configured live deployment; local mocked transport tests do not prove
that every deployment alias accepts the native provider schema.

`npm run test:e2e:classification` evaluates the example config against labelled
synthetic prompts through the real gateway with `effort: "none"`. It checks
categories above their configured threshold and exact risk sets, including exclusions, follow-ups, topic changes,
multiple risks, long prompts and multilingual requests. Set
`WINGMAN_CLASSIFICATION_CONFIG` to another config JSON file to compare wording,
or `WINGMAN_CLASSIFICATION_REPEATS` to check repeat stability. The summary reports
raw category accuracy, risk accuracy, accepted category errors and choices below
the configured confidence threshold. These samples support regression checks; production
threshold calibration needs representative labelled requests, as described in
the [TypeSafe confidence guidance](https://docs.typesafe.ai/confidence).
