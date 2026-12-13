# Wingman Chat

A modern, self-hostable web client for AI chat and content creation. Wingman Chat connects to any
[Wingman](https://github.com/adrianliechti/wingman) or OpenAI-compatible platform and turns it into a
full workspace — multi-model chat, an in-browser code interpreter, document & media generation, voice
conversations, retrieval over your own files, and a library of reusable skills.

## Features

### Chat

- **Multi-model chat** with configurable models, system instructions, and per-model defaults.
- **Rich Markdown rendering** — TanStack Markdown with GitHub-style tables, task lists and footnotes, syntax highlighting (TanStack Highlight), math (KaTeX),
  Mermaid diagrams, emoji, and tables.
- **Inline UI** — replies can embed small interactive interfaces (what-if calculators, filtered
  tables, charts, option buttons) as a validated JSON component tree with reactive state. See
  [docs/inline-ui.md](docs/inline-ui.md).
- **Conversation management** with optional retention, automatic summarization, and history
  optimization.
- **Chat search** shows matching excerpts and opens the first matching message with highlighted text.
  Message links use `/chat/<chatId>/<messageId>` and retain their target across reloads;
  title-only matches open the conversation normally.
- **Projects** group chats with shared instructions and files. Move existing chats between projects,
  choose an agent per conversation, and save an artifact to a project's file library for reuse.
- **Composer drafts** retain unsent text and attachments across navigation and reloads, including
  separate new-chat drafts for each project. Restore a sent message to the composer to reuse it.
- **Attachments & vision** — drop in images and documents; PDF/Office files are extracted to text.
  Attachments can be sent without accompanying text.
- **Skill autocomplete** — type `/` to select personal or installed-plugin skills for a request, even when
  automatic use is disabled. Studio skills stay available automatically and are hidden from this picker.
  Selected skills use the normal loader and remain available with their bundled resources on follow-up turns.
  Use arrow keys to navigate, Enter or Tab to select, and Escape to dismiss.
- **Screen capture** to share what you're looking at with the model.

### Tools & Agents

- **In-browser code interpreters** — one `execute_script` tool for sandboxed Python (Pyodide), JavaScript,
  and Bash (just-bash) workers, sharing artifact files and selected skill resources. File scripts select
  their runtime by shebang or extension; inline code specifies `language`. Bundled libraries and
  Bash pipelines cover data, document, media and text processing. Scripts can call enabled tools,
  including MCP servers, to combine results and save the output as an artifact.
- **Web search & browsing** for grounded, up-to-date answers.
  Research tools batch and reuse retrieval, and select relevant passages from long pages.
  See [research benchmarks](docs/research-benchmarks.md) for repeatable quality and tool-usage comparisons.
- **Sub-agents** for delegating focused, multi-step work.
- **Model Context Protocol (MCP)** — connect external tool servers through a configurable bridge.
- **Built-in tool shims** for OCR, vision, translation, transcription, speech synthesis, and rendering.

### Documents, visuals & media

Built-in skills are available in every chat and agent without a mode toggle. Instructions and
runtime references load on demand. Ask for a deliverable and Wingman saves it in your workspace:

- **Slide decks** (`.pptx`), **Word documents** (`.docx`), **spreadsheets** (`.xlsx`), and **PDFs**.
- **Charts, dashboards, and data visualizations** built from real numbers.
- **Diagrams** — BPMN-style flows, swimlanes, C4-style views, sequences and mind maps.
- **Infographics, posters, and generative/algorithmic art** across many visual styles.
- **Web pages / UI prototypes** with bundled libraries and preview services, or standalone HTML when requested.
- **Structured documents and internal communications** adapted to the audience and supplied sources.
- **Generated images** (when an image tool is configured) and **podcast-style audio**.

### Artifacts workspace

A per-conversation file system where generated and uploaded files live, with native in-app rendering
and download. Browse, preview, and iterate on artifacts side-by-side with the chat.

When artifacts are enabled, the assistant uses `artifacts_open` to show a requested file after
saving it if the panel can preview it, unless you ask to leave the panel closed. Intermediate files
and files without a preview open on request.

### Data analysis & workflows

Python includes DuckDB, pandas and PyArrow for local analysis and file generation. JavaScript exposes
Apache Arrow as the `arrow` global. Python and JavaScript can also query saved workspace files through
`await sql(...)`; HTML previews use `wingman.duckdb`. Libraries load on demand from the bundled assets.

In a chat or voice run, Python and JavaScript can inspect `await tools.list()` and invoke
`await tools.call(name, args)` with a listed name and an argument object. Bash provides
`tools list` and `tools call NAME 'JSON'`. For example, a script can page through a tracker,
count open issues by owner, and print only the totals. MCP calls return structured data when
available, decode text that contains a complete JSON object, and preserve other text.

| Capability                                 | Python interpreter                                | JavaScript interpreter                               | HTML preview                                      |
| ------------------------------------------ | ------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------- |
| SQL over CSV/TSV, JSON/JSONL and Parquet   | Local `duckdb`, or `await sql(...)` bridge        | `await sql(...)` bridge                              | `wingman.duckdb.query(...)`                       |
| Query pandas / Arrow objects               | Register them with a local DuckDB connection      | Write an Arrow IPC file for Python                   | Query prepared workspace datasets                 |
| Read/write Arrow IPC files                 | `pyarrow.ipc`                                     | `arrow.tableFromIPC` / `arrow.tableToIPC` with `vfs` | Use Parquet for SQL dashboards                    |
| Write Parquet datasets                     | DuckDB `COPY` or `pyarrow.parquet`                | Hand off to Python                                   | Consume generated datasets                        |
| Write CSV / JSON                           | DuckDB `COPY`, pandas or standard library         | `vfs.write` / `vfs.writeJSON`                        | Consume generated datasets                        |
| Read Excel                                 | pandas/openpyxl; bridge also supports `read_xlsx` | Bridge `read_xlsx`                                   | Bridge `read_xlsx`                                |
| Query files created during the current run | Local DuckDB reads them immediately               | Bridge sees them after a successful run              | Sees committed workspace files                    |
| Save a database for later runs             | `duckdb.connect("analysis.duckdb")`               | Preserve/download the binary file                    | No `.duckdb` data viewer                          |
| Interactive filtered dashboards            | Prepare data and statistical results              | Generate charts and HTML                             | Query current workspace data for each filter/view |

Use **Parquet to hand datasets between Python, the SQL bridge and HTML dashboards**. Use Arrow IPC
when exchanging typed tables between Python and JavaScript. SQL sessions are separate: local Python
tables and bridge tables are not shared, and temporary tables end with their run or preview session.

Python's DuckDB wheel includes `core_functions`, `icu`, `json` and `parquet`; Excel and full-text-search
extensions are available through the bridge, not the Python wheel. Local DuckDB connections default
to one thread and a 256 MB buffer-memory limit. This is not a limit on all Python, Arrow or result
memory: use `COPY` or `to_arrow_reader()` for larger results; `df()` and `to_arrow_table()` materialize
them. Bridge JSON results are capped at 100,000 rows / 16 MiB. Interpreter file/output limits also apply.

Successful interpreter runs commit file changes to the workspace; failed or cancelled runs do not.
Close database connections before finishing (prefer `with duckdb.connect(...) as con:`). The runtime
also closes connections opened through `duckdb.connect` and resets the default connection per run.
Database revisions store whole changed files, so Parquet outputs are usually preferable to frequent
updates of a growing database. Direct networking and runtime package installation are unavailable.

Example requests:

- **Sales dashboard:** “Join these monthly CSVs, normalize regions, save a Parquet dataset, and build
  a dashboard with date and region filters.”
- **Reconciliation:** “Compare the invoice spreadsheet with payment exports; give me unmatched
  records, duplicate IDs and a downloadable exception report.”
- **Event analysis:** “Read these gzipped JSONL logs, calculate funnel conversion and session counts,
  and save the results with charts.”
- **Data quality:** “Profile missing values, invalid dates and outliers; produce a cleaned dataset
  and an audit report explaining every rule.”
- **Typed data exchange:** “Generate a table in Python, save Arrow IPC, and use JavaScript to build
  a visualization without losing large integer IDs.”

### Repository (retrieval)

Upload files into a repository; Wingman extracts and embeds them so the model can answer questions
grounded in your own documents.

### Voice

Real-time voice conversations with configurable speech-to-text, text-to-speech, and voice models,
including live transcription.

### Translate

A workspace for translating text and whole documents. Text translates as you type; a formality
(formal or informal address, offered for target languages that have one, such as "Sie" and "du") and
a style (simple, business, academic, casual) revise the translation against the source, a free
instruction refines it, and any selected passage offers alternatives. Drop one or more
documents (PDF, Word, PowerPoint, Excel, Markdown, text) to translate each into the chosen language;
the original and the translation open side by side in the same viewers the artifacts drawer uses, and
the translation downloads in the original format. Translators that return text for documents (the AI
translator) show the translated text next to the original and offer a Word export. Every translation is
kept in a history in the sidebar, so a document can be translated into further languages later.

When `translator.yaml` lists more than one provider, users can pick which translator to use; each `id`
must match a translator configured on the platform (the gateway's `translators:` section). The first is
the default. A provider's `files` and `languages` override the translator-wide lists; list only the file
types a translator accepts, because a dropped document goes to the first translator that takes it:

```yaml
providers:
  - id: deepl
    name: DeepL
    files: [.docx, .pptx, .xlsx, .pdf, .txt, .html]
    languages: [en, de, fr, it, es, ja, zh]
  - id: llm
    name: AI

files: [.pdf]
languages: [en, de, fr, it, es]
```

### Canvas

A focused surface for generating and iterating on images, short videos, and songs. Songs come from a
music model such as Google Lyria 3.5: describe one, bring your own lyrics, or ask for an instrumental.

### Skills library

100+ reusable, domain-specific skills the model can read on demand — spanning engineering, product,
design, data, finance, legal, HR, marketing, sales, operations, customer support, knowledge, writing,
and artifact output formats. General document, data and design skills are included by default;
personal and plugin skills extend the catalog. Skills are plain Markdown, so they're easy to add, edit, and share.

### Cloud drives

Optional integrations to bring in documents from **OneDrive**, **SharePoint** (via Microsoft Graph),
or a **local** directory.

### Platform & UX

- **Themes** (light / dark) with configurable backgrounds, and a PWA-capable install.
- **Memory** for retaining context across conversations (when enabled).
- **OpenTelemetry** traces, metrics, and logs for observability.
- **Feature flags** — every capability above can be turned on or off per deployment.

## Architecture

| Layer          | Stack                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------- |
| Frontend       | React 19, TypeScript, Vite 8, Tailwind CSS 4, TanStack AI/Router/Table/Virtual, React Compiler |
| Code execution | `execute_script`: Python/Pyodide, JavaScript and Bash workers; DuckDB-Wasm preview bridge      |
| Server         | Go — static hosting, API proxy, skills library, drive providers, OpenTelemetry                 |
| Packaging      | Multi-stage Docker image (`ghcr.io/adrianliechti/wingman-chat`)                                |

The Go server (`main.go`, `pkg/`) serves the built SPA from `dist/`, proxies requests under the API
prefix (default `/api`) to the configured platform, and mounts the `skills/` directory as a library
the client can read.

AI execution runs in the browser through TanStack AI. The Go server remains the
existing proxy. See [AI integration](docs/ai-integration.md) for the framework
boundaries and gateway compatibility adapters.

Production builds generate Brotli and gzip variants of WASM, JavaScript, CSS, HTML, and other text
assets. The Go server negotiates the encoding and serves those files directly, with no compression
work during requests. Hot files use the OS page cache rather than a separate Go memory cache.
Hashed assets keep their one-year immutable browser cache; other files revalidate on reuse.

## Getting started

### Prerequisites

- Node.js 24.11+ (LTS) and npm (see `package.json` for other supported Node versions)
- Go 1.x (only to run the server locally)
- Access to a Wingman or OpenAI-compatible API endpoint

### Development

```bash
npm ci

# Point at your platform
export WINGMAN_URL=http://localhost:4242      # or OPENAI_BASE_URL
export WINGMAN_TOKEN=...                      # or OPENAI_API_KEY

# Frontend dev server (bundles Pyodide packages on first run)
npm run dev
```

### Gateway end-to-end tests

The opt-in E2E suites start the application development proxy and run the real `Client` and agent loop against a live
Wingman gateway. The smoke suite covers model discovery, Responses streaming, tool-call correlation, cancellation, the
terminal error contract, and a Sonnet 4.6 artifact creation, validation, and mutation metadata flow.

The challenge suite uses the machine's existing `WINGMAN_URL` and `WINGMAN_TOKEN`. It prefers Bedrock Sonnet 4.6 when
that gateway exposes it (otherwise direct Sonnet 4.6) and also runs GPT-5.4. It injects a real mid-stream connection
failure, checks interruption reporting, explicit retry and cancellation, exercises model-driven tool recovery, runtime verification,
nested-agent iteration limits, running-tool aborts and runaway-loop limits, and executes quote-heavy multiline Python through
the exact production interpreter schema. Its artifact scenarios use production file tools against an isolated disk
workspace to cover invalid structured-file repair, revision/delta metadata, file verification, and moves. It makes
many real model requests and requires `python3`; use the smoke suite for
quick checks.

The smoke suite covers inline Word documents, structured extraction, persisted
signed reasoning, model switching, and compaction alongside the agent lifecycle
checks. Word and signed-reasoning fixtures use GPT-5.4-mini by default; set
`WINGMAN_E2E_COMPATIBILITY_MODEL` to another deployment supporting both features.
Word input and conversation replay are also checked with Bedrock Sonnet 4.6,
along with raw CSV input. Set `WINGMAN_E2E_DOCUMENT_MODEL` to its gateway alias
(default `claude-sonnet-4-6`); this must resolve to a Bedrock Converse deployment.
Fixtures are skipped when their deployment is absent. Reasoning replay also
covers Claude Opus 5.5 and Haiku 5.5 at their default effort when exposed.
The model-switch fixture requires a second model (the smoke model, or Sonnet 4.6
when they are the same). Inline document support depends on the gateway deployment.

The Bedrock soak is a focused provider-quality probe: ten byte-exact `create_file` calls and ten real
`execute_script` calls with `language: "python"` using the production schemas. It reports raw JSON/AntML failures separately from calls
that succeeded through TanStack's provider normalization, making gateway/model quality measurable separately
from the framework's handling.

```bash
npm run test:e2e
npm run test:e2e:challenge
npm run test:e2e:bedrock-soak
npm run test:e2e:all

# Optional overrides
WINGMAN_E2E_GATEWAY=http://localhost:4242 \
WINGMAN_E2E_MODEL=auto \
WINGMAN_E2E_ARTIFACT_MODEL=claude-sonnet-4-6 \
WINGMAN_E2E_COMPATIBILITY_MODEL=gpt-5.4-mini \
WINGMAN_E2E_DOCUMENT_MODEL=claude-sonnet-4-6 \
WINGMAN_E2E_CHALLENGE_MODELS=bedrock-sonnet-4-6,gpt-5.4 \
WINGMAN_E2E_BEDROCK_MODEL=bedrock-sonnet-4-6 \
WINGMAN_E2E_PYTHON=python3 \
WINGMAN_E2E_TIMEOUT_MS=90000 \
WINGMAN_TOKEN=... \
npm run test:e2e:challenge
```

To run the Go server against the built frontend:

```bash
npm run build
PORT=8080 WINGMAN_URL=http://localhost:4242 go run .
# or: task serve
```

For local development, run `task serve` and `task ui` in separate terminals, then
open the URL printed by Vite using `localhost`. The Go server listens on port
8080 and uses the configured backup provider (`local` unless set; for OneDrive,
`task ui` must send a Microsoft token via `WINGMAN_TOKEN`). It forwards model/platform requests to
`WINGMAN_URL`, falling back to `OPENAI_BASE_URL`, then `http://localhost:4242`.
Set `WINGMAN_URL` (and `WINGMAN_TOKEN` if required) when using another platform.
`task ui` connects the frontend to the Go server at `http://localhost:8080`.
The Go server handles backup requests under `/api/v1/store` and forwards other
requests under `/api` to the gateway, except for configured drive routes.

Run the backup resilience browser tests with:

```bash
npx playwright test tests/browser/backup-resilience.spec.ts --project=chromium
```

These tests require Go and Playwright Chromium (`npx playwright install chromium`).
They build and start the real Go backend with temporary storage and isolated test
accounts. They cover backup and restore on a fresh device, missing API routes,
offline startup, queued edits surviving reloads, temporary server failures, and
chat/file uploads interrupted before commit or after commit but before the
response arrives. Network faults are injected at the browser's backup API boundary;
the frontend remains available so local editing and recovery can be verified.

Keep `vite-plus`, its core package and the `vite` alias at the same version, and
pin Vitest to the version bundled with Vite+. React Compiler runs through the
experimental native `oxc-transform-react` integration in `@vitejs/plugin-react`,
targeting React 19. Keep the compiler version within the plugin's supported peer range.
`npm run check:react-compiler` verifies memoization in the main render paths,
defaulted props, and the `use no memo` opt-out.
The `vite` and `vitest` overrides keep dependencies on that shared toolchain;
local and Docker installs use `npm ci` with normal peer-dependency resolution.
The Chevrotain override updates its pinned `lodash-es` dependency to a patched release.
The `guarded-fetch` override keeps its pinned Undici dependency on a patched 7.x release.

The Go server uses `go.yaml.in/yaml/v4`, pinned to `v4.0.0-rc.6` while v4 is in release candidate status.

### Docker

```bash
docker build -t wingman-chat .
docker run -it --rm -p 8000:8000 \
  -e WINGMAN_URL=http://host.docker.internal:4242 \
  wingman-chat
# or: task run
```

See [How backup works](docs/backup.md) for sync timing, storage, encryption, and recovery.

To enable encrypted OneDrive backups, set `BACKUP_PROVIDER=onedrive`. Optionally
mount a `backup.yaml` at `/app/backup.yaml` to configure an On-Behalf-Of token
exchange. See
[OneDrive authentication and storage](docs/backup.md#onedrive-authentication-and-storage)
for setup. Backup storage requires no persistent server volume.

## Configuration

Wingman is configured through environment variables and YAML files. The Go server exposes that
configuration at `/config.json`; local frontend development uses `public/config.json` instead.

**Connection**

- `WINGMAN_URL` / `OPENAI_BASE_URL` — platform API base URL (required)
- `WINGMAN_TOKEN` / `OPENAI_API_KEY` — API token
- `PORT` (default `8000`), `PREFIX` (default `/api`)
- `SKILLS_PATH` (default `skills`)

**Branding**

- `TITLE`, `DISCLAIMER`, `BRIDGE_URL`

The public `/manifest.json` endpoint reads `dist/manifest.json` by default, using
shared artwork. `?color-scheme=light` selects `dist/manifest_light.json`, and
`?color-scheme=dark` selects `dist/manifest_dark.json`. If the selected file is
missing, Go falls back to the common manifest. Go applies `TITLE` to `name` and
`short_name`, preserving the icons, colors, install identity, and other fields.
Mounted replacements are read on the next request. Vite development and preview
serve the common manifest regardless of the query. All three files are standard
web manifests; keep their `id`, `start_url`, and `scope` identical.

Run `npm run generate:app-icons` after changing `public/icon.svg` to regenerate
the PNG favicon fallback and light/dark 192/512-pixel install icons (requires Playwright
Chromium). The same SVG is used directly for the favicon and chat logo; it has no
light/dark artwork differences. Run `npm run generate:app-icons -- --check` to verify
that the generated PNGs are current.

The page selects the manifest and Apple touch icon using the OS appearance at install
time, independently of the in-app theme. Explicit dark PNGs avoid relying on the
installer to evaluate the SVG's media query. Existing Dock/Home Screen icons may keep
their saved appearance; reinstalling or replacing the icon may be required. Automatic
switching after installation depends on the browser and launcher.

If an authentication proxy protects the app, allow unauthenticated GET/HEAD requests
to `/manifest.json` (including its `color-scheme` query), `/icon.svg`, `/icon.png`,
and `/icon_maskable_{light,dark}_{192,512}.png`. Keep these exceptions anchored to
exact asset paths. Remove obsolete asset exceptions after deploying the new names.

**Account menu links**

Add any number of links to `links.yaml` in the server's working directory, in display order:

```yaml
- title: Learning Hub
  description: Guides to get started
  url: https://example.com/support
  icon: learning
- title: AI Cost Dashboard
  url: https://example.com/cost
  icon: cost
- title: Documentation
  url: https://example.com/docs
  icon: docs
```

For local frontend development, put the same array under `"links"` in `public/config.json`.
`description` and `icon` are optional; a missing title falls back to the URL. Icon names are
`support`, `docs`, `learning`, `cost`, `dashboard`, `status`, `community`, `feedback`, `mail`,
and `link`. Missing or unknown icons use the generic link icon. Entries without a URL are hidden.
Links open in a new tab. Use an empty array (`[]`) to hide all links.

The old `support`/`cost` mapping in `links.yaml` and those fields in `public/config.json` remain
supported. In JSON, `links` takes precedence, including an empty array. Changes require a server
restart and browser refresh in production, or a browser refresh during frontend development.

**MCP servers**

Configure MCP servers in `tools.yaml` (or `tools` in `public/config.json`) or install them through
catalog plugins. Manually added agent MCP servers are no longer supported; existing custom
definitions are removed when agents load and are discarded from imports. The companion
configured through `BRIDGE_URL` remains available (the browser JSON field is still `bridge.url`).

```yaml
# tools.yaml
- id: managed-server # Gateway: /api/v1/mcp/managed-server, filtered by backend availability
- id: reports
  name: Reports
  url: https://reports.example.com/mcp
  headers:
    X-Tenant: example
```

An explicit `url` supports HTTP(S) and origin-relative paths, such as
`/api/v1/mcp/research` to use the gateway proxy. IDs identify the selectable provider
and can differ from the server endpoint. IDs must be unique and cannot
collide with built-in providers or the `plugin:` namespace. Invalid definitions are skipped.
Static configuration and plugin `mcp.json` both support string-valued `headers`. These headers
are delivered to the browser, so use gateway-side configuration for server-only secrets.

Each plugin owns its bundled servers: disabling the plugin disconnects them all. Opening a
saved MCP app does not change selection; a disabled plugin requires **Enable and reopen**.
Connection and authentication failures keep the plugin selected and show a status indicator.

OAuth credentials are shared by normalized endpoint URL, including path and query. For
example, `https://example.com/mcp` and `https://EXAMPLE.com:443/mcp#section` share a login;
`https://example.com/other`, `/mcp/`, and `/mcp?tenant=acme` each have separate logins.
Server IDs and plugin installation do not affect the login. Use distinct endpoint URLs for
different accounts or tenants; headers are not part of the OAuth storage key. Existing
credentials bound to an endpoint migrate automatically. Older credentials with only a
server ID cannot be safely associated with a URL and require signing in once. Uninstalling
a plugin preserves endpoint logins; clearing browser site data removes them.

**Plugin hub**

- `PLUGINS_URL` — base URL of a [plugin-hub](https://agent-plugins.org) instance. When set, a "Hub" tab
  appears in the Skill Catalog for browsing and installing plugins. Bundled skills and URL-based
  MCP servers become available when the plugin is enabled; command-based servers are shown for
  information only. Supports both Agent Plugin archives (`skills/{name}/SKILL.md`) and standalone
  skill-folder archives (`SKILL.md` at the archive root).

**Model-backed features** follow the gateway's model list (`/v1/models`); there is no switch for
them. Each turns on when the list has a model of its kind, and an optional variable picks the model:

| Feature | Needs a model of type | Default model |
| --- | --- | --- |
| Image generation in chat, the `render` helper | `renderer` that makes images | `RENDERER_MODEL` |
| Canvas page | `renderer`, or a music `synthesizer` | `RENDERER_MODEL` |
| Read aloud, the `synthesize` helper | `synthesizer` that speaks | `TTS_MODEL` |
| Dictation, the `transcribe` helper | `transcriber` | `STT_MODEL` |
| Voice conversations, the voice agent type | conversational `realtime` | `VOICE_MODEL` (`VOICE_TRANSCRIBER` for live transcripts) |

Without a default, the first model of the kind is used. A default the list does not contain turns
the feature off rather than falling back to another model. `RENDERER_DISCLAIMER` and
`RENDERER_ELICITATION` still configure image generation, and `tts.yaml`, `stt.yaml`, `voice.yaml`
and `renderer.yaml` hold the same settings. Artifacts, agent files, document extraction and
per-agent memory are always available; `REPOSITORY_EMBEDDER` picks the embedding model for agent
files. Images reach every chat model except known text-only families (such as `gpt-oss`); set
`supportsVision` on a model in `models.yaml` to decide for a deployment alias. A model that does not
accept images gets a note instead, and the image stays in the workspace for the `vision` helper.

**Deployment settings**

- `BACKUP_PROVIDER` — `local` (default) or `onedrive`. Local uses ZIP backup controls; OneDrive enables online backup. Configure the same setting with `provider` in `backup.yaml`, which also accepts an optional `auth` block (same fields as in `drives.yaml`) for an On-Behalf-Of exchange. Backup does not use `drives.yaml`. See [backup configuration](docs/backup.md#choose-a-provider) for authentication, concurrency, and migration details. OneDrive requires no persistent or shared volume.
- `TRANSLATOR_ENABLED` (`TRANSLATOR_MODEL`) — the Translate page
- `TELEMETRY_ENABLED` (`TELEMETRY_NAME` — the OpenTelemetry `service.name`, default `wingman-chat`)
- `CHAT_RETENTION_DAYS`, `CHAT_INSTRUCTIONS`, `CHAT_SUMMARIZER`, `CHAT_OPTIMIZER`
- `CHAT_MODEL` (`CHAT_EFFORT`) — the model every new chat starts on; the reset next to the model picker returns to it. `chat.yaml` also accepts `verbosity`
- `CHAT_COMPACTION_ENABLED` (`CHAT_COMPACTION_THRESHOLD` — deployment-wide ceiling on the estimated-token budget before older turns are summarized; per-model/family values apply below it)

YAML files loaded from the working directory (when present) configure models, tools, drives,
backgrounds, account menu links, and per-feature settings: `models.yaml`, `tools.yaml`, `drives.yaml`, `links.yaml`,
`backgrounds.yaml`, `backup.yaml`, `chat.yaml`, `translator.yaml`, `tts.yaml`, `stt.yaml`, `voice.yaml`,
`vision.yaml`, `text.yaml`, `extractor.yaml`, `renderer.yaml`, `repository.yaml`.

In `drives.yaml`, the OBO `auth` fields (`issuer`, `client_id`, `client_secret`, and
`scope`) support `$VAR` and `${VAR}` references to the Go server's environment:

```yaml
- id: onedrive
  name: OneDrive
  type: onedrive
  auth:
    issuer: https://login.microsoftonline.com/${AZURE_TENANT_ID}/v2.0
    client_id: ${AZURE_CLIENT_ID}
    client_secret: ${AZURE_CLIENT_SECRET}
    scope: https://graph.microsoft.com/.default
```

Expansion uses Go's `os.ExpandEnv` after YAML parsing. Unset variables become empty
strings; environment values are inserted once, preserving quotes, newlines, and
dollar signs. An empty scope defaults to `https://graph.microsoft.com/.default`.
Auth values stay on the server and are excluded from `/config.json`. Restart the
server after changing these environment variables.

Web search, page fetch, and research are gateway MCP tools. Replace `internet.yaml`
and `INTERNET_*` settings with an entry in `tools.yaml`:

```yaml
- id: internet
  name: Web Search
  description: Access up-to-date information
  url: /api/v1/mcp/research
# Optionally expose the gateway's separate search/fetch server:
# - id: web
#   name: Web
```

MCP servers can ask users for input through standard form and URL elicitation.
The former `approval` and `needsApproval` settings are ignored in `tools.yaml`,
`public/config.json` and plugin `mcp.json`. Update servers that relied on those
settings to request approval through MCP elicitation. Chats saved with a pending
MCP approval keep their transcript and start a fresh run on the next message.

The `internet` provider keeps its globe icon, readable research instructions and
results, and saved provider selections.

Every MCP tool call requests progress. Running rows show server messages and a
percentage when a total is supplied; servers without notifications retain the
normal activity indicator. Tool calls allow up to 15 minutes and can be stopped.
The gateway supplies retrieval tools, summarization and content guards.
See [MCP progress](https://modelcontextprotocol.io/specification/2025-03-26/basic/utilities/progress).

Model entries can list retired IDs in `replaces` to redirect saved agents and
chats to a current model. See [model replacements](docs/model-catalog.md#model-replacements).
