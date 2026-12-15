import { afterAll, beforeAll, expect, it, spyOn } from 'bun:test';
import app from '../src/index';
import { MediaObservation } from '../src/image-relay';
import * as store from '../src/console-store';
import { loadModelAliasesForTest, loadProviderConfigsForTest, resetProviderConfigCache } from '../src/config';
import { clearGatewayFailoverPolicyCache, loadFailoverPolicyForTest } from '../src/gateway-failover';
import { waitForPendingConsoleLogTasks } from '../src/console-log-tasks';

const original = process.env.GATEWAY_API_KEY;
const gateway = 'image-fixture-client';
const bytes = new Uint8Array([137, 80, 78, 71, 0, 1, 128, 255, 194]);
const replies: Array<{ url: string; headers: Headers; body: FormData | Record<string, unknown> }> = [];
const requests = () => spyOn(store, 'saveConsoleRequest').mockResolvedValue(undefined);
const responses = () => spyOn(store, 'saveConsoleResponse').mockResolvedValue(undefined);
let req: ReturnType<typeof requests>, res: ReturnType<typeof responses>;
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  req = requests();
  res = responses();
  process.env.GATEWAY_API_KEY = gateway;
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const form = request.headers.get('content-type')?.startsWith('multipart/');
      const body = form ? await request.formData() : ((await request.json()) as Record<string, unknown>);
      replies.push({ url: url.pathname, headers: request.headers, body });
      return url.pathname.includes('generateContent')
        ? Response.json({
            candidates: [
              { content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'fake-embedded-output' } }] } },
            ],
            usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 12, totalTokenCount: 14 },
          })
        : Response.json({ data: [{ b64_json: 'fake-embedded-output' }] });
    },
  });
  loadProviderConfigsForTest({
    drawing: {
      type: 'openai',
      targetBaseUrl: `http://127.0.0.1:${server.port}/v1`,
      models: [{ model: 'gpt-image-1' }, { model: 'nano-banana' }],
      auth: { header: 'authorization', value: 'Bearer upstream-demo' },
    },
    native: {
      type: 'openai',
      targetBaseUrl: `http://127.0.0.1:${server.port}/v1beta`,
      models: [{ model: 'gemini-2.5-flash-image' }],
      auth: { header: 'x-api-key', value: 'native-demo' },
    },
  });
  loadModelAliasesForTest({
    draw: { provider: 'drawing', model: 'gpt-image-1' },
    banana: { provider: 'native', model: 'gemini-2.5-flash-image' },
  });
  loadFailoverPolicyForTest({ smartFailover: true });
});

afterAll(async () => {
  await waitForPendingConsoleLogTasks();
  req.mockRestore();
  res.mockRestore();
  resetProviderConfigCache();
  clearGatewayFailoverPolicyCache();
  if (original === undefined) delete process.env.GATEWAY_API_KEY;
  else process.env.GATEWAY_API_KEY = original;
  await server.stop(true);
});

async function send(path: string, body: BodyInit, native = false) {
  const headers = new Headers(native ? { 'x-goog-api-key': gateway } : { authorization: `Bearer ${gateway}` });
  if (typeof body === 'string') headers.set('content-type', 'application/json');
  const response = await app.request(path, { method: 'POST', headers, body });
  const raw = await response.text();
  expect(response.status).toBe(200);
  expect(raw).toContain('fake-embedded-output');
  await waitForPendingConsoleLogTasks();
  expect(JSON.stringify(res.mock.calls.at(-1))).not.toContain('fake-embedded-output');
  expect(JSON.stringify(req.mock.calls.at(-1))).not.toContain('fake-embedded-input');
  expect(JSON.stringify(req.mock.calls.at(-1))).not.toContain(gateway);
  return replies.at(-1)!;
}

it('routes GPT Image aliases and compatible Banana model IDs without estimating base64 tokens', async () => {
  for (const model of ['draw', 'nano-banana']) {
    const sent = await send(
      '/v1/images/generations',
      JSON.stringify({ model, prompt: 'test', size: '1024x1024' }),
    );
    expect(sent.url).toBe('/v1/images/generations');
    expect(sent.body).toMatchObject({
      model: model === 'draw' ? 'gpt-image-1' : model,
      prompt: 'test',
      size: '1024x1024',
    });
    expect(sent.headers.get('authorization')).toBe('Bearer upstream-demo');
    expect(res.mock.calls.at(-1)?.[0].response_usage.output_tokens).toBe(0);
  }
});

it('preserves multipart image bytes and rewrites only the alias', async () => {
  const form = new FormData();
  form.append('model', 'draw');
  form.append('prompt', 'edit');
  form.append('image[]', new Blob([bytes], { type: 'image/png' }), 'fixture.png');
  form.append('image[]', new Blob([bytes], { type: 'image/png' }), 'fixture2.png');
  const sent = await send('/v1/images/edits', form);
  const data = sent.body as FormData;
  expect(data.get('model')).toBe('gpt-image-1');
  expect(data.get('prompt')).toBe('edit');
  expect(data.getAll('image[]')).toHaveLength(2);
  expect(new Uint8Array(await (data.get('image[]') as File).arrayBuffer())).toEqual(bytes);
});

it('routes native Banana by path and retains the native payload, credential and usage boundary', async () => {
  const payload = {
    contents: [
      { parts: [{ text: 'test' }, { inlineData: { mimeType: 'image/png', data: 'fake-embedded-input' } }] },
    ],
  };
  const sent = await send('/v1beta/models/banana:generateContent', JSON.stringify(payload), true);
  expect(sent.url).toBe('/v1beta/models/gemini-2.5-flash-image:generateContent');
  expect(sent.headers.get('x-goog-api-key')).toBe('native-demo');
  expect(sent.headers.has('authorization')).toBe(false);
  expect(sent.body).toEqual(payload);
  expect(res.mock.calls.at(-1)?.[0].response_usage.total_tokens).toBe(14);
});

it('collects only numeric usage beyond a large image split across chunks', () => {
  const observation = new MediaObservation();
  const encoded = new TextEncoder().encode(
    JSON.stringify({
      data: [{ b64_json: 'A'.repeat(2000000) }],
      usage: { input_tokens: 5, output_tokens: 7, total_tokens: 12, other: 'not-logged' },
    }),
  );
  for (let i = 0; i < encoded.length; i += 4093) observation.append(encoded.subarray(i, i + 4093));
  const summary = observation.summary();
  expect(JSON.parse(summary).usage.total_tokens).toBe(12);
  expect(summary.length).toBeLessThan(256);
  expect(summary).not.toContain('not-logged');
});

it('rejects ambiguous multipart models and unauthenticated native requests before dispatch', async () => {
  const before = replies.length;
  const form = new FormData();
  form.append('model', 'draw');
  form.append('model', 'other');
  const invalid = await app.request('/v1/images/edits', {
    method: 'POST',
    body: form,
    headers: { authorization: `Bearer ${gateway}` },
  });
  expect(invalid.status).toBe(400);
  const missing = await app.request('/v1beta/models/banana:generateContent', {
    method: 'POST',
    body: JSON.stringify({ contents: [] }),
  });
  expect(missing.status).toBe(401);
  expect(replies).toHaveLength(before);
});
