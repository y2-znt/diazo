# Effort

How hard a model thinks: one slider with four notches, and what each notch sends to each provider.
Read by contributors adding a model or a connection, and by instance admins setting a default.
Status: current (Ask v2, phase 5), updated 2026-12-22

## The rule

- A person picks **Low**, **Medium**, **High** or **Max**. With no choice made, a run works at
  **Medium**. A default set in Settings still wins for work without a pick (comments, mentions,
  automations).
- `shared/effort.ts` is the only place that knows which levels a model takes. The model menu reads
  it for a model's notches, the transports for the level to send, and the run row for what ran.
- A notch sends the model's own level of that name. **Max is the highest level the model has.** A
  missing Medium is High where there is one, as DeepSeek and Kimi do themselves. Any other missing
  notch is the closest one below, else the model's lowest.
- **A model with no effort control** gets no field, offers no notch (`notches: []` in the menu) and
  its run records no effort.
- A level saved before the notches still works: `xhigh` goes out as `xhigh` where the model has it,
  and reads as Max.
- The run row's `effort` is the notch the model really ran at. An outside agent runs on its own
  model at an effort Diazo does not know, so its run records none.
- High doubles a turn's output budget and Max multiplies it by four, up to 64,000 tokens, because a
  provider counts the thinking against that budget. Azure deployments, custom providers and the
  server's own key keep the budget they had.

## What is sent

| Connection                   | Sent as                             | Levels, by model                                                                                                                                                                     |
| ---------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| ChatGPT, OpenAI key          | `reasoning.effort`                  | GPT-5.6 and later: low to max. GPT-5.2 to 5.5: low to xhigh (`-pro`: from medium). GPT-5.1, GPT-5, o-series: low to high. GPT-5 Pro: high. `-chat`: none                             |
| Azure (the server's)         | `reasoning.effort`                  | `AZURE_OPENAI_REASONING_EFFORT` as it is, or nothing when unset: a deployment's name does not say its model                                                                          |
| Claude API key, server's key | `output_config.effort`              | The 5 family, Opus 4.7 and 4.8: low to max. Opus 4.6, Sonnet 4.6: low, medium, high, max. Opus 4.5: low to high. Sonnet 4.5, Haiku 4.5 and older: none                               |
| Claude (desktop)             | `claude --effort`                   | The levels Claude Code lists for the model. Before it has: as the Claude API, a short name (`opus`): low to max, Opus 4.5: none                                                      |
| Grok (desktop)               | `--reasoning-effort`                | Grok 4.6 and later, and the CLI's default: low to xhigh. Grok 4.5: low to high. Grok 4.3: low, medium. Others: none                                                                  |
| Devin (desktop)              | the model id's suffix (`swe-2-max`) | The variants `devin models` lists for that model. A Fusion, two models on one task: the first one's                                                                                  |
| Gemini key                   | `reasoning_effort`                  | Gemini 2.5 and later: low to high; 4 Neon, 4 Hydrogen and Helium also xhigh; 3 Pro: low, high. Older: none                                                                           |
| OpenRouter                   | `reasoning: { effort }`             | Each model's `supported_efforts` in OpenRouter's catalogue, written down per roster model                                                                                            |
| DeepSeek, Kimi, Kimi Code    | `reasoning_effort`                  | low, high, max; Kimi's K2 models: none                                                                                                                                               |
| A custom provider            | `reasoning_effort`                  | Only what its model declares: `efforts` on the model in `POST /api/custom-providers` and `PUT /api/custom-providers/:kind`. Nothing declared: none. Settings has no field for it yet |
| Gemini cloud pilot           | nothing                             | The Gemini CLI has no flag for it                                                                                                                                                    |

A version newer than the ones listed keeps its family's current levels. An OpenRouter, DeepSeek or
Kimi model that is not written down runs without an effort; `tests/effort.test.ts` fails when a
roster model is missing.

## The model menu

`GET /api/agent-runners` answers all the menu shows, for the signed-in person only:

- `favorites`: the models they starred, in their order, each with its name, its connection's name
  and `available`. One whose connection or model is gone stays, marked unavailable, until they
  remove it. The key is absent, not empty, when the list could not be read.
- `runners`: each connection with the models it lists (`id`, `name`, `blurb`) and each model's
  `notches`. `unlisted` is there when a desktop's CLI has not said which models it has: `away` (no
  desktop seen), `oldApp` (an app that does not ask), `noAnswer`.
- `lastPick`: the connection, model and effort they used last, in whichever browser.

`PUT /api/agent-preferences/favorites` replaces the list (`{ favorites: [{ provider, model }] }`, 30
at most) and `PUT /api/agent-preferences/last-pick` keeps the pick (`{ pick }`). Both are stored in
`agent_preferences` (migration 0088) and deleted with the account.

On screen it is one chip in the composer's foot, "Sonnet 5.5 · Medium" (`ModelPicker`, `ModelMenu`).
The slider shows the notches of the model picked, and the notch shown is the one sent. The notch a
person chose is kept when they pick a model that lacks it: the chip then shows the one it runs at. A
pick an older version kept in the browser is sent up once, when the server has none. A save that
fails puts back what the server holds (`src/lib/latestSave.ts`).

## Duels

Every model of a duel runs at the same effort: `effort` in the request, else the first one a pick
names, else Medium. The same model twice is therefore refused.

## Defaults an admin sets

- `DOOP_AGENT_OPENAI_EFFORT` (default `medium`): where a person's OpenAI account starts until they
  choose. A level the model does not take goes to its closest one.
- `AZURE_OPENAI_REASONING_EFFORT` (unset): see the table.

## Sources

Read on 2026-12-21. When a provider changes its levels, change `shared/effort.ts`, this table and
the date.

- OpenAI: [reasoning guide](https://developers.openai.com/api/docs/guides/reasoning), the
  [model pages](https://developers.openai.com/api/docs/models), and the levels per model in
  [Codex's own list](https://github.com/openai/codex/blob/main/codex-rs/models-manager/models.json).
  The o-series pages do not list their levels: they keep the three the product always sent.
- Azure: [reasoning models](https://learn.microsoft.com/en-us/azure/ai-foundry/openai/how-to/reasoning).
- Claude API: [effort](https://platform.claude.com/docs/en/build-with-claude/effort). Claude Code:
  [model configuration](https://code.claude.com/docs/en/model-config).
- Grok: [reasoning](https://docs.grok.com/developers/model-capabilities/text/reasoning). Devin:
  [CLI models](https://docs.devin.ai/cli/models).
- Gemini: [thinking](https://ai.google.dev/gemini-api/docs/thinking) and the
  [OpenAI-compatible endpoint](https://ai.google.dev/gemini-api/docs/openai).
- OpenRouter: [reasoning tokens](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens)
  and [the catalogue](https://openrouter.ai/api/v1/models).
- DeepSeek: [thinking mode](https://api-docs.deepseek.com/guides/thinking_mode). Kimi:
  [reasoning effort](https://platform.kimi.ai/docs/guide/use-reasoning-effort). Kimi Code:
  [models](https://www.kimi.com/code/docs/en/kimi-code/models.html).
