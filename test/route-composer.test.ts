import { expect, test } from 'bun:test';
import { moveTarget, parseTargetText, repeatedTargets, updateRule } from '../console/ai-proxy-dashboard/src/features/dashboard/components/route-draft';
import { candidates, draftTargets, previewTargets } from '../console/ai-proxy-dashboard/src/features/dashboard/components/route-import';
import { auditRoutes, previewCleanup } from '../console/ai-proxy-dashboard/src/features/dashboard/components/route-audit';
import { complete } from '../console/ai-proxy-dashboard/src/features/dashboard/components/route-helper';
import type { ModelAlias, ProviderInfo } from '../console/ai-proxy-dashboard/src/features/dashboard/types';

const providers: ProviderInfo[] = ['north', 'south', 'east'].map((channelName, i) => ({
  channelName, providerUuid: `id-${i}`, priority: i, type: 'openai', enabled: true,
  targetBaseUrl: 'https://example.invalid', systemPrompt: null, auth: null, extraFields: null,
  routingVisibility: 'direct', models: [{model:'demo:v1'}, {model:'demo-v1-alt'}],
}));
const first = {provider:'id-0',model:'demo:v1'};
const second = {provider:'id-1',model:'demo:v1'};
const aliases: ModelAlias[] = ['fast', 'backup'].map((alias, id) => ({
  id, alias, ...first, targets:[first], visible:true, enabled:true, description:null, returnRealModel:false, createdAt:0, updatedAt:0,
}));

test('text editing supports colons, validates every row and keeps stable order', () => {
  const result = parseTargetText('north:demo:v1\r\nsouth:demo:v1',providers,false);
  expect(result.targets).toEqual([first, second]);
  expect(moveTarget(result.targets,1,0)).toEqual([second,first]);
  expect(result.targets[0]).toEqual(first);
  expect(parseTargetText('north:demo:v1\nid-0:demo:v1\neast:bad\nunknown',providers,false).problems).toHaveLength(3);
  expect(complete('north:de\nkeep',8,providers).pick('demo:v1')[0]).toBe('north:demo:v1\nkeep');
});

test('exact matches are ordered, normalized, and separate from similar suggestions', () => {
  const existing = draftTargets([{...first, provider:'north'}],providers);
  expect(candidates(providers,existing,first.model,false).map(x=>x.channel.channelName)).toEqual(['east','south']);
  expect(candidates(providers,existing,first.model,true).every(x=>x.target.model!==first.model)).toBe(true);
  expect(previewTargets(providers, existing, [first,second], 'append','','',new Map(),new Set()).result).toEqual([first,second]);
  expect(previewTargets(providers, existing, [first], 'clone','','missing',new Map(),new Set()).blocked).toBe(true);
});

test('cleanup suggests only proven overlaps and retains alias dependencies and extra targets', () => {
  const rules = [{model:'fast', fallbacksText:'north:demo:v1\nbackup\nsouth:demo:v1\nunknown'}];
  const selected = auditRoutes(aliases,providers,rules).flatMap(g=>g.findings.flatMap(f=>f.removal?.recommended?[f.removal.id]:[]));
  expect(selected).toEqual(['0:0']);
  expect(previewCleanup(rules,new Set(selected)).next[0]?.fallbacksText).toBe('backup\nsouth:demo:v1\nunknown');
  expect(repeatedTargets(rules[0]!.fallbacksText,[first],providers,aliases)).toEqual(['north:demo:v1']);
  expect(updateRule(rules,'other','east:demo:v1')[0]).toEqual(rules[0]);
  expect(updateRule(rules,'fast','')).toEqual([]);
});
