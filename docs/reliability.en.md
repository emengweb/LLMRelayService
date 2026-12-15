# Channel reliability: investigate failures and latency

[README](../README.en.md) · [Routing and failover](routing.en.md) · [中文](reliability.md)

Monitoring → Channel reliability starts with the last 24 hours and all channels and models with samples. A `Geek` badge marks an advanced feature; it does not enable retries or active probes.

## Choose the right source

| | Final requests | Upstream attempts |
|---|---|---|
| Question | Did the client ultimately receive a successful response? How long did it take? | Which channel failed first? Did another attempt succeed? |
| Counting | Completed requests attributed to the final channel and forwarded model. HTTP 2xx counts as success. | Each outbound attempt separately, including retries and failures before switching. Includes structured errors recognized by the gateway. |
| Timing | Bucketed by request start. End-to-end latency includes fallback waits. | Bucketed by observation time. Latency stops at response start or the smart verdict, not generation completion. |
| Coverage | Reads up to the most recent 50,000 completed records in the selected window before applying filters. | Up to 20,000 samples per process and 24 hours. Restarting clears them. Instances do not share samples. |

Both exclude HTTP 499 and add no statistics tables or per-request database writes. Log retention, truncation and instance changes affect coverage. Historical logs cannot reconstruct every attempt. A structured error inside an HTTP 200 response can count as a historical success.

## Example: a successful request with upstream errors

A returns 429 twice, then B returns 200. Final requests show one success on B (100%), with time spent waiting on A included. Upstream attempts show two failures on A and one success on B (33.3%). This is an attempt success rate, not the user-facing rate. The charts aggregate samples, not individual request traces.

## Narrow down a problem

1. Choose a time range and model. Final requests support custom dates. Refresh to fetch new samples.
2. Read the channel strip from oldest to newest, in up to 48 segments. The legend distinguishes healthy, mixed, failed and no data. No data is neither an outage nor a success. Select a populated segment to filter by channel and time.
3. Compare volume and success rate against mean latency, P95 and time to first token (TTFT). Latencies use valid successful samples only. P95 is calculated from the actual filtered durations, not averaged model percentiles. Missing TTFT is not zero.
4. Select an error, channel or model ranking to filter further. Expand a channel for model details. All metrics use the filtered denominator, so a failure-only view cannot measure overall availability. Reset restores the last 24 hours across channels and models.

For repeated quota failures on a multi-account channel, see [account pool retry vs. smart failover](routing.en.md#account-pool-retry-vs-smart-failover).
