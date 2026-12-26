import test from 'node:test';
import assert from 'node:assert/strict';
import { aiCost, aiDraft, aiProvider, aiSettingsPayload, formatAIAmount } from '../src/utils/aiSettings.js';
import { validateProfileSetting } from '../src/utils/profile.js';

const saved = {
  provider: 'openrouter', baseUrl: aiProvider('openrouter').baseUrl, model: 'openai/custom-model',
  hasKey: true, hasOwnAPIKey: true, keyMasked: 'sk-o…mask', vpnMode: 'direct',
};

test('Only a fresh setup defaults to AITUNNEL, existing keys and model IDs are preserved', () => {
  const fresh = aiDraft({ ...aiProvider('openai'), hasKey: false });
  assert.equal(fresh.provider, 'aitunnel');
  assert.equal(fresh.model, 'claude-sonnet-4.6');
  const draft = aiDraft(saved);
  assert.equal(draft.apiKey, '');
  assert.equal(draft.model, saved.model);
  assert.equal(aiSettingsPayload(draft, saved).apiKey, '');
  assert.equal(aiDraft({ ...saved, baseUrl: 'https://proxy.example/v1' }).provider, 'custom');
  const legacy = aiDraft({ ...saved, provider: 'odirouter', baseUrl: aiProvider('odirouter').baseUrl });
  assert.equal(legacy.provider, 'odirouter');
  assert.throws(() => aiSettingsPayload(legacy, saved), /прекратил/);
});

test('Switching providers does not reuse credentials. Only the public catalog works without a key', () => {
  const draft = aiDraft();
  assert.throws(() => aiSettingsPayload(draft, saved), /API-ключ/);
  assert.throws(() => aiSettingsPayload(draft, saved, false), /API-ключ/);
  assert.equal(aiSettingsPayload(draft, saved, false, true).apiKey, '');
  for (const apiKey of ['sk-aitunnel-mgmt-test', 'sk-or-test', 'sk-ant-test', 'sk-aitunnel-…']) {
    assert.throws(() => aiSettingsPayload({ ...draft, apiKey }, saved));
  }
  assert.equal(aiSettingsPayload({ ...draft, apiKey: 'sk-aitunnel-test', model: '' }, saved, false).provider, 'aitunnel');
  assert.throws(() => aiSettingsPayload({ ...draft, provider: 'openrouter', apiKey: 'sk-or-test' }, saved), /адрес/);
  assert.throws(() => aiSettingsPayload({ ...draft, vpnMode: 'vpn', vpnKey: 'socks5://host:123' }, saved, false, true), /API-ключ/);
});

test('Provider billing links are fixed and a private VPN requires a company API key', () => {
  assert.equal(aiProvider('aitunnel').billingUrl, 'https://aitunnel.ru/panel/purchase');
  assert.equal(aiProvider('openrouter').billingUrl, 'https://openrouter.ai/settings/credits');
  assert.equal(aiProvider('custom').billingUrl, undefined);
  const draft = { ...aiDraft(saved), vpnMode: 'vpn', vpnKey: 'socks5://host:123' };
  assert.throws(() => aiSettingsPayload(draft, { ...saved, hasOwnAPIKey: false }), /свой API-ключ/);
  assert.equal(aiSettingsPayload(draft, saved).vpnMode, 'vpn');
  assert.equal(aiSettingsPayload({ ...draft, vpnKey: '', removeVPNKey: true }, saved).vpnMode, 'direct');
});

test('Mixed currencies, zero and unknown costs stay distinct', () => {
  assert.equal(aiCost({ costRub: null, costUsd: null }), '—');
  assert.match(aiCost({ costRub: 0 }), /0,00.*₽/);
  assert.match(aiCost({ costRub: 5.55, costUsd: 0.000031 }), /5,55.*₽.*0,000031.*\$/);
  assert.match(formatAIAmount(-5, 'USD'), /-5,00/);
  assert.equal(formatAIAmount(undefined, 'RUB'), '—');
  assert.throws(() => validateProfileSetting('/settings/ai/limits', { dailyRub: 0 }));
  assert.throws(() => validateProfileSetting('/settings/ai/usage', { today: {}, total: {}, date: '2026-01-03', days: [], models: [] }));
});
