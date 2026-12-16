# Channel prices and dynamic routing

[README](../README.en.md) · [中文](channel-pricing.md) · [Routing](routing.en.md)

Save the channel and its actual models first. In the channel editor, detect a price source or supply a complete JSON endpoint. Click **Use as price source URL** next to the detected address to fill it in without losing the groups, selection or preview. Editing the URL manually requires another detection. Select the group used by this API key, review the matched models and confirm. Never assume the cheapest group is yours. Preview tokens expire after 10 minutes on the same instance. Reconfirm after changing the upstream or key.

**Channel rate means the effective group multiplier.** An override replaces the imported rate. A $4/M base at 0.5× costs $2/M. Overriding with 0.3× makes it $1.20/M, not $0.60/M. Manual model prices are final. With no source you can apply a rate to catalog prices. Cost reporting and managed-key quota charging are independent opt-ins. New requests snapshot their prices separately. Prior requests are not recharged.

Supported sources: Sub2API `/api/v1/model-plaza` and compatible available-channel data, New API `/api/pricing`, LiteLLM and custom JSON. Public data may omit private rates. Remote pulls use public HTTPS paths only, without query parameters, redirects, upstream authentication or cookies (5 MiB limit). For a private or login-only site, paste or import JSON (4 MiB). Imports are snapshots; complex tiers, time and media pricing may require manual prices. Example in USD per million tokens or USD per call:

```json
{"groups":[{"id":"vip","name":"VIP","rate":0.5,"prices":{"demo":{"input":4,"output":12,"cache_read":1},"job":{"perRequest":0.02}}}]}
```

Scheduled refresh is off by default. Enable it in Settings and authorize periodic or dynamic refresh for each channel. The scheduler checks every minute. Defaults: six-hour interval and freshness, 15-minute minimum gap, 15-second timeout, concurrency three. Reuse fresh data. Failed downloads, missing groups, unexpected zero prices and large swings (default 50%) retain the last confirmed prices. Preview again to approve changes. The Models page lists synchronization status and supports manual batches.

Compare prices by model and protocol using filters, two-level sorting, simulated usage or averages from up to 5,000 successful requests over seven days. Unknown is not free. Cache hits without a read quote use the input price for simulation. Create or append a route draft from selected offers. Static ranking changes only the draft.

In a saved alias, opt into a dynamic group. Only enabled, automatically routable channels with matching protocol and exact model names qualify. Rank by cost, priority, reliability, P95, value (60% relative cost, 40% reliability), or configurable weights. Reliability uses `(success + 1) / (attempts + 2)`. Tune minimum samples, pin, exclusions, hold time and minimum lead. Price freshness and refresh are independent from reranking. Traffic reads a local snapshot. Static targets remain as fallback when the snapshot is empty, disabled or not applicable, and do not inherit dynamic filters. Check the live group snapshot rather than the static route map.

Two distinct requests confirming quota exhaustion on a channel within 30 minutes flag it for renewal. Same-request retries count once, normal HTTP 429 does not count, and success or manual clearing resets the flag. No automatic payments or disabling. Attempt samples, renewal flags and rankings are process-local. Saved rules and prices persist across restarts.
