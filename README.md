# opencode-model-router

An [OpenCode](https://opencode.ai) V2 plugin that groups models by the
**underlying model** across providers, ranks each group's endpoints by a
priority/approval tier, hides lower-priority duplicates from the model
picker, and shows the routing table inside the OpenCode TUI.

## Why

OpenCode's model picker is provider-oriented: the same model served by
OpenRouter, OpenCode Go, and a local server appears as unrelated entries
with provider-specific IDs (`anthropic/claude-sonnet-5.5` vs
`claude-sonnet-5.5`, `meta/muse-ember-1.1:free` vs `muse-ember-1.1-free`).
This plugin curates that catalog into logical model groups so you spend
free/local and subscription allowance before pay-as-you-go credit — without
accidentally selecting a paid endpoint.

## Behavior

- **Grouping.** Provider-local IDs are normalized to a canonical key
  (known vendor prefixes and `:free`/`:tee`/`-free` endpoint suffixes are
  stripped). Exact `providerID/modelID → key` overrides are supported.
- **Ranking tiers.** Each endpoint is tiered: `0` local/free, `1`
  subscription allowance (OpenCode Go), `2` pay-as-you-go (e.g. OpenRouter
  credits), `3` blocked. Within a tier, cheaper, tool-capable, larger-context
  endpoints win.
- **Curation.** Only the top `keepPerGroup` approval-allowed endpoints per
  group stay visible; the rest are removed from the candidate set. If your
  configured default model is curated away, the default is moved to the
  best remaining endpoint of the same logical model.
- **Approvals.** Tier‑2 endpoints are hidden until you approve paid routes
  (dashboard toggle or `/model-router-approve`), so a paid endpoint can
  never be selected — or silently switched to — by accident.
- **Display.** A TUI sidebar entry shows the current route, and
  `/model-router` (or the palette command) opens a panel listing every
  group, its ranked endpoints, prices, limits, and approval state. The
  panel mirrors stock dialog navigation: `↑`/`↓` (also `k`/`j` and
  `ctrl+p`/`ctrl+n`), `PgUp`/`PgDn`, `Home`/`End`, and `Enter` to switch
  the session to the selected endpoint (paid endpoints prompt for
  approval first). `a` toggles paid-route approval, `r` refreshes,
  `f` toggles fullscreen.

### What it deliberately does not do

OpenCode's plugin hooks cannot perform automatic cross-provider failover
mid-request (the experimental model-resolve hook is same-provider only, and
the retry hook cannot switch models). This plugin therefore curates and
re-ranks endpoints *between* requests; if a free endpoint errors, switch
routes manually from the dashboard or `/models`. See the plugin docs and
the roadmap in this repo’s issues/PR description.

## Install

From npm (once published):

```jsonc
// ~/.config/opencode/opencode.jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-model-router"]
}
```

From a local checkout / git submodule:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "./plugins/opencode-model-router",
      "options": { "keepPerGroup": 2 }
    }
  ]
}
```

With no options it works out of the box with sensible defaults.

## Options

| Option           | Default | Meaning                                                                |
| ---------------- | ------- | ---------------------------------------------------------------------- |
| `keepPerGroup`   | `2`     | Endpoints kept visible per logical model.                              |
| `maxAutoTier`    | `1`     | Highest tier usable without approval.                                  |
| `approvePaid`    | `false` | Start with paid routes approved (dashboard toggle overrides at runtime). |
| `providerTiers`  | —       | Per-provider tier overrides, e.g. `{ "openrouter": 1 }`.               |
| `localProviders` | builtin | Provider IDs treated as local/free tier 0.                             |
| `overrides`      | —       | Exact `providerID/modelID → canonical key` mapping.                    |
| `pinAgents`      | `false` | Point `explore`/`general`/`title`/`compaction`/`summary` at the best free endpoint. |
| `setDefault`     | `false` | Always set the catalog default to the top-ranked endpoint (otherwise the default only moves when curation removes it). |

State you change in the dashboard (approval toggles, grouping overrides)
is stored in plugin storage, not written into your `opencode.jsonc`.

## Commands

- `/model-router` — open the routing dashboard panel.
- `/model-router-routes` — print the routing table into the session.
- `/model-router-approve` — approve (or revoke) pay-as-you-go routes.

## Limitations & drawbacks

- **Same model ≠ same service.** Endpoints differ in context limits,
  capabilities, variants, cache pricing, privacy/retention terms, and rate
  limits. Grouping is by normalized ID; review the dashboard table before
  trusting a group on sensitive work.
- **No mid-request failover** (see above) — re-ranking happens at registry
  rebuilds between requests.
- **Free tiers are often temporary** (limited-time free models, daily caps),
  and Go allowance is a weighted percentage across rolling/weekly/monthly
  windows, not a dollar price — tier assignments are heuristics you can
  override per provider.
- **Experimental hooks.** The plugin avoids experimental hooks for core
  routing, but OpenCode’s plugin APIs are still evolving; pin the
  `@opencode/plugin` version this was tested against.

## Development

```bash
npm install
npm run typecheck
npm test
```

Load a local checkout in a throwaway project to smoke-test:

```bash
mkdir -p /tmp/router-smoke && cd /tmp/router-smoke
cat > opencode.jsonc <<'JSON'
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "/absolute/path/to/opencode-model-router" }]
}
JSON
opencode api get /api/model
```

## License

MIT
