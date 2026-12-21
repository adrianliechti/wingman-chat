# Model catalogue and detection

`/api/v1/models` is the inventory of models this backend exposes to the current
client. It is not a worldwide list of vendor releases. `created` and `owned_by`
are not used to infer capabilities or freshness.

The catalogue resolves each available ID once, in this order:

1. Deployment entries in `config.models`, including an explicit `type`.
2. Optional backend `type`, `name`, and `description` fields.
3. ID cues for endpoint type and known profiles for missing capabilities.

Types are `completer`, `embedder`, `renderer`, `reranker`, `realtime`,
`synthesizer`, and `transcriber`. Realtime transcription is separate from file
transcription. Generic audio chat models remain completers. Unknown IDs remain
usable as chat models; unknown effort capabilities use the backend default.

For example, an opaque image deployment can be configured without adding a
name-matching rule:

```json
{
  "models": [
    {
      "id": "studio",
      "name": "Studio",
      "type": "renderer",
      "supportedQualities": []
    },
    {
      "id": "team-chat",
      "name": "Team chat",
      "type": "completer",
      "supportedEfforts": ["low", "medium", "xhigh"],
      "effort": "medium",
      "maxOutputTokens": 128000,
      "outputTokenBudget": 96000,
      "compactThreshold": 100000
    }
  ]
}
```

Configuration does not add unavailable IDs to the inventory. Empty capability
arrays hide their picker; an explicit zero compaction threshold disables
compaction. Configured chat models determine ordering and visibility in the chat
picker. Configuring only images does not hide chat models.

With configured chat models, the pickers list exactly those, in their order.
When `chat.presets` defines a slider, only models marked `featured: true` stay
listed below it, and the Model row opens the full list one level down. Every
other available chat model appears
only after Option-clicking the picker, which has no equivalent on phones.
Without configured chat models, every available chat model is listed.

A backend model with the ID `auto` is offered as the slider's first position, an
"A" slot set slightly apart from the Faster → Smarter scale, and is not repeated
among the configured models. A selection that matches
no preset leaves the track empty, unless that model has a step of its own with
another effort or verbosity; that step is then marked in a subdued style.

Chat, Canvas, and image helper selection share a catalogue keyed by client and
configuration. Concurrent reads share one request. Successful results, including
an empty inventory, are cached for one minute. Mounted consumers refresh while
visible and on focus, visibility, or reconnection when stale. Unmount removes
their timers/listeners. Requests time out after 15 seconds without SDK retries;
failed refreshes keep the last successful snapshot and can be retried.

Refreshing the inventory preserves an active selection and its effort, even if
that ID disappears. It does not silently switch the model used by an active
conversation. Initial restoration checks a saved effort against the resolved
supported levels. Choosing realtime or clearing the selection during initial
loading also wins over the late response.

The catalogue also decides which model-backed features exist. `selectModel` in
`src/shared/lib/modelSelection.ts` is the one rule, used by `useModelFeatures`
in the UI and by `resolveModel` in helpers:

| Role | Catalogue type | Configured default | Skips |
| --- | --- | --- | --- |
| `image` | `renderer` | `renderer.model` | video renderers |
| `speech` | `synthesizer` | `tts.model` | music models |
| `transcription` | `transcriber` | `stt.model` | — |
| `voice` | `realtime` | `voice.model` | live transcribers and translators |

A configured default must be in the catalogue with the role's type; otherwise
the role is unavailable and its controls, helpers and instructions disappear. It
is never swapped for another model. A configured video renderer only sets
Canvas's starting model, so chat images then use the first image renderer.
Without a default, the first fitting model is used. Canvas needs any renderer or
music model. Before the first catalogue response nothing is available; when the
catalogue cannot be reached, helpers use the last list, or try a configured
model as is. See [voice lifecycle](voice-lifecycle.md).

Chat models accept images unless config sets `supportsVision: false` or the ID
belongs to a known text-only family (`gpt-oss`, `o1-mini`, `o3-mini`,
`deepseek-r1`, `deepseek-v3`). For a model that does not, the request replaces
every image with a note; the original stays in the workspace, where the
`vision` helper describes it with `vision.model`, the chat's model, or the first
catalogue chat model that accepts images.

Music models are synthesizers, because the gateway serves them on
`/v1/audio/speech`. A synthesizer whose `supportedFormats` is exactly `["mp3"]`
is a music model: Canvas offers it for songs, and read-aloud never picks it as
its default. Lyria IDs get this profile on their own; an opaque alias needs it
configured:

```json
{ "id": "music", "name": "Music", "type": "synthesizer", "supportedFormats": ["mp3"] }
```

Canvas opens on its create page, which shows Image, Video, and Song tabs once
the inventory spans more than one of them; its model menu lists the selected
tab's models. A renderer whose `supportedFormats` is exactly `["mp4"]` is a video
model; every other renderer is an image model. The page starts on
`renderer.model` when configured, otherwise on the first image model.

## Model replacements

Add `replaces` to the target entry in `models.yaml` (or `config.models`) to move
saved selections to a newer model:

```yaml
- id: gpt-6-sol
  name: GPT-6 Sol
  replaces:
    - gpt-4o
    - gpt-4-turbo
```

Saved agents, chats, the app default, and slider presets resolve these old IDs
to the replacement, even if the old model is still available. The target must
be in the backend inventory. Its current capabilities, instructions, tool
policy, and defaults apply. Compatible saved effort and verbosity choices are
kept; unsupported effort falls back to the target's default.

Resolution does not rewrite saved agents, chats, or local storage on load.
Selecting a model explicitly saves the current selection as usual. Without an
available replacement, existing selection and fallback behavior is unchanged.
Replacement chains follow available targets; list all retired IDs on the final
target when removing intermediate models. Conflicting targets and cycles are
ignored, retaining the original ID when available.

## Capability sources and limits

Reviewed September 23, 2026. Profiles are fallbacks, not an API guarantee, and do
not extrapolate new major versions. Custom or hosted models can specify their
own supported efforts instead of inheriting a vendor profile.

- [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra)
  supports low, medium, high, xhigh, and max fixed reasoning effort. Wingman
  uses medium for its baseline and bundled slider preset when the gateway
  exposes the model. Chat and tool calls use the Responses API. The model has a
  1,050,000-token context window and a 128,000-token output limit. Wingman
  compacts at 272,000 tokens, the long-input pricing boundary.
- [GPT-6.2 Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra) and
  [GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol)
  support low, medium, high, xhigh, and max. Wingman uses medium as its baseline
  and sends tool calls through the Responses API. Both models have a
  1,050,000-token context window and a 128,000-token output limit. Wingman
  compacts at 272,000 tokens, the long-input pricing boundary. The bundled
  medium-effort presets appear when the gateway lists the corresponding IDs.
  [OpenAI migration guide](https://developers.openai.com/api/docs/guides/latest-model)
- [GPT-6 Astra](https://developers.openai.com/api/docs/models/gpt-6-astra): low,
  medium, high, xhigh, max; no none/minimal.
- [GPT-6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol): low,
  medium (default), high, xhigh, max; no none/minimal. Uses the Responses API
  for tool calling, with a 128,000-token output capacity (reviewed September 30,
  2026). The existing 272,000-token compaction budget stays below its higher
  long-input pricing tier.
- [GPT-6.1 Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra)
  (reviewed October 26, 2026): none, low, medium (default), high, xhigh, max;
  no minimal. Tool calling requires the Responses API. It has a 1,050,000-token
  context window and 128,000-token output capacity. Wingman uses its existing
  272,000-token compaction budget at the long-input pricing boundary and offers
  a medium-effort slider preset when the backend exposes the model.
- [GPT-6 Sol](https://developers.openai.com/api/docs/models/gpt-6-sol) and
  [Luna](https://developers.openai.com/api/docs/models/gpt-6-luna): none, low,
  medium, high, xhigh, max; medium default. Both use the Responses API for tool
  calling and structured outputs in Wingman.
- [GPT-5.6 Sol](https://developers.openai.com/api/docs/models/gpt-5.6-sol),
  [Terra](https://developers.openai.com/api/docs/models/gpt-5.6-terra), and
  [Luna](https://developers.openai.com/api/docs/models/gpt-5.6-luna): none through
  max, excluding minimal; medium default. The unsuffixed ID aliases Sol.
- [Claude effort](https://platform.claude.com/docs/en/build-with-claude/effort):
  Fable/Mythos 5.1 include xhigh and max. [Opus 5.5](https://www.anthropic.com/claude-opus-5-5)
  has low through max with a medium default (Opus 5 defaults to high); its
  thinking cannot be disabled, so low is its minimal effort. [Sonnet 5.5](https://platform.claude.com/docs/en/models/sonnet-5-5/overview)
  has low through max with a high default, plus none, which the gateway sends as
  `between_tools` to turn off up-front thinking. Mythos Preview and Opus/Sonnet 4.6 have
  max but no xhigh. Haiku 4.5 and older Sonnet models do not inherit Opus's efforts.
- [Claude Fable 5.2](https://platform.claude.com/docs/en/models/fable-5-2/overview)
  (reviewed November 10, 2026): low, medium, high (default), xhigh, max;
  thinking is always adaptive, so none/minimal are not offered. Fable and its
  verified-access counterpart Mythos 5.2 have 1M context and 128,000-token output
  capacity. Their default chat allowance is 64,000 tokens; the existing
  272,000-token operational compaction threshold still applies.
  The [migration guide](https://platform.claude.com/docs/en/models/fable-5-2/migration-guide)
  requires omission of sampling parameters and prohibits forced tool calls.
  Wingman's Responses requests already follow these restrictions. The gateway
  must support the model and expose its ID in `/v1/models`; adding a frontend
  profile does not provision it. Fable 5.2 also requires 30-day account retention
  unless Anthropic authorizes an exception.
  Its stricter prefix checks can reject thinking after history, tools, or system
  instructions change. Wingman's existing bounded retry removes rejected
  signatures from replay and saved history; this recovery is covered by the
  documented prefix-mismatch error regression, alongside signed tool round trips.
- [Claude Opus 5.6](https://platform.claude.com/docs/en/models/opus-5-6/overview)
  and [Sonnet 5.6](https://platform.claude.com/docs/en/models/sonnet-5-6/overview)
  (released and reviewed December 21, 2026): low, medium (default), high, xhigh,
  max. Thinking is always adaptive on both; Sonnet 5.6 rejects the
  `between_tools` setting that gives Sonnet 5.5 its `none` level, so neither
  offers none and low is their minimal effort. Both have 1M context and
  128,000-token output capacity. Like Fable 5.2, a thinking block that fails the
  prefix check returns the 400 "The block is bound to a different conversation";
  the chat and the gateway retry once without the rejected reasoning, matching
  only that phrase as Anthropic advises. Opus 5.6 requires 30-day data retention
  unless the organization is eligible for zero data retention. Thinking
  summaries arrive after the reasoning ends instead of streaming. The bundled
  Sonnet and Opus slider presets select 5.6 at medium effort.
- [Claude Haiku 5.5](https://platform.claude.com/docs/en/models/haiku-5-5/overview)
  (reviewed October 8, 2026): low, medium (default), high, xhigh, max, plus
  gateway `none` to disable thinking. Adaptive thinking is on by default;
  disabled thinking is accepted only at high effort or below. It has a 1M-token
  context window and 128,000-token output capacity. The bundled Haiku slider
  preset selects 5.5 at medium effort when the backend exposes that ID.
- [Gemini thinking](https://ai.google.dev/gemini-api/docs/thinking): Gemini
  3.7/3.8 Flash have low/medium/high, while 3.6 also has minimal. Gemini 3 Pro has
  low/high; 3.1 Pro also has medium. Image and live models are not chat profiles.
- [Gemini Helium](https://aistudio.google.com/docs/whats-new-gemini-helium)
  (`gemini-helium`, also listed as `gemini-4-helium`; released December 18,
  reviewed December 21, 2026): Google's successor to Hydrogen. minimal, low,
  medium, high (default), xhigh; minimal is near-off thinking, so the gateway
  also sends it for disabled thinking. It keeps Hydrogen's unified
  1,048,576-token window and 65,536-token synchronous output cap. `top_k`
  returns a 400 and only implicit caching applies; Wingman sends neither. PDFs
  default to rendered page images only, without extracted text. The bundled
  slider preset that pointed at Hydrogen now selects Helium at high effort.
- [Gemini 4 Hydrogen](https://aistudio.google.com/docs/models/gemini-4-hydrogen)
  (reviewed November 14, 2026): low, medium, high (default), xhigh. Input,
  thinking, and output share a 1,048,576-token window. Synchronous output is
  capped at 65,536 tokens; longer output requires long decode, which the gateway
  does not enable. Sampling parameters are omitted; only implicit caching applies.
- [Gemini 4 Neon](https://aistudio.google.com/docs/models/gemini-4-neon)
  (reviewed November 19, 2026): low, medium, high (default), xhigh, like
  Hydrogen; `minimal` is rejected, so low is its minimal effort. It sits between
  Hydrogen and Carbon, with the same unified 1,048,576-token window,
  65,536-token synchronous output cap, and request shape as the other Gemini 4
  models. Google does not position it as Argon's successor, so the bundled
  high-effort slider preset sits before Argon's instead of replacing it, and
  appears when the gateway lists `gemini-4-neon`. The gateway must pass `xhigh`
  through for this ID, otherwise the level runs as high.
- [Gemini 4 Carbon](https://aistudio.google.com/docs/models/gemini-4-carbon)
  (reviewed November 14, 2026): low, medium (default), high; the same unified
  window and synchronous output capacity as Argon.
- [Gemini 4 Argon](https://ai.google.dev/gemini-api/docs/models/gemini-4-argon)
  (reviewed October 13, 2026; deprecated, and routed to Carbon since December 15,
  2026, so the bundled Argon slider preset was removed): low, medium (default), high. Input, thinking, and
  output share a 1,048,576-token window; synchronous output stops at 65,536
  tokens, and longer output needs background execution, which the gateway does
  not use. Sampling parameters are ignored and only implicit caching applies.
- [Qwen Responses API](https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-responses):
  Qwen 3.8 has none/low/medium/xhigh; high and max alias xhigh. Other Qwen versions
  do not inherit these choices.
- [DeepSeek thinking](https://api-docs.deepseek.com/guides/thinking_mode/): V4's
  distinct levels are low/high/max, plus none to disable thinking in Responses.
  Hosted providers can differ; use config overrides for their supported levels.
- [Inkling 2 Small](https://openrouter.ai/thinkingmachines/inkling-2-small) and
  [Inkling 2 Mini](https://openrouter.ai/thinkingmachines/inkling-2-mini)
  (Thinking Machines; reviewed November 21, 2026): no vendor or OpenRouter page
  documents their effort levels, so the profile comes from requests through the
  gateway and OpenRouter. Small rejects none ("Reasoning is mandatory for this
  endpoint and cannot be disabled") and offers low, medium, high. Mini accepts
  none, which returned no reasoning tokens, plus low, medium, high. Both also
  accepted minimal and xhigh, which are left out until documented; a deployment
  can add them through `supportedEfforts`. No default is preselected. Both list a
  1,048,576-token context window; no output limit is assumed. The first Inkling
  generation has no profile.
- [Mistral reasoning](https://docs.mistral.ai/inference/conversations/reasoning)
  (reviewed November 21, 2026): [Mistral Large 4](https://docs.mistral.ai/models/mistral-large-4-0)
  (`mistral-large-4`, `mistral-large-4-0`) has low, medium, high (default). It
  always reasons, so none, minimal, xhigh, and max are rejected.
  [Mistral Small 4](https://docs.mistral.ai/models/mistral-small-4-0-26-03)
  (`mistral-small-2603`) has only none and high, and Mistral documents no
  default, so no level is preselected and an unset chat sends no level. The gateway
  forwards the chosen level unchanged as `reasoning_effort` on Mistral's chat
  completions endpoint. Large 4 has a 1M-token context window and Small 4 256k;
  Small 4 therefore compacts at 176,000 tokens. Mistral publishes no output
  limit for either, so no output budget is sent unless one is configured. Other
  Mistral versions and the `-latest` aliases do not inherit these profiles.

Image profiles reflect the gateway's `/render` implementation as well as vendor
capabilities. [GPT Image 2.5 Sunburst and Flare](https://developers.openai.com/api/docs/guides/image-generation#size-and-quality-options)
support low, medium, high, xhigh, and max image quality (reviewed September 8,
2026). These are `quality` values, separate from chat reasoning effort. Their
gateway profile also exposes common aspect ratios, 1K/2K/4K resolution controls,
and opaque/transparent backgrounds. The gateway must include Image 2.5 support
and expose the model IDs in its inventory; the frontend does not add models.

GPT Image 2 supports 16:9 and 9:16 through this gateway. Upstream
[transparent output is now in preview](https://developers.openai.com/api/docs/guides/image-generation#customize-image-output),
but the current gateway does not forward it for Image 2, so it is not advertised
by default. A deployment that adds support can override `supportedBackgrounds`.
[Gemini image settings](https://ai.google.dev/gemini-api/docs/image-generation)
distinguish 2.5/Flash Lite's 1K output from 3 Pro's 1K–4K and 3.1 Flash's
additional 512px output.
[Nano Banana 3](https://aistudio.google.com/docs/models/gemini-nano-banana-3)
(`gemini-nano-banana-3`, reviewed December 21, 2026) adds 8K output, opaque or
transparent backgrounds, and layered SVG (`imageConfig.task: SVG_LAYERING`),
which the gateway sends for the `svg` format. It uses the extended aspect
ratios below. Its layer decomposition, segmentation, and upscaling tasks are not
exposed.
[Nano Banana 2.1](https://aistudio.google.com/docs/models/gemini-nano-banana-2.1)
(`gemini-nano-banana-2.1`, reviewed November 14, 2026) supports 1K/2K/4K,
without 512px. Nano Banana 2.1, 3.1 Flash Image, and
[Nano Banana 2 Lite](https://aistudio.google.com/docs/models/gemini-3.1-flash-lite-image)
(`gemini-3.1-flash-lite-image`, 1K only) expose the gateway's additional
1:4, 4:1, 1:8, and 8:1 aspect ratios. These image models stay in the renderer
picker and do not inherit chat reasoning controls.

[MAI Image 2.7](https://openrouter.ai/microsoft/mai-image-2.7) and
[MAI Image 2.7 Flash](https://openrouter.ai/microsoft/mai-image-2.7-flash)
(reviewed November 21, 2026; preview in
[Microsoft Foundry](https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-foundry-models-mai-image))
are served through OpenRouter's image API. It accepts the aspect ratios 1:1,
4:3, 3:4, 16:9, 9:16, 3:2, and 2:3, and an opaque or transparent background.
It has no quality, resolution, or output-format parameter, so those pickers stay
hidden; an unset aspect ratio leaves the choice to the model. Edits take up to
five reference images. Flash has the same controls at a lower price. The profile
matches `mai-image-2.7` and `mai-image-2-7`, with or without `-flash`. MAI Image
2.6 has no background parameter and keeps the generic profile.

[Lyria 3.5](https://aistudio.google.com/docs/music-generation) (`lyria-3.5`,
reviewed November 21, 2026) takes one text prompt and returns a complete MP3.
It has no parameters for length, vocals, or lyrics, so Canvas writes each into
the prompt: the description, then `Length: about …` and
`Instrumental only, no vocals.` where chosen, then the user's lyrics beneath a
`Lyrics:` header with `[Verse]`-style section tags, as the
[prompt guide](https://aistudio.google.com/docs/lyria-prompt-guide) lays them
out. Google documents the length only as "a couple of minutes"; the offered
lengths of 30 seconds and 1, 2, and 3 minutes are requests, not guarantees, and
`supportedDurations` (in seconds) replaces them or, as `[]`, hides the picker.
Upstream also returns the lyrics as text and accepts up to ten reference
images; the gateway's speech endpoint passes neither, so Canvas shows the
prompt as the song's text and sends no references.
[Lyria 4](https://aistudio.google.com/docs/music-generation) (`lyria-4`,
reviewed December 21, 2026) makes songs of about 45 seconds to 5 minutes,
again with the length asked for in the prompt, so Canvas offers 1 to 5
minutes. It accepts one instrumental audio clip instead of images, and
multi-turn editing; the gateway uses neither. Other Lyria versions are treated
as music models without a length picker.

Compaction thresholds are operational budgets that leave room for output and
recovery. They are not advertised context-window sizes. Small/local deployments
should configure their budget explicitly.

Haiku 5.5 compacts at 90,000 tokens to leave headroom below its 100,000-input-token
pricing boundary; older Haiku models keep their 176,000-token budget. This is an
operational target, not a billing guarantee: system prompts, tools, and token
estimation affect actual input usage. Haiku 5.5's newer tokenizer counts the same
text as approximately 30% more tokens than Haiku 4.5.

### Haiku 5.5 gateway compatibility

The [migration guide](https://platform.claude.com/docs/en/models/haiku-5-5/migration-guide)
requires adaptive thinking instead of manual `budget_tokens`, omission of
sampling parameters, user-ended requests instead of assistant prefill, and
type-based response parsing. Wingman sends provider-neutral `/v1/responses`
requests without sampling or manual thinking parameters. Chat requests ask for
`reasoning.summary: "auto"`; the gateway must map this to summarized adaptive
thinking, because Haiku 5.5 otherwise returns signature-only thinking blocks.
The gateway also maps `reasoning.effort: "none"` to disabled thinking.

Wingman's Anthropic and Bedrock adapters include Haiku 5.5 support as of
October 8, 2026. Deployed gateways must include those changes
and expose the model in `/v1/models`. The frontend cannot add a missing provider
deployment or translate native Claude parameters itself.

The Responses adapter selects text by type, preserves reasoning signatures even
without visible thinking text, and filters reasoning when switching models.
It retries rejected reasoning once without the rejected signatures, covering
prefix-binding failures after history changes or compaction. Structured helpers
and the compaction summarizer end their requests with user turns. Native Claude
computer/browser toolsets are not used by this frontend.

## Chat output allowance

The existing `MODEL_PROFILES` in `models.ts` hold both reasoning capabilities and
numeric `maxOutputTokens` capacity. Deployment configuration takes precedence
over optional `/models` `max_output_tokens` metadata, then the internal profile.
The current Wingman backend returns only model IDs and inventory metadata, so
the internal profiles supply known capacities without another model mapping.

Chat requests default to an output budget of `min(64,000, maxOutputTokens)`,
applied by `Client.chatModelOptions` for chat, subagents, and interpreter `llm`
calls. Titles use 8,000 and other structured extraction 16,000. The budget
includes reasoning, text, and generated tool arguments. Explicit request budgets
are clamped to the known capacity, and `0` omits the budget from the request.
Unknown capacities keep the provider default unless an explicit budget is
configured; such an override cannot be clamped until the deployment supplies a
capacity.

Examples of documented capacities (reviewed September 23, 2026; Haiku 5.5 added
October 8, 2026; GPT-6.1 Terra added October 26, 2026; Gemini 4 Hydrogen added November 14, 2026;
Gemini 4 Neon added November 19, 2026; Claude Opus/Sonnet 5.6 and Gemini Helium added December 21, 2026):

| Model                                                                                                                            | Capacity | Default chat budget |
| -------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------- |
| [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra)                                                     | 128,000  | 64,000              |
| [GPT-6.2 Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra)                                                     | 128,000  | 64,000              |
| [GPT-6.2 Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol)                                                         | 128,000  | 64,000              |
| [GPT-6 Astra](https://developers.openai.com/api/docs/models/gpt-6-astra)                                                         | 128,000  | 64,000              |
| [GPT-6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol)                                                         | 128,000  | 64,000              |
| [GPT-6.1 Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra)                                                     | 128,000  | 64,000              |
| [GPT-6 Sol](https://developers.openai.com/api/docs/models/gpt-6-sol)                                                             | 128,000  | 64,000              |
| [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna)                                                           | 128,000  | 64,000              |
| [Claude Opus 5.6](https://platform.claude.com/docs/en/models/opus-5-6/overview)                                                  | 128,000  | 64,000              |
| [Claude Sonnet 5.6](https://platform.claude.com/docs/en/models/sonnet-5-6/overview)                                              | 128,000  | 64,000              |
| [Claude Opus 5.5](https://www.anthropic.com/claude-opus-5-5)                                                                     | 128,000  | 64,000              |
| [Claude Haiku 5.5](https://platform.claude.com/docs/en/models/haiku-5-5/overview)                                                | 128,000  | 64,000              |
| [Claude Sonnet 4.6 on Bedrock](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-anthropic-claude-sonnet-4-6.html) | 64,000   | 64,000              |
| [Gemini Helium](https://aistudio.google.com/docs/whats-new-gemini-helium)                                                        | 65,536   | 64,000              |
| [Gemini 4 Hydrogen](https://aistudio.google.com/docs/models/gemini-4-hydrogen)                                                   | 65,536   | 64,000              |
| [Gemini 4 Neon](https://aistudio.google.com/docs/models/gemini-4-neon)                                                           | 65,536   | 64,000              |
| [Gemini 4 Carbon](https://aistudio.google.com/docs/models/gemini-4-carbon)                                                       | 65,536   | 64,000              |
| [Gemini 4 Argon](https://ai.google.dev/gemini-api/docs/models/gemini-4-argon)                                                    | 65,536   | 64,000              |
| [Gemini 3.8 Flash](https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash)                                                | 65,536   | 64,000              |
| [GPT-4.1](https://developers.openai.com/api/docs/models/gpt-4.1)                                                                 | 32,768   | 32,768              |
| [GPT-4o](https://developers.openai.com/api/docs/models/gpt-4o)                                                                   | 16,384   | 16,384              |
| [Gemini 2.0 Flash](https://ai.google.dev/gemini-api/docs/models/gemini-2.0-flash)                                                | 8,192    | 8,192               |

Set `config.models[].maxOutputTokens` (or the same field in `models.yaml`) to
describe an alias's capacity or a hosted-model difference. Set
`outputTokenBudget` to override the chat default, for example 96,000 on a model
with 128,000 capacity. Per-call `maxOutputTokens` options take precedence over
that preferred budget; both are capped by the capacity. A zero budget omits the
request field and lets the provider decide. A zero configured capacity disables
the internal capacity fallback.

Title generation defaults to 8,000 tokens. Other structured helpers, including
summarization, rewriting, and conversion, default to 16,000. They are capped by
the model maximum and do not inherit the larger chat budget; `ParseOptions`
supports an explicit override. Models with unknown capacity still use provider
defaults. A budget cannot prevent exhaustion of the remaining context window.

When telemetry is enabled, spans record `gen_ai.request.max_tokens` and
`gen_ai.response.finish_reasons` alongside existing output/reasoning usage.
`wingman.gen_ai.responses` counts responses by model, operation, and
`wingman.response.finish_reason`, including `max_output_tokens` cutoffs. Usage
is recorded before response validation so truncated text and JSON contribute.
Compare output-usage percentiles and cutoff frequency per operation/model when
tuning these starting defaults; no automatic budget increases are applied.

## Regression coverage

- `models.test.ts`: endpoint collisions, output capacities and budgets, known effort profiles, configuration
  precedence, disabled controls, and image settings.
- `client.test.ts`: output allowances in real SDK requests, deployment and
  per-call overrides, provider defaults, invalid configuration, and retries.
- `responses.test.ts` and `otel.test.ts`: utility budgets and usage/cutoff
  telemetry for successful and truncated responses.
- `client.models.test.ts`: real SDK parsing/filtering of HTTP model records and
  malformed optional metadata.
- `modelCatalog.test.ts` and `commandUtils.test.ts`: shared requests, expiry,
  empty results, retry, client/config isolation, and helper consistency.
- `useImageTool.test.tsx`: configured controls and supported default quality.
- `tests/browser/models.spec.ts`: actual React hooks and HTTP client in StrictMode,
  delayed selection, refresh failure/recovery, saved effort validation, and cleanup.
