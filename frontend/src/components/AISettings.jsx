import { useEffect, useId, useRef, useState } from 'react';
import { Bot, Check, ExternalLink, Eye, EyeOff, Image, List, RefreshCw, Search, ShieldCheck } from 'lucide-react';
import { post, put } from '../api';
import useProfileResource from '../utils/useProfileResource';
import { AI_PROVIDERS, AI_VPN_MODES, aiDraft, aiSettingsPayload } from '../utils/aiSettings';
import Modal from './Modal';
import { ProfilePanel as Panel, ProfileResource as Resource, ProfileSuccess } from './ProfileUI';
import './AISettings.css';

function routeLabel(mode, serverVPN) {
  if (mode === 'vpn') return 'Через VPN';
  if (mode === 'default' && serverVPN) return 'Прокси сервера';
  return 'Напрямую';
}

function redactError(message, fields) {
  let text = typeof message === 'string' && message ? message : 'Не удалось выполнить действие.';
  for (const secret of [fields.vpnKey.trim(), fields.apiKey.trim()]) {
    if (secret) text = text.replaceAll(secret, '[скрыто]');
  }
  return text;
}

function ModelCatalog({ provider, modelId, catalog, error, busy, query, setQuery, loadModels, onPick, onClose }) {
  const [photosOnly, setPhotosOnly] = useState(false);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const submittedQuery = query.trim() === catalog?.query;
  const matches = catalog?.models.filter(model =>
    (!photosOnly || model.vision) && (submittedQuery || `${model.name || ''} ${model.id}`.toLocaleLowerCase().includes(normalizedQuery))
  ) ?? [];

  return (
    <div className="pr-modal-scope">
      <Modal title="Выбрать модель" section={provider?.baseUrl ? `Каталог ${provider.name}` : undefined} legacyLight={false} wide onClose={onClose}>
        <div className="pr-ai-catalog">
          <form className="pr-ai-catalog-tools" onSubmit={event => { event.preventDefault(); loadModels(); }}>
            <label className="pr-search">
              <Search size={16} aria-hidden="true" />
              <input type="search" aria-label="Поиск модели в каталоге" value={query} onChange={event => setQuery(event.target.value)} placeholder="Название или ID модели" />
            </label>
            <button type="submit" className="pr-button" disabled={busy}>
              <RefreshCw size={15} className={busy ? 'pr-spin' : ''} aria-hidden="true" />
              {busy ? 'Загружаю…' : 'Поиск по каталогу'}
            </button>
          </form>

          <div className="pr-ai-catalog-info">
            <label className="pr-ai-photo-filter">
              <input type="checkbox" checked={photosOnly} onChange={event => setPhotosOnly(event.target.checked)} />
              Только с поддержкой фото
            </label>
            {catalog && <span>{catalog.models.length} из {catalog.total}</span>}
          </div>

          {error && <p className="pr-field-error" role="alert">{error}</p>}
          {busy && !catalog && <p className="pr-inline-note" role="status">Получаю список моделей…</p>}
          {matches.length > 0 && (
            <div className="pr-ai-models" aria-label="Модели провайдера">
              {matches.map(model => (
                <button key={model.id} type="button" disabled={busy} aria-label={`Выбрать модель ${model.id}`} aria-pressed={modelId === model.id} onClick={() => onPick(model.id)}>
                  <span><strong>{model.name || model.id}</strong><code>{model.id}</code></span>
                  <span>
                    {model.vision && <small><Image size={13} aria-hidden="true" />Фото</small>}
                    {model.contextLength > 0 && <small>{model.contextLength.toLocaleString('ru-RU')} токенов</small>}
                    {modelId === model.id && <Check size={17} aria-hidden="true" />}
                  </span>
                </button>
              ))}
            </div>
          )}
          {!busy && catalog && matches.length === 0 && (
            <p className="pr-inline-note">
              {submittedQuery ? 'Среди загруженных моделей совпадений нет.' : 'Нажмите «Поиск по каталогу», чтобы найти другие модели.'}
            </p>
          )}
          {submittedQuery && catalog?.hasMore && (
            <button type="button" className="pr-button" disabled={busy} onClick={() => loadModels(true)}>Загрузить ещё модели</button>
          )}
          <p className="pr-inline-note">Если модель отсутствует в каталоге, её ID можно указать вручную.</p>
        </div>
      </Modal>
    </div>
  );
}

export default function AISettings({ dataAccountId }) {
  const resource = useProfileResource('/settings/ai', dataAccountId, true, false);
  const [fields, setFields] = useState(() => aiDraft({ provider: 'odirouter' }));
  const [showAPIKey, setShowAPIKey] = useState(false);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [catalog, setCatalog] = useState(null);
  const [catalogError, setCatalogError] = useState('');
  const [busy, setBusy] = useState('');
  const [feedback, setFeedback] = useState(null);
  const apiKeyId = useId();
  const busyRef = useRef(false);
  const mounted = useRef(true);

  const saved = resource.data;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!saved) return;
    setFields(aiDraft(saved));
    setShowAPIKey(false);
  }, [saved]);

  const preset = AI_PROVIDERS.find(provider => provider.id === fields.provider);
  const savedDraft = saved ? aiDraft(saved) : null;
  const dirty = !!fields.apiKey || !!fields.vpnKey || fields.removeVPNKey ||
    fields.baseUrl !== savedDraft?.baseUrl || fields.model !== savedDraft?.model || fields.vpnMode !== savedDraft?.vpnMode;
  const sameEndpoint = fields.baseUrl.replace(/\/+$/, '') === savedDraft?.baseUrl.replace(/\/+$/, '');
  const savedVPNKey = !!saved?.hasVPNKey && !fields.removeVPNKey;
  const draftRoute = fields.removeVPNKey && fields.vpnMode === 'vpn' ? 'direct' : fields.vpnMode;
  const canReuseAPIKey = sameEndpoint && saved?.hasKey && (draftRoute !== 'vpn' || saved.hasOwnAPIKey !== false);
  const needsOwnAPIKey = draftRoute === 'vpn' && sameEndpoint && saved?.hasKey && saved.hasOwnAPIKey === false;
  const selectedModel = catalog?.models.find(model => model.id === fields.model.trim());

  const update = changes => {
    setFields(previous => ({ ...previous, ...changes }));
    setFeedback(null);
  };

  const updateConnection = changes => {
    update(changes);
    setCatalog(null);
    setCatalogError('');
  };

  const changeProvider = id => {
    const provider = AI_PROVIDERS.find(item => item.id === id);
    const baseUrl = provider.baseUrl || (fields.provider === 'custom' ? fields.baseUrl : '');
    updateConnection({ provider: id, baseUrl, model: baseUrl === savedDraft?.baseUrl ? savedDraft.model : '', apiKey: '' });
    setShowAPIKey(false);
    setQuery('');
  };

  const run = async (action, task) => {
    if (busyRef.current || !resource.ready) return;
    busyRef.current = true;
    setBusy(action);
    setFeedback(null);
    try {
      await task();
    } catch (error) {
      if (mounted.current) {
        const text = redactError(error.message, fields);
        if (action === 'catalog') setCatalogError(text);
        else setFeedback({ ok: false, text });
      }
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy('');
    }
  };

  const loadModels = (more = false) => run('catalog', async () => {
    setCatalogError('');
    const payload = aiSettingsPayload(fields, saved, false);
    const requestedQuery = more ? catalog.query : query.trim();
    const requestedPage = more ? catalog.page + 1 : 1;
    const result = await post('/settings/ai/models', { ...payload, query: requestedQuery, page: requestedPage }, { dataAccountId, timeoutMs: 35000 });
    if (!Array.isArray(result?.models) || result.models.some(model => typeof model?.id !== 'string' || !model.id)) {
      throw new Error('Не удалось прочитать каталог.');
    }
    if (!mounted.current) return;
    const models = [...new Map([...(more ? catalog.models : []), ...result.models].map(model => [model.id, model])).values()];
    setCatalog({
      models,
      page: result.page || requestedPage,
      hasMore: !!result.hasMore,
      total: Number.isFinite(result.total) ? result.total : models.length,
      query: requestedQuery,
    });
  });

  const openCatalog = () => {
    setCatalogOpen(true);
    if (!catalog) loadModels();
  };

  const save = event => {
    event.preventDefault();
    run('save', async () => {
      const payload = aiSettingsPayload(fields, saved);
      const result = await put('/settings/ai', payload, { dataAccountId });
      if (!result?.ok) throw new Error('Сохранение не подтверждено сервером.');
      if (!mounted.current) return;
      setFields(previous => ({ ...previous, apiKey: '', vpnKey: '', removeVPNKey: false }));
      setShowAPIKey(false);
      setFeedback({ ok: true, text: 'Настройки сохранены. Новые запросы ИИ будут использовать выбранную модель и маршрут.' });
      await resource.reload();
    });
  };

  const check = () => run('test', async () => {
    const payload = aiSettingsPayload(fields, saved);
    const result = await post('/settings/ai/test', payload, { dataAccountId, timeoutMs: 35000 });
    if (!mounted.current) return;
    setFeedback(result?.ok
      ? { ok: true, text: `${result.model || fields.model} отвечает. Маршрут «${routeLabel(payload.vpnMode, saved?.serverVPN)}».${dirty ? ' Сохраните настройки, чтобы применить изменения.' : ''}` }
      : { ok: false, text: redactError(result?.error || 'Модель не ответила.', fields) });
  });

  return (
    <Panel title="ИИ и модели" icon={Bot} className="pr-ai-settings" desc="Настройте модель для помощника, подсказок и распознавания документов.">
      <Resource resource={resource}>
        {saved && (
          <div className="pr-ai-current">
            <ShieldCheck size={20} aria-hidden="true" />
            <div>
              <small>Текущее подключение</small>
              <strong>{AI_PROVIDERS.find(provider => provider.id === savedDraft.provider)?.name} · {saved.model || 'Модель не выбрана'}</strong>
              <span>{routeLabel(savedDraft.vpnMode, saved.serverVPN)} · {saved.hasKey ? 'API-ключ задан' : 'Введите API-ключ'}</span>
            </div>
            {dirty && <span className="pr-badge">Есть изменения</span>}
          </div>
        )}

        <form onSubmit={save} autoComplete="off">
          <fieldset disabled={!resource.ready || !!busy}>
            <div className="pr-form-grid">
              <label className="pr-label">
                Провайдер ИИ
                <select value={fields.provider} onChange={event => changeProvider(event.target.value)}>
                  {AI_PROVIDERS.map(provider => <option key={provider.id} value={provider.id}>{provider.name}</option>)}
                </select>
              </label>
              <label className="pr-label">
                Базовый API-адрес
                <input value={fields.baseUrl} readOnly={fields.provider !== 'custom'} onChange={event => updateConnection({ baseUrl: event.target.value, apiKey: '' })} placeholder="https://provider.example/v1" autoComplete="off" inputMode="url" />
              </label>
            </div>
            {preset?.docs && <a className="pr-ai-docs" href={preset.docs} target="_blank" rel="noreferrer">Инструкция {preset.name}<ExternalLink size={13} aria-hidden="true" /></a>}
            <div className="pr-label">
              <label htmlFor={apiKeyId}>API-ключ провайдера</label>
              <div className="pr-secret">
                <input id={apiKeyId} type={showAPIKey ? 'text' : 'password'} value={fields.apiKey} onChange={event => updateConnection({ apiKey: event.target.value })} placeholder={canReuseAPIKey ? 'Пустое поле сохраняет ключ' : 'Вставьте ключ провайдера'} autoComplete="new-password" spellCheck={false} />
                <button type="button" className="pr-icon-button" aria-label={showAPIKey ? 'Скрыть API-ключ' : 'Показать API-ключ'} onClick={() => setShowAPIKey(value => !value)}>
                  {showAPIKey ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
                </button>
              </div>
            </div>
            {needsOwnAPIKey && <p className="pr-inline-note">Для VPN введите свой API-ключ провайдера. Сейчас используется ключ сервера.</p>}

            <section className="pr-ai-section" aria-label="Подключение через VPN">
              <h3>Маршрут запросов</h3>
              <p className="pr-inline-note">Выбор маршрута применяется только к запросам ИИ.</p>
              <div className="pr-ai-modes" role="group" aria-label="Маршрут запросов ИИ">
                {AI_VPN_MODES.map(mode => (
                  <button key={mode.id} type="button" className="pr-button" aria-pressed={draftRoute === mode.id} onClick={() => updateConnection({ vpnMode: mode.id, ...(mode.id === 'vpn' ? { removeVPNKey: false } : {}) })}>{mode.label}</button>
                ))}
              </div>
              {fields.vpnMode === 'default' && <p className="pr-inline-note">{saved?.serverVPN ? 'Сейчас на сервере настроен прокси для ИИ.' : 'На сервере задано прямое подключение.'}</p>}
              {(fields.vpnMode === 'vpn' || saved?.hasVPNKey || fields.vpnKey) && (
                <div className="pr-ai-vpn-key">
                  <label className="pr-label">
                    Ключ или ссылка VPN
                    <input type="password" value={fields.vpnKey} onChange={event => updateConnection({ vpnKey: event.target.value, removeVPNKey: false })} placeholder={savedVPNKey ? 'Пустое поле сохраняет ключ' : 'Вставьте ссылку или адрес прокси'} autoComplete="new-password" spellCheck={false} />
                  </label>
                  <p className="pr-inline-note">Поддерживаются HTTPS-подписки, VLESS и прокси HTTP(S) / SOCKS5.</p>
                  {saved?.hasVPNKey && (
                    <div className="pr-ai-key-status">
                      <small>{fields.removeVPNKey ? 'Ключ удалится после сохранения' : 'На сервере сохранён ключ VPN'}</small>
                      <button type="button" className="pr-button" onClick={() => updateConnection(fields.removeVPNKey
                        ? { removeVPNKey: false }
                        : { removeVPNKey: true, vpnKey: '' }
                      )}>{fields.removeVPNKey ? 'Отменить удаление' : 'Удалить сохранённый ключ'}</button>
                    </div>
                  )}
                </div>
              )}
            </section>

            <section className="pr-ai-section" aria-label="Модель">
              <div className="pr-ai-model-control">
                <label className="pr-label">
                  ID модели
                  <input value={fields.model} onChange={event => update({ model: event.target.value })} placeholder="Точный ID модели" autoComplete="off" spellCheck={false} />
                </label>
                <button type="button" className="pr-button" onClick={openCatalog}><List size={16} aria-hidden="true" />Выбрать модель</button>
              </div>
              <p className="pr-inline-note">
                {selectedModel?.vision ? 'Выбранная модель поддерживает изображения.' : 'Для распознавания фото выбирайте модель с отметкой «Фото».'}
              </p>
            </section>

            <div className="pr-actions">
              <button type="button" className="pr-button" onClick={check}>{busy === 'test' ? 'Проверяю…' : 'Проверить подключение'}</button>
              <button type="submit" className="pr-primary" disabled={!dirty}><Check size={15} aria-hidden="true" />{busy === 'save' ? 'Сохраняю…' : 'Сохранить подключение'}</button>
            </div>
          </fieldset>
        </form>
        <p className="pr-inline-note">Подключение действует для всех точек компании. Проверка отправляет короткий тестовый запрос и не меняет настройки.</p>
        {feedback && (feedback.ok ? <ProfileSuccess text={feedback.text} /> : <p className="pr-field-error" role="alert">{feedback.text}</p>)}
      </Resource>

      {catalogOpen && (
        <ModelCatalog provider={preset} modelId={fields.model.trim()} catalog={catalog} error={catalogError} busy={busy === 'catalog'}
          query={query} setQuery={setQuery} loadModels={loadModels} onClose={() => setCatalogOpen(false)}
          onPick={model => { update({ model }); setCatalogOpen(false); }} />
      )}
    </Panel>
  );
}
