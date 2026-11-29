export const AI_PROVIDERS = [
  { id: 'odirouter', name: 'OdiRouter', baseUrl: 'https://api.odirouter.ai/v1', docs: 'https://odirouter.ai/docs/integrations/overview' },
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', docs: 'https://openrouter.ai/docs' },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' },
  { id: 'custom', name: 'Другой совместимый API', baseUrl: '' },
];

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
  const baseUrl = settings.baseUrl || AI_PROVIDERS.find(p => p.id === settings.provider)?.baseUrl || AI_PROVIDERS.find(p => p.id === 'openai').baseUrl;
  return {
    provider: inferAIProvider(baseUrl),
    baseUrl,
    model: settings.model || '',
    apiKey: '',
    vpnMode: AI_VPN_MODES.some(mode => mode.id === settings.vpnMode) ? settings.vpnMode : 'default',
    vpnKey: '',
    removeVPNKey: false,
  };
}

export function aiSettingsPayload(fields, saved, needModel = true) {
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
  if (!payload.apiKey && (!saved?.hasKey || payload.baseUrl !== normalizeAIBase(saved.baseUrl))) throw new Error('Введите API-ключ выбранного провайдера.');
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
