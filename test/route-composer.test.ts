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
  const models = complete('north:de\nkeep',8,providers)
  expect(models.pick(models.items[0]!)[0]).toBe('north:demo:v1\nkeep');
});

test('alias presets insert a reference without expanding targets or overwriting other entries', () => {
  const presets = [{ ...aliases[1]!, targets: [first, second] }, aliases[0]!];
  const menu = complete('north:demo:v1\nBAC', 17, providers, presets, 'fast');
  expect(menu.items).toEqual([{ kind: 'alias', value: 'backup', detail: 'north:demo:v1 +1' }]);
  const [text, caret] = menu.pick(menu.items[0]!);
  expect(text).toBe('north:demo:v1\nbackup\n');
  expect(caret).toBe(text.length);
  const middle = complete('first,baOLD,last', 8, providers, presets);
  expect(middle.pick(middle.items[0]!)).toEqual(['first,backup,last', 13]);
});

test('alias presets exclude self, duplicates, disabled aliases and unreachable targets', () => {
  const presets = [...aliases, { ...aliases[0]!, alias: 'off', enabled: false },
    { ...aliases[0]!, alias: 'missing', targets: [{ ...first, provider: 'gone' }] }];
  const menu = complete('backup\n', 7, providers, presets, ' fast ');
  expect(menu.items.map(x => x.kind)).toEqual(['channel', 'channel', 'channel']);
  expect(complete('', 0, providers).items.every(x => x.kind === 'channel')).toBe(true);
});

test('alias and channel with the same name keep separate insertion actions', () => {
  const presets = [{ ...aliases[0]!, alias: 'north' }];
  const menu = complete('north', 5, providers, presets);
  expect(menu.items.map(x => x.kind)).toEqual(['alias', 'channel']);
  expect(menu.pick(menu.items[0]!)).toEqual(['north\n', 6]);
  expect(menu.pick(menu.items[1]!)).toEqual(['north:', 6]);
  const models = complete('north:demo:', 11, providers, presets);
  expect(models.items).toEqual([{ kind: 'model', value: 'demo:v1' }]);
  expect(models.pick(models.items[0]!)[0]).toBe('north:demo:v1\n');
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

test('matches a channel by note but inserts only its actual name', () => {
  const list = [{ ...providers[0]!, remark: '香港 · VIP' }];
  const menu = complete('vip', 3, list, aliases);
  expect(menu.items).toEqual([{kind:'channel',value:'north',detail:'香港 · VIP'}]);
  expect(menu.pick(menu.items[0]!)).toEqual(['north:', 6]);
  expect(complete('north:vip',9,list,aliases).items).toEqual([]);
});
