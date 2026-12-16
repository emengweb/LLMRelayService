# Routing Rules

> Back to [README](../README.en.md)

LRS routes on a **per-provider / per-channel** basis instead of merging same-named models across channels into a single global model pool. A request always lands on one concrete channel, which then forwards it to its own upstream model.

## Core concepts

- **Channel models**: A provider's `models` list only declares "which models this channel claims to support". Even if several channels configure `gpt-4o`, they remain distinct routing targets inside LRS; auto-routing simply picks among the candidate channels by priority.
- **Model alias**: An alias is an externally exposed virtual model name, not just a forwarding shortcut. When a client requests an alias, LRS applies the API-key model allowlist, model-level fallback rules, and logging against the alias name itself; only when actually forwarding upstream does it rewrite the request body's `model` to the real model bound to the alias.
- **Explicit channel target**: To point at a specific model on a specific channel, use `channel:model`, e.g. `backup:gpt-4o-mini`. This avoids mistaking a same-named model on another channel for the same fallback target.

So the alias `fast` can carry a full model-level configuration independent of `gpt-4o`; even if `fast` currently forwards to `gpt-4o`, it does not inherit `gpt-4o`'s fallback rules.

## Explicit prefix routing

```
{METHOD} /providers/{channelName}/{path...}
```

Prefixing the path with `/providers/` matches the channel named `channelName` directly and forwards the remaining path verbatim to the upstream. For example:

```
POST /providers/my-channel/v1/messages
POST /providers/my-channel/v1/chat/completions
```

## Model auto-routing

```
{METHOD} /v1/{path...}
```

LRS reads the `model` field from the request body, matches candidate channels against each channel's `models` list, and picks the highest `priority`. For example:

```
POST /v1/messages
POST /v1/chat/completions
```

If `model` is an alias configured on the Routes page, it resolves only to the channel and real model bound to that alias — it will not expand the alias's real model to other same-named channels. This lets an alias serve as a stable external virtual model with its own API-key allowlist and fallback policy.

## Model fallback targets

Custom model fallbacks on the Routes page match rules by the **original `model` value in the request**. An alias matches its own rules as an independent virtual model and does not follow the rules of the real model it forwards to.

A fallback target supports two forms:

| Form | Meaning |
|------|---------|
| `mini` | A routing alias; forwarded by the channel and real model the alias is bound to |
| `backup:gpt-4o-mini` | The `gpt-4o-mini` model specifically on the `backup` channel |

Example:

```text
request model: fast
fallback targets: mini, backup:gpt-4o-mini
```

Here `fast` and `mini` are both virtual model names; each can be bound to a real upstream model and can have its own independent model-level fallback configuration.

### Insert an alias from the suggestion menu

Focus the fallback targets field in a per-model rule under Routes → Failover or expand the custom fallback section in a route editor. Both use saved routes and channels.

- Type `mi` to find `mini`. An **Alias** row previews the first enabled target; `+2` means two more enabled targets. Selecting it inserts only `mini`, not a colon or a copy of its targets. Later route edits apply to the reference. The referenced alias's own fallback rules do not run recursively.
- A **Channel** row inserts `channel:` and switches to that channel's models. Labels distinguish identical channel and alias names. Route bulk edit still accepts concrete `channel:model` targets only.
- Tap a row or use ↑ / ↓ and Enter. Esc dismisses the menu; Ctrl + Space reopens it. Only the entry at the caret is replaced. Keep other lines or comma-separated entries and save the rule explicitly.
- The menu omits the current request alias, already listed aliases, disabled aliases and those without enabled channels. The preview is not a probe. Protocol, cooldown and budgets still apply at request time.

## Retry and fallback order

Try the primary target, then the remaining alias targets, custom targets and global candidates. Each channel and resolved model pair is queued once. A retry stays on the current channel; only an actual switch consumes the fallback budget. Explicit channel paths never switch. Disabling global candidates does not disable alias backups or custom rules. Turning off failover stops both retries and switches.

Hover, focus or tap the info icons for guidance. Use quick add, drag handles, row menus or bulk edit (one `channel:model` per line) to compose a route. Similar names require manual selection. Import or clone under More. Channel metrics summarize the last 24 hours, not live model probes.

Save the route first, then save additional fallback targets separately. Review removals in configuration diagnostics before applying them to a draft; save explicitly. Execution preview uses draft targets and the route map uses saved settings. Neither sends inference requests or predicts live cooldowns.

Smart recovery is opt-in. Defaults: eight attempts including the first, 45 seconds to first SSE progress and 120 seconds total before handoff. Set either timeout to zero to disable it. Enabled triggers and the first matching custom error rule determine whether to return, retry, switch or cool down and switch. Cooldowns honor `Retry-After`; retries are serialized per channel and model in each process (16 waiters). Avoid retries for non-idempotent requests.

Inspection is bounded to small JSON error envelopes (16 KiB, 150 ms) and SSE prefixes (64 KiB). Unknown formats and responses exceeding the inspection window pass through. Never replay a committed stream or a tool call. Cancellation stops retries. A pre-commit deadline returns 504; unavailable cooling candidates may yield 503 with `Retry-After`.

### Per-channel and per-request retries

Open Routes → Failover → Global fallback → Smart failover → Retry accounting. Existing policies without a mode keep legacy limits. Selecting **Per channel and request** and saving replaces the maximum fallback count with a shared request cap, so more backup channels may be tried. Turning smart failover off restores ordinary limits.

- Inherit regular retries or override them with 0–100 extra same-target retries per channel. A new model on the same channel gets its initial call but does not replenish that channel’s retry allowance.
- Set 0–125 extra requests per client request. The initial dispatch is free of this count. Every retry, pool retry, model fallback or channel switch consumes one. Zero prevents even pool retries.
- For a single overloaded channel, choose **Prefer waiting for recovery** and set both counts to 10 for up to 11 calls. Capacity and temporary rate limits retry. Quota, missing models and authentication failures keep system actions. Triggers, custom rules and per-category overrides still apply. Pool retry can switch away after a second 429.
- In this mode delays double from 1000 ms up to 15000 ms with slight jitter. Advanced settings allow 100–60000 ms; the maximum must not be smaller than the initial delay. Retries ignore upstream `Retry-After`; only cooldowns use that header. The total deadline includes waits and queueing. Never replay committed output or retry non-idempotent work.

Example `PATCH /api/v1/settings/failover`: `{"enabled":true,"smartFailover":true,"smartBudgetMode":"request","smartChannelRetries":10,"maxTotalAttempts":11,"defaultErrorAction":"wait","retryInitialMs":1000,"retryMaxMs":15000}`. The wire field `maxTotalAttempts` includes the first request, so it is one higher than the UI retry count. Set `smartChannelRetries` to `null` to inherit, or `smartBudgetMode` to `"legacy"` for the old accounting.

### Default smart failover action

Enable recovery and smart failover under Routes → Failover → Global fallback. The common default starts at **Inherit system policy**. Choose return, retry, switch or cool down and switch to change it. The 11 categories follow this common setting unless assigned a specific action or **Inherit system policy** to bypass the common setting. Save the global policy. A `Geek` badge does not indicate that a feature is enabled.

For example, a common default of Retry with authentication errors set to Inherit system policy still switches immediately on authentication errors. Trigger switches and matching custom rules take precedence. Regular retries obey `retryAttempts`; zero means none. A common default does not make ordinary invalid client requests retryable.

### Account pool retry vs smart failover

| Scenario | Recommendation |
|---|---|
| All channels should retry quota or rate limits | Leave pool retry off. Enable smart failover, set only Quota exhausted and HTTP 429 to Retry, and allow one regular retry. |
| Only some channels use a multi-account upstream such as Sub2API | Keep system defaults. Enable pool retry on those channels only. |
| The upstream already rotates accounts internally, or limits apply to the entire channel | Leave pool retry off to avoid wasted requests and delays. |

Open Channels, select an existing channel or create one, check **Account pool retry** below the upstream URL and save. `accountPoolRetry` defaults to `false`. The recovery master switch must be on, but smart mode is optional. Keep the HTTP 429 trigger enabled for rate limits.

An eligible initial quota or rate limit error allows one more request on **the same channel and model**. Only the upstream can choose a different account. This can happen even when `retryAttempts=0`, but it does not stack with a previous regular retry. Pool retries follow local timing. Total attempt and time limits still apply. Cancellation, committed output, a return decision or a disabled corresponding trigger prevent replay.

Pool retry runs before switching or cooling down. A repeated quota or rate limit error cools the channel/model and tries a backup if available and within budget. A different second error follows its policy without more regular retries on the same route. Leave pool retry off if you require strict per-category actions.

For example, a 429 on A followed by success gives `A → A`. A second 429 with a usable backup B gives `A → A → B`. Inspect Upstream attempts in [Channel reliability](reliability.en.md) rather than final requests alone.

## Authentication

| Channel type | How the client passes the key |
|--------------|-------------------------------|
| `anthropic` | `x-api-key: <GATEWAY_API_KEY>` |
| `openai` | `Authorization: Bearer <GATEWAY_API_KEY>` |

After the gateway validates the key, it replaces the client-supplied auth header with the upstream credential configured on the channel.
