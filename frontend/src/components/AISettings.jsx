import Select from './Select';
import { useEffect, useId, useRef, useState } from 'react';
import { Bot, Check, ExternalLink, Eye, EyeOff, Image, List, RefreshCw, Search } from 'lucide-react';
import { post, put } from '../api';
import useProfileResource from '../utils/useProfileResource';
import { AI_PROVIDERS, AI_VPN_MODES, aiDraft, aiProvider, aiSettingsPayload, formatAIAmount } from '../utils/aiSettings';
import Modal from './Modal';
import { ProfilePanel as Panel, ProfileResource as Resource, ProfileSuccess } from './ProfileUI';
import { AIBalance, AILimits, AIUsage } from './AIBilling';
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

function Price({ model }) {
  if (!Number.isFinite(model?.inputRub) || !Number.isFinite(model?.outputRub)) return null;
  return <small className="pr-ai-price">{model.tiered ? 'Базовый тариф · ' : ''}Вход {formatAIAmount(model.inputRub, 'RUB')} · Выход {formatAIAmount(model.outputRub, 'RUB')} за 1 млн токенов</small>;
}

function ModelCatalog({ provider, modelId, catalog, error, busy, query, setQuery, loadModels, onPick, onClose }) {
  const [photosOnly, setPhotosOnly] = useState(false);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const [sort, setSort] = useState('name');
  const matches = catalog?.models.filter(model =>
    (!photosOnly || model.vision) && `${model.name || ''} ${model.id}`.toLocaleLowerCase().includes(normalizedQuery)
  ) ?? [];
  if (sort === 'price') matches.sort((a, b) => (a.inputRub ?? Infinity) - (b.inputRub ?? Infinity));
  if (sort === 'context') matches.sort((a, b) => (b.contextLength || 0) - (a.contextLength || 0));

  return (
    <div className="pr-modal-scope">
      <Modal title="Выбрать модель" section={provider?.baseUrl ? `Каталог ${provider.name}` : undefined} legacyLight={false} wide onClose={onClose}>
        <div className="pr-ai-catalog">
          <div className="pr-ai-catalog-tools">
            <label className="pr-search">
              <Search size={16} aria-hidden="true" />
              <input type="search" aria-label="Поиск модели в каталоге" value={query} onChange={event => setQuery(event.target.value)} placeholder="Название или ID" />
            </label>
            <button type="button" className="pr-icon-button" aria-label="Обновить каталог" onClick={loadModels} disabled={busy}>
              <RefreshCw size={15} className={busy ? 'pr-spin' : ''} aria-hidden="true" />
            </button>
          </div>
          <div className="pr-ai-catalog-info">
            <Select aria-label="Сортировка моделей" value={sort} onChange={event => setSort(event.target.value)}>
              <option value="name">По названию</option>
              {catalog?.models.some(model => Number.isFinite(model.inputRub)) && <option value="price">По цене входных токенов</option>}
              <option value="context">Больше контекста</option>
            </Select>
            <label className="pr-ai-photo-filter">
              <input type="checkbox" checked={photosOnly} onChange={event => setPhotosOnly(event.target.checked)} />
              Только с поддержкой фото
            </label>
            {catalog && <span>{matches.length} из {catalog.total}</span>}
          </div>

          {error && <p className="pr-field-error" role="alert">{error}</p>}
          {busy && !catalog && <p className="pr-inline-note" role="status">Получаю список моделей…</p>}
          {matches.length > 0 && (
            <div className="pr-ai-models" aria-label="Модели провайдера">
              {matches.map(model => (
                <button key={model.id} type="button" disabled={busy} aria-label={`Выбрать модель ${model.id}`} aria-pressed={modelId === model.id} onClick={() => onPick(model.id)}>
                  <span><strong>{model.name || model.id}</strong><code>{model.id}</code><Price model={model} /></span>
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
            <p className="pr-inline-note">Совпадений нет. Измените поиск или снимите фильтр фото.</p>
          )}
          <p className="pr-inline-note">Если модели нет в списке, введите её ID вручную. {catalog?.models.some(model => model.tiered) && 'Для длинных запросов базовый тариф может меняться.'}</p>
        </div>
      </Modal>
    </div>
  );
}

export default function AISettings({ dataAccountId }) {
  const resource = useProfileResource('/settings/ai', dataAccountId, true, false);
  const [draft, setDraft] = useState(null);
  const [revision, setRevision] = useState(0);
  const [tested, setTested] = useState(false);
  const [usageRevision, setUsageRevision] = useState(0);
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
  const savedDraft = aiDraft(saved || {});
  const fields = draft || savedDraft;
  const preset = aiProvider(fields.provider);
  const current = aiProvider(saved?.provider) || aiProvider('custom');
  const dirty = !!fields.apiKey || !!fields.vpnKey || fields.removeVPNKey ||
    fields.baseUrl !== savedDraft?.baseUrl || fields.model !== savedDraft?.model || fields.vpnMode !== savedDraft?.vpnMode;
  const sameEndpoint = fields.baseUrl.replace(/\/+$/, '') === saved?.baseUrl.replace(/\/+$/, '');
  const savedVPNKey = !!saved?.hasVPNKey && !fields.removeVPNKey;
  const draftRoute = fields.removeVPNKey && fields.vpnMode === 'vpn' ? 'direct' : fields.vpnMode;
  const canReuseAPIKey = sameEndpoint && saved?.hasKey && (draftRoute !== 'vpn' || saved.hasOwnAPIKey !== false);
  const needsOwnAPIKey = draftRoute === 'vpn' && sameEndpoint && saved?.hasKey && saved.hasOwnAPIKey === false;
  const selectedModel = catalog?.models.find(model => model.id === fields.model.trim());

  const update = changes => {
    setDraft({ ...fields, ...changes });
    setFeedback(null);
  };

  const updateConnection = changes => {
    update(changes);
    setRevision(n => n + 1);
    setTested(false);
    setCatalog(null);
    setCatalogError('');
  };

  const changeProvider = id => {
    if (fields.provider === id) return;
    const provider = id === savedDraft.provider ? savedDraft : aiProvider(id);
    updateConnection({ provider: id, baseUrl: provider.baseUrl, model: provider.model, apiKey: '' });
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

  const loadModels = () => run('catalog', async () => {
    setCatalogError('');
    const payload = aiSettingsPayload(fields, saved, false, true);
    const result = await post('/settings/ai/models', payload, { dataAccountId, timeoutMs: 35000 });
    if (!Array.isArray(result?.models) || result.models.some(model => typeof model?.id !== 'string' || !model.id)) {
      throw new Error('Не удалось прочитать каталог.');
    }
    if (!mounted.current) return;
    setCatalog({ models: result.models, total: result.models.length });
  });

  const reset = () => {
    setDraft(null);
    setRevision(n => n + 1);
    setTested(false);
    setFeedback(null);
    setCatalog(null);
    setCatalogError('');
    setQuery('');
    setShowAPIKey(false);
  };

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
      reset();
      setFeedback({ ok: true, text: 'Настройки сохранены. Новые запросы ИИ будут использовать выбранную модель и маршрут.' });
      await resource.reload();
    });
  };

  const check = () => run('test', async () => {
    const payload = aiSettingsPayload(fields, saved);
    const result = await post('/settings/ai/test', payload, { dataAccountId, timeoutMs: 35000 });
    if (!mounted.current) return;
    if (result?.ok) {
      setTested(true);
      setRevision(n => n + 1);
      setUsageRevision(n => n + 1);
    }
    setFeedback(result?.ok
      ? { ok: true, text: `${result.model || fields.model} отвечает${result.latencyMs ? ` за ${result.latencyMs} мс` : ''}. Маршрут «${routeLabel(payload.vpnMode, saved?.serverVPN)}».${dirty ? ' Сохраните настройки, чтобы применить изменения.' : ''}` }
      : { ok: false, text: redactError(result?.error || 'Модель не ответила.', fields) });
  });

  return (
    <Panel title="ИИ и модели" icon={Bot} className="pr-ai-settings" desc="Одно подключение для помощника и распознавания документов во всех точках компании."
      action={dirty && <button className="pr-ai-link" type="button" disabled={!!busy} onClick={reset}>Отменить изменения</button>}>
      <Resource resource={resource}>
        {current.retired ? (
          <p className="pr-ai-warning" role="status">OdiRouter прекратил работу. Сохранена модель {saved?.model}. Для перехода выберите другой сервис и вставьте его ключ.</p>
        ) : saved?.hasKey && (
          <div className="pr-ai-current">
            <span>Сейчас используется</span>
            <strong>{current.name} · {saved.model}</strong>
            <span>{routeLabel(saved.vpnMode, saved.serverVPN)} · {saved.hasOwnAPIKey ? saved.keyMasked : 'Ключ сервера'}</span>
          </div>
        )}
        <form onSubmit={save} autoComplete="off">
          <fieldset disabled={!resource.ready || !!busy}>
            <div className="pr-ai-connection">
              <fieldset className="pr-ai-provider-field">
                <legend>Провайдер</legend>
                <div className="pr-ai-providers">
                  {AI_PROVIDERS.filter(item => !item.retired).map(item =>
                    <button key={item.id} type="button" aria-pressed={fields.provider === item.id} onClick={() => changeProvider(item.id)}>
                      <strong>{item.name}{fields.provider === item.id && <Check size={15} aria-hidden="true" />}</strong>
                      <span>{item.detail}</span>
                    </button>
                  )}
                </div>
              </fieldset>
              {!preset.retired && <div className="pr-ai-fields">
                {preset.id === 'custom' && (
                  <label className="pr-label">
                    Базовый адрес API, совместимого с OpenAI
                    <input value={fields.baseUrl} onChange={event => updateConnection({ baseUrl: event.target.value, apiKey: '' })} placeholder="https://provider.example/v1" autoComplete="off" inputMode="url" />
                  </label>
                )}
                <div className="pr-label">
                  <div className="pr-ai-line">
                    <label htmlFor={apiKeyId}>API-ключ {preset.id !== 'custom' && preset.name}</label>
                    {preset.keysUrl && <a className="pr-ai-link" href={preset.keysUrl} target="_blank" rel="noopener noreferrer">Получить ключ<ExternalLink size={13} aria-hidden="true" /></a>}
                  </div>
                  <div className="pr-secret">
                    <input id={apiKeyId} type={showAPIKey ? 'text' : 'password'} value={fields.apiKey} onChange={event => updateConnection({ apiKey: event.target.value })} placeholder={canReuseAPIKey ? saved?.keyMasked || 'Ключ сервера' : preset.placeholder || 'Вставьте ключ'} autoComplete="new-password" spellCheck={false} />
                    <button type="button" className="pr-icon-button" aria-label={showAPIKey ? 'Скрыть API-ключ' : 'Показать API-ключ'} onClick={() => setShowAPIKey(value => !value)}>
                      {showAPIKey ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
                    </button>
                  </div>
                </div>
                {canReuseAPIKey && !needsOwnAPIKey && <p className="pr-inline-note">Чтобы заменить ключ, вставьте новый.</p>}
                {needsOwnAPIKey && <p className="pr-inline-note">Для VPN введите свой API-ключ провайдера. Сейчас используется ключ сервера.</p>}

                <div className="pr-ai-model-control">
                  <label className="pr-label">
                    ID модели
                    <input value={fields.model} onChange={event => update({ model: event.target.value })} placeholder="Точный ID модели" autoComplete="off" spellCheck={false} />
                  </label>
                  <button type="button" className="pr-button" onClick={openCatalog}><List size={16} aria-hidden="true" />Выбрать модель</button>
                </div>
                <p className="pr-inline-note">{selectedModel?.vision ? 'Модель поддерживает изображения.' : 'Для распознавания чеков нужна модель с поддержкой фото.'}</p>
                <Price model={selectedModel} />
              </div>}
              {resource.ready && !preset.retired && <AIBalance key={revision} provider={preset} fields={fields} saved={saved} dataAccountId={dataAccountId}
                automatic={sameEndpoint && !fields.apiKey && !fields.vpnKey && !fields.removeVPNKey && draftRoute === saved.vpnMode}
                tested={tested} />}
            </div>
            {!preset.retired && <>
              <details className="pr-ai-section">
                <summary>Подключение и VPN <span>{routeLabel(draftRoute, saved?.serverVPN)}</span></summary>
                <div className="pr-ai-line">
                  <code>{fields.baseUrl}</code>
                  {preset.docs && <a className="pr-ai-link" href={preset.docs} target="_blank" rel="noopener noreferrer">Документация<ExternalLink size={13} aria-hidden="true" /></a>}
                </div>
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
              </details>
              <div className="pr-ai-save">
                <p className="pr-inline-note">Проверка отправит короткий запрос. Провайдер может списать плату по тарифу модели.</p>
                <div className="pr-actions">
                  <button type="button" className="pr-button" onClick={check}>{busy === 'test' ? 'Проверяю…' : 'Проверить модель'}</button>
                  <button type="submit" className="pr-primary" disabled={!dirty}><Check size={15} aria-hidden="true" />{busy === 'save' ? 'Сохраняю…' : 'Сохранить'}</button>
                </div>
              </div>
            </>}
          </fieldset>
        </form>
        {feedback && (feedback.ok ? <ProfileSuccess text={feedback.text} /> : <p className="pr-field-error" role="alert">{feedback.text}</p>)}
        {(preset.id === 'aitunnel' || current.id === 'aitunnel') && <AILimits dataAccountId={dataAccountId} />}
        <AIUsage key={usageRevision} dataAccountId={dataAccountId} />
      </Resource>

      {catalogOpen && (
        <ModelCatalog provider={preset} modelId={fields.model.trim()} catalog={catalog} error={catalogError} busy={busy === 'catalog'}
          query={query} setQuery={setQuery} loadModels={loadModels} onClose={() => setCatalogOpen(false)}
          onPick={model => { update({ model }); setCatalogOpen(false); }} />
      )}
    </Panel>
  );
}
