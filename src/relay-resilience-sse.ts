import { asRecord, embeddedErrorStatus } from './relay-resilience-errors';

type SseObservation = 'pass' | { error: unknown; status?: number };
const SSE_FIELDS = ['data', 'event', 'id', 'retry'];
const FAILURE_EVENTS = new Set(['error', 'response.error', 'response.failed', 'response.incomplete']);

function isEmptyPart(value: unknown): boolean {
  const part = asRecord(value);
  if (!part) return false;
  if (part.type === 'text' || part.type === 'output_text' || part.type === 'summary_text') return !part.text;
  if (part.type === 'refusal') return !part.refusal;
  if (part.type === 'thinking') return !part.thinking && !part.signature;
  return false;
}

function isEmptyList(value: unknown, isEmpty: (item: unknown) => boolean): boolean {
  return value == null || (Array.isArray(value) && value.every(isEmpty));
}

function isEmptyResponseItem(value: unknown): boolean {
  const item = asRecord(value);
  if (item?.type === 'message') return isEmptyList(item.content, isEmptyPart);
  if (item?.type === 'reasoning') {
    return !item.encrypted_content && isEmptyList(item.summary, isEmptyPart) && isEmptyList(item.content, isEmptyPart);
  }
  return false;
}

function chatHasProgress(choices: unknown[]): boolean {
  return choices.some((value) => {
    const choice = asRecord(value);
    const delta = asRecord(choice?.delta);
    if (!choice || choice.finish_reason || choice.text || choice.message || !delta) return true;
    return Object.entries(delta).some(([key, field]) => {
      if (key === 'role') return false;
      if (key === 'tool_calls' && Array.isArray(field)) return field.length > 0;
      if (key === 'content' || key === 'refusal' || key === 'reasoning' || key === 'reasoning_content') {
        return field != null && field !== '';
      }
      return field != null;
    });
  });
}

function observeEvent(name: string, data: string): SseObservation | undefined {
  if (!data.trim()) return undefined;
  if (data.trim() === '[DONE]') return 'pass';
  let payload: Record<string, unknown> | undefined;
  try {
    payload = asRecord(JSON.parse(data));
  } catch {
    return 'pass';
  }
  if (!payload) return 'pass';
  const type = name && name !== 'message' ? name : payload.type;
  if (name && name !== 'message' && typeof payload.type === 'string' && name !== payload.type) return 'pass';
  const isFailureEvent = typeof type === 'string' && FAILURE_EVENTS.has(type);
  if (Array.isArray(payload.choices)) {
    if (chatHasProgress(payload.choices)) return 'pass';
    if (!isFailureEvent && payload.error == null) {
      return type != null && type !== 'chat.completion.chunk' ? 'pass' : undefined;
    }
  }
  const nested = asRecord(payload.response);
  if (isFailureEvent || (!type && asRecord(payload.error))) {
    // Some terminal Responses events echo already-created output or tool calls.
    if (!isEmptyList(nested?.output, isEmptyResponseItem) || !isEmptyList(payload.output, isEmptyResponseItem)) return 'pass';
    const error = payload.error ?? nested?.error ?? nested?.incomplete_details ?? payload.incomplete_details ?? payload;
    return { error, status: embeddedErrorStatus(payload, nested, error) };
  }

  switch (type) {
    case 'ping':
    case 'content_block_stop':
      return undefined;
    case 'message_start':
      return isEmptyList(asRecord(payload.message)?.content, isEmptyPart) ? undefined : 'pass';
    case 'message_delta': {
      const delta = asRecord(payload.delta);
      return delta && Object.keys(delta).every((key) => (key === 'stop_reason' || key === 'stop_sequence') && !delta[key])
        ? undefined : 'pass';
    }
    case 'content_block_start':
      return isEmptyPart(payload.content_block) ? undefined : 'pass';
    case 'content_block_delta': {
      const delta = asRecord(payload.delta);
      const field = delta?.type === 'text_delta' ? 'text' : delta?.type === 'thinking_delta' ? 'thinking' : undefined;
      return field && !delta?.[field] ? undefined : 'pass';
    }
    case 'response.created':
    case 'response.in_progress':
      return isEmptyList(nested?.output, isEmptyResponseItem) ? undefined : 'pass';
    case 'response.output_item.added':
      return isEmptyResponseItem(payload.item) ? undefined : 'pass';
    case 'response.content_part.added':
    case 'response.reasoning_summary_part.added':
      return isEmptyPart(payload.part) ? undefined : 'pass';
    case 'response.output_text.delta':
    case 'response.reasoning_text.delta':
    case 'response.reasoning_summary_text.delta':
    case 'response.refusal.delta':
      return payload.delta === '' ? undefined : 'pass';
    // Valid terminal events, tools, and unknown extensions are never replayed.
    default:
      return 'pass';
  }
}

export class SsePrefix {
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private line = '';
  private event = '';
  private data: string[] = [];
  private skipLf = false;

  push(bytes: Uint8Array): SseObservation | undefined {
    let text: string;
    try {
      text = this.decoder.decode(bytes, { stream: true });
    } catch {
      return 'pass';
    }
    let start = 0;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (this.skipLf) {
        this.skipLf = false;
        if (code === 10) {
          start = i + 1;
          continue;
        }
      }
      if (code !== 10 && code !== 13) continue;
      const observed = this.consumeLine(this.line + text.slice(start, i));
      if (observed) return observed;
      this.line = '';
      this.skipLf = code === 13;
      start = i + 1;
    }
    this.line += text.slice(start);
    if (this.line && !this.line.startsWith(':')) {
      const separator = this.line.indexOf(':');
      if (!(separator < 0 ? SSE_FIELDS.some((field) => field.startsWith(this.line)) : SSE_FIELDS.includes(this.line.slice(0, separator)))) {
        return 'pass';
      }
    }
  }

  private consumeLine(line: string): SseObservation | undefined {
    if (line === '') {
      const observed = this.data.length ? observeEvent(this.event, this.data.join('\n')) : undefined;
      this.data = [];
      this.event = '';
      return observed;
    }
    if (line.startsWith(':')) return;
    const separator = line.indexOf(':');
    const field = separator < 0 ? line : line.slice(0, separator);
    if (!SSE_FIELDS.includes(field)) return 'pass';
    const value = separator < 0 ? '' : line.slice(separator + (line[separator + 1] === ' ' ? 2 : 1));
    if (field === 'event') this.event = value;
    else if (field === 'data') this.data.push(value);
  }
}
