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

## Retry and fallback order

Try the primary target, then the remaining alias targets, custom targets and global candidates. Each channel and resolved model pair is queued once. A retry stays on the current channel; only an actual switch consumes the fallback budget. Explicit channel paths never switch. Disabling global candidates does not disable alias backups or custom rules. Turning off failover stops both retries and switches.

Hover, focus or tap the info icons for guidance. Use quick add, drag handles, row menus or bulk edit (one `channel:model` per line) to compose a route. Similar names require manual selection. Import or clone under More. Channel metrics summarize the last 24 hours, not live model probes.

Save the route first, then save additional fallback targets separately. Review removals in configuration diagnostics before applying them to a draft; save explicitly. Execution preview uses draft targets and the route map uses saved settings. Neither sends inference requests or predicts live cooldowns.

Smart recovery is opt-in. Defaults: eight attempts including the first, 45 seconds to first SSE progress and 120 seconds total before handoff. Set either timeout to zero to disable it. Enabled triggers and the first matching custom error rule determine whether to return, retry, switch or cool down and switch. Cooldowns honor `Retry-After`; retries are serialized per channel and model in each process (16 waiters). Avoid retries for non-idempotent requests.

Inspection is bounded to small JSON error envelopes (16 KiB, 150 ms) and SSE prefixes (64 KiB). Unknown formats and responses exceeding the inspection window pass through. Never replay a committed stream or a tool call. Cancellation stops retries. A pre-commit deadline returns 504; unavailable cooling candidates may yield 503 with `Retry-After`.

## Authentication

| Channel type | How the client passes the key |
|--------------|-------------------------------|
| `anthropic` | `x-api-key: <GATEWAY_API_KEY>` |
| `openai` | `Authorization: Bearer <GATEWAY_API_KEY>` |

After the gateway validates the key, it replaces the client-supplied auth header with the upstream credential configured on the channel.
