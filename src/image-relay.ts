import type { RouteResult } from './config';

// Gemini uses a path model; the OpenAI-compatible adapter supplies base URL and credentials.
export function nativeContentModel(path: string): string | undefined {
  return path.match(
    /^(?:\/openai)?(?:\/providers\/[^/]+)?\/v1(?:beta)?\/models\/([A-Za-z0-9._-]+):generateContent$/,
  )?.[1];
}

export function isMediaEndpoint(path: string): boolean {
  const pathname = path.split('?')[0]!;
  return !!nativeContentModel(pathname) || /\/images\/(generations|edits|variations)$/.test(pathname);
}

export function mediaHeaders(headers: Headers, route: RouteResult, native: boolean) {
  for (const key of ['authorization', 'x-api-key', 'x-goog-api-key', 'cookie']) headers.delete(key);
  if (route.auth) {
    const { header, value } = route.auth;
    headers.set(native && header === 'x-api-key' ? 'x-goog-api-key' : header, value);
  }
}

export function uploadBody(source: FormData, model: string): FormData {
  const result = new FormData();
  for (const [name, value] of source.entries()) {
    if (name !== 'model') result.append(name, value);
  }
  result.set('model', model);
  return result;
}

// Usage often follows megabytes of base64. Keep only the JSON structure and short
// strings, without modifying or cloning the chunks sent to the client.
export class MediaObservation {
  private readonly buffer = new Uint8Array(128 * 1024);
  private length = 0;
  private inString = false;
  private escaped = false;
  private start = 0;
  private skip = false;

  append(chunk: Uint8Array) {
    for (let i = 0; i < chunk.length; i++) {
      if (this.length >= this.buffer.length) return;
      const byte = chunk[i]!;
      if (!this.inString) {
        this.buffer[this.length++] = byte;
        if (byte === 34) {
          this.inString = true;
          this.start = this.length;
        }
      } else if (!this.escaped && byte === 34) {
        this.buffer[this.length++] = byte;
        this.inString = false;
        this.skip = false;
      } else {
        this.escaped = !this.escaped && byte === 92;
        if (!this.skip && this.length - this.start >= 256) {
          this.length = this.start;
          this.skip = true;
        }
        if (!this.skip) this.buffer[this.length++] = byte;
      }
    }
  }

  summary(): string {
    if (this.length >= this.buffer.length) return '{"media_omitted":true}';
    const raw = new TextDecoder().decode(this.buffer.subarray(0, this.length));
    const events = raw.trimStart().startsWith('{')
      ? [raw]
      : raw
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5));
    const count = (value: unknown) =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    for (const event of events.reverse()) {
      try {
        const payload = JSON.parse(event);
        const meta = payload?.usageMetadata;
        const usage = payload?.usage;
        if (!meta && !usage) continue;
        return JSON.stringify({
          media_omitted: true,
          usage: {
            input_tokens: count(meta?.promptTokenCount ?? usage?.input_tokens ?? usage?.prompt_tokens),
            output_tokens: count(meta?.candidatesTokenCount ?? usage?.output_tokens ?? usage?.completion_tokens),
            total_tokens: count(meta?.totalTokenCount ?? usage?.total_tokens),
            input_tokens_details: {
              cached_tokens: count(meta?.cachedContentTokenCount ?? usage?.input_tokens_details?.cached_tokens),
            },
          },
        });
      } catch {
        /* An SSE terminator or malformed response has no billable usage. */
      }
    }
    return '{"media_omitted":true}';
  }
}
