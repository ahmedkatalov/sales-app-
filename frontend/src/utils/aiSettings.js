export const AI_PROVIDERS = [
  {
    id: 'aitunnel', name: 'AITUNNEL', detail: 'Баланс в ₽', currency: 'RUB',
    baseUrl: 'https://api.aitunnel.ru/v1', model: 'claude-sonnet-4.6',
    keysUrl: 'https://aitunnel.ru/panel/keys', billingUrl: 'https://aitunnel.ru/panel/purchase',
    docs: 'https://aitunnel.ru/docs', placeholder: 'sk-aitunnel-…',
  },
  {
    id: 'openrouter', name: 'OpenRouter', detail: 'Баланс в $', currency: 'USD',
    baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini',
    keysUrl: 'https://openrouter.ai/keys', billingUrl: 'https://openrouter.ai/settings/credits',
    docs: 'https://openrouter.ai/docs', placeholder: 'sk-or-…',
  },
  {
    id: 'anthropic', name: 'Anthropic', detail: 'Claude',
    baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-6',
    keysUrl: 'https://console.anthropic.com/settings/keys', billingUrl: 'https://console.anthropic.com/settings/billing',
    docs: 'https://platform.claude.com/docs', placeholder: 'sk-ant-…',
  },
  {
    id: 'openai', name: 'OpenAI', detail: 'GPT',
    baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini',
    keysUrl: 'https://platform.openai.com/api-keys', billingUrl: 'https://platform.openai.com/settings/organization/billing/overview',
    docs: 'https://platform.openai.com/docs',
  },
  { id: 'custom', name: 'Свой API', detail: 'Совместимый', baseUrl: '', model: '' },
  { id: 'odirouter', name: 'OdiRouter', baseUrl: 'https://api.odirouter.ai/v1', retired: true },
];

export const aiProvider = id => AI_PROVIDERS.find(provider => provider.id === id);

export const AI_VPN_MODES = [
  { id: 'default', label: 'Как на сервере' },
  { id: 'direct', label: 'Напрямую' },
  { id: 'vpn', label: 'Через VPN' },
];

export function normalizeAIBase(value) {
  let url;
  try { url = new URL(value.trim().replace(/\/+$/, '')); } catch { throw new Error('Укажите корректный API-адрес.'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Укажите API-адрес http:// или https:// без ключа и параметров.');
  if (/\/(chat\/completions|models|responses)$/.test(url.pathname)) throw new Error('Нужен базовый API-адрес, без /chat/completions, /models или /responses.');
  return url.toString().replace(/\/+$/, '');
}
export const inferAIProvider = base => AI_PROVIDERS.find(p => p.baseUrl === (base || '').replace(/\/+$/, ''))?.id || 'custom';
export function aiDraft(settings = {}) {
  const firstSetup = !settings.hasKey && ((!settings.baseUrl && !settings.provider) ||
    (inferAIProvider(settings.baseUrl) === 'openai' && settings.model === 'gpt-4o-mini'));
  const preset = aiProvider(firstSetup ? 'aitunnel' : settings.provider);
  const baseUrl = firstSetup ? preset.baseUrl : (settings.baseUrl || preset?.baseUrl || '');
  return {
    provider: inferAIProvider(baseUrl),
    baseUrl,
    model: firstSetup ? preset.model : settings.model || preset?.model || '',
    apiKey: '',
    vpnMode: AI_VPN_MODES.some(mode => mode.id === settings.vpnMode) ? settings.vpnMode : 'default',
    vpnKey: '',
    removeVPNKey: false,
  };
}

export function aiSettingsPayload(fields, saved, needModel = true, catalog = false) {
  const selectedRoute = fields.vpnMode || 'default';
  const payload = {
    provider: fields.provider,
    baseUrl: normalizeAIBase(fields.baseUrl),
    model: fields.model.trim(),
    apiKey: fields.apiKey.trim(),
    vpnMode: fields.removeVPNKey && selectedRoute === 'vpn' ? 'direct' : selectedRoute,
  };
  const vpnKey = (fields.vpnKey || '').trim();
  if (needModel && (!payload.model || /\s/.test(payload.model) || payload.model.length > 250)) throw new Error('Укажите точный ID модели из каталога.');
  if (needModel && (/^sk-/.test(payload.model) || payload.model === payload.apiKey)) throw new Error('В поле модели укажите её ID. API-ключ вводится отдельно.');
  const provider = inferAIProvider(payload.baseUrl);
  if (aiProvider(provider)?.retired) throw new Error('OdiRouter прекратил работу. Выберите другой сервис.');
  if (provider !== payload.provider) throw new Error('Выберите провайдера, которому принадлежит адрес API.');
  if (payload.apiKey.startsWith('sk-aitunnel-mgmt-')) throw new Error('Нужен обычный ключ AITUNNEL. Ключ управления не подходит для работы с моделями.');
  const knownKey = { 'sk-aitunnel-': 'aitunnel', 'sk-ant-': 'anthropic', 'sk-or-': 'openrouter', 'sk-proj-': 'openai' };
  const expected = Object.entries(knownKey).find(([prefix]) => payload.apiKey.startsWith(prefix))?.[1];
  if (provider !== 'custom' && expected && expected !== provider) throw new Error('Этот ключ относится к другому провайдеру.');
  const publicCatalog = catalog && provider === 'aitunnel' && payload.vpnMode !== 'vpn';
  if (!publicCatalog && !payload.apiKey && (!saved?.hasKey || payload.baseUrl !== normalizeAIBase(saved.baseUrl))) throw new Error('Введите API-ключ выбранного провайдера.');
  if (/[\r\n…]|••/.test(payload.apiKey)) throw new Error('Введите полный API-ключ, а не маску.');
  if (payload.vpnMode === 'vpn') {
    if (!vpnKey && !saved?.hasVPNKey) throw new Error('Вставьте ключ или ссылку VPN.');
    if (!payload.baseUrl.startsWith('https://')) throw new Error('Для подключения через VPN нужен HTTPS-адрес провайдера ИИ.');
    if (!payload.apiKey && saved?.hasOwnAPIKey === false) throw new Error('Введите свой API-ключ провайдера для подключения через VPN.');
  }
  if (vpnKey) {
    let link;
    try { link = new URL(vpnKey); } catch { throw new Error('Проверьте формат ключа или ссылки VPN.'); }
    if (!link.hostname || !['https:', 'http:', 'vless:', 'socks5:', 'socks5h:'].includes(link.protocol) || /\s/.test(vpnKey)) {
      throw new Error('Вставьте ссылку HTTPS-подписки, VLESS или адрес прокси HTTP(S) / SOCKS5.');
    }
    payload.vpnKey = vpnKey;
  }
  if (fields.removeVPNKey) payload.removeVPNKey = true;
  return payload;
}

export function formatAIAmount(value, currency) {
  if (!Number.isFinite(value)) return '—';
  const precision = value !== 0 && Math.abs(value) < 0.01 ? 9 : 2;
  return value.toLocaleString('ru-RU', { style: 'currency', currency, currencyDisplay: 'narrowSymbol', maximumFractionDigits: precision });
}

export function aiCost(totals) {
  const sums = [];
  if (Number.isFinite(totals.costRub)) sums.push(formatAIAmount(totals.costRub, 'RUB'));
  if (Number.isFinite(totals.costUsd)) sums.push(formatAIAmount(totals.costUsd, 'USD'));
  return sums.join(' + ') || '—';
}
