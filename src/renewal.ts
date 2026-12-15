import { getProviderConfig } from './config';

const QUOTA_WINDOW_MS = 30 * 60 * 1_000;
const MAX_CHANNELS = 1_024;
const quotaStreaks = new Map<string, { latest: number; previous?: number }>();

export function renewalChannelKey(channelName: string): string {
  const uuid = getProviderConfig(channelName)?.providerUuid;
  return uuid ? `uuid:${uuid}` : `name:${channelName}`;
}

export function needsRenewal(channelName: string): boolean {
  const key = renewalChannelKey(channelName);
  const streak = quotaStreaks.get(key);
  const cutoff = Date.now() - QUOTA_WINDOW_MS;
  if (!streak || streak.latest < cutoff) {
    quotaStreaks.delete(key);
    return false;
  }
  return streak.previous !== undefined && streak.previous >= cutoff;
}

export function clearRenewal(channelName: string): void {
  quotaStreaks.delete(renewalChannelKey(channelName));
}

/** Called once per channel when a non-canceled client request finishes routing. */
export function recordRenewalOutcome(key: string, quota: boolean): void {
  if (!quota) {
    quotaStreaks.delete(key);
    return;
  }
  const latest = Date.now();
  const previous = quotaStreaks.get(key)?.latest;
  // Refresh insertion order so the cap evicts the least recently confirmed channel.
  quotaStreaks.delete(key);
  if (quotaStreaks.size >= MAX_CHANNELS) quotaStreaks.delete(quotaStreaks.keys().next().value!);
  quotaStreaks.set(key, { latest, previous });
}
