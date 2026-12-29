import { useEffect, useId, useRef, useState } from 'react';
import { PlugZap, Printer, ReceiptText } from 'lucide-react';
import { post, put } from '../api';
import { receiptAppearance } from '../utils/receiptAppearance';
import ReceiptDesign from './ReceiptDesign';
import { ProfilePanel as Panel, ProfileResource as Resource, ProfileSuccess } from './ProfileUI';
import './ReceiptSettings.css';

const receiptModes = [
  {
    value: 'print',
    title: 'Подтверждение покупки',
    description: 'Печать вручную или автоматически после оплаты. Выберите принтер и включите автопечать на нужной кассе.',
    icon: Printer,
  },
  {
    value: 'webhook',
    title: 'Программа для ККТ',
    description: 'После оплаты Okvion отправляет данные покупки в программу, которая формирует чек через ККТ.',
    icon: PlugZap,
  },
];

function receiptDraft(settings = {}) {
  return {
    enabled: settings.enabled === true,
    mode: settings.mode === 'webhook' ? 'webhook' : 'print',
    ...receiptAppearance(settings),
    shopName: settings.shopNameAuto ? '' : settings.shopName || '',
    endpoint: settings.endpoint || '',
    token: '',
    removeToken: false,
  };
}

function checkEndpoint(endpoint) {
  let url;
  try { url = new URL(endpoint); } catch { throw new Error('Укажите HTTPS-адрес программы выдачи чеков.'); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || /[?#]/.test(endpoint)) {
    throw new Error('Укажите HTTPS-адрес без логина, пароля, параметров и фрагмента.');
  }
}

function receiptPayload(fields, test) {
  const { enabled, mode, removeToken } = fields;
  const endpoint = fields.endpoint.trim();
  const token = fields.token.trim();
  if (mode === 'webhook' && (test || enabled || endpoint)) checkEndpoint(endpoint);
  return {
    enabled, mode, ...receiptAppearance(fields), endpoint,
    ...(token ? { token } : {}),
    ...(removeToken ? { removeToken: true } : {}),
  };
}

export default function ReceiptSettings({ dataAccountId, resource, pointName }) {
  const controlId = useId();
  const saved = resource.data;
  const [fields, setFields] = useState(receiptDraft);
  const [busy, setBusy] = useState('');
  const [feedback, setFeedback] = useState(null);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { if (saved) setFields(receiptDraft(saved)); }, [saved]);

  const baseline = receiptDraft(saved || undefined);
  const sameEndpoint = fields.endpoint.trim() === baseline.endpoint;
  const reuseToken = saved?.hasToken && sameEndpoint && !fields.removeToken;
  const dirty = fields.enabled !== baseline.enabled || fields.mode !== baseline.mode ||
    fields.shopFont !== baseline.shopFont || fields.shopSize !== baseline.shopSize || fields.showBrand !== baseline.showBrand ||
    fields.shopName.trim() !== baseline.shopName || !sameEndpoint || !!fields.token.trim() || fields.removeToken;
  const enableChanged = fields.enabled !== baseline.enabled;
  const enabledText = enableChanged
    ? fields.enabled ? 'Включится после сохранения' : 'Выключится после сохранения'
    : fields.enabled ? 'Выдача включена' : 'Выдача выключена';
  const update = changes => {
    setFields(previous => ({ ...previous, ...changes }));
    setFeedback(null);
  };
  const submit = async action => {
    if (!resource.ready || busyRef.current) return;
    busyRef.current = true;
    setBusy(action);
    setFeedback(null);
    const test = action === 'test';
    try {
      const payload = receiptPayload(fields, test);
      if (test) {
        const result = await post('/settings/receipts/test', payload, { dataAccountId, timeoutMs: 20000 });
        if (!result?.ok) throw new Error(result?.error || 'Программа выдачи чеков не подтвердила тест.');
        if (mounted.current) setFeedback({ ok: true, text: 'Тестовое событие принято.' });
      } else {
        const result = await put('/settings/receipts', payload, { dataAccountId });
        const settings = result?.settings ?? result;
        if (!result?.ok && typeof settings?.enabled !== 'boolean') throw new Error('Сервер не подтвердил сохранение.');
        if (!mounted.current) return;
        setFields(previous => ({ ...previous, token: '', removeToken: false }));
        setFeedback({ ok: true, text: 'Настройки выдачи чеков сохранены.' });
        await resource.reload();
      }
    } catch (error) {
      const message = error?.message || 'Не удалось сохранить настройки выдачи чеков.';
      const secret = fields.token.trim();
      if (mounted.current) setFeedback({ ok: false, text: secret ? message.replaceAll(secret, '[скрыто]') : message });
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy('');
    }
  };

  return (
    <Panel title="Выдача чеков в точке" icon={ReceiptText} className="pr-receipts-panel" desc="Настройка действует на всех кассах этой точки.">
      <Resource resource={resource}>
        <form autoComplete="off" onSubmit={event => { event.preventDefault(); submit('save'); }}>
          <fieldset className="receipt-settings-fields" disabled={!resource.ready || !!busy}>
            <label className="receipt-settings-toggle">
              <span>
                <strong>Выдавать чек после оплаты</strong>
                <small id={`${controlId}-status`}>{enabledText}</small>
              </span>
              <input type="checkbox" role="switch" aria-label="Включить выдачу чеков" aria-describedby={`${controlId}-status`} checked={fields.enabled}
                onChange={event => update({ enabled: event.target.checked })} />
            </label>
            <fieldset className="receipt-settings-method">
              <legend>Способ выдачи</legend>
              <div className="receipt-settings-options">
                {receiptModes.map(({ value, title, description, icon: Icon }) => (
                  <label key={value} className="receipt-settings-option">
                    <span className="receipt-settings-option-heading">
                      <Icon size={18} aria-hidden="true" />
                      <strong>{title}</strong>
                      <input type="radio" name="receipt-mode" value={value} checked={fields.mode === value}
                        aria-label={title} aria-describedby={`${controlId}-${value}`} onChange={() => update(value === 'print'
                          ? { mode: value, endpoint: baseline.endpoint, token: '', removeToken: false }
                          : { mode: value })} />
                    </span>
                    <small id={`${controlId}-${value}`}>{description}</small>
                  </label>
                ))}
              </div>
            </fieldset>
            <ReceiptDesign fields={fields} update={update} pointName={pointName} />

            {fields.mode === 'webhook' && (
              <section className="receipt-settings-gateway" aria-label="Подключение программы для ККТ">
                <h3>Подключение программы для ККТ</h3>
                <div className="pr-form-grid">
                  <label className="pr-label">
                    HTTPS-адрес программы
                    <input type="text" inputMode="url" autoComplete="off" spellCheck={false} value={fields.endpoint}
                      onChange={event => update({ endpoint: event.target.value, token: '', removeToken: false })}
                      placeholder="https://bridge.example/receipts" />
                  </label>
                  <label className="pr-label">
                    Токен доступа (если нужен)
                    <input type="password" autoComplete="new-password" spellCheck={false} value={fields.token} onChange={event => update({ token: event.target.value, removeToken: false })} placeholder={reuseToken ? 'Пустое поле сохраняет токен' : 'Введите токен сервиса'} />
                  </label>
                </div>
                {saved?.hasToken && (
                  <div className="pr-receipts-token">
                    <span>{fields.removeToken ? 'Токен удалится после сохранения' : sameEndpoint ? 'Токен сохранён' : 'Сохранённый токен относится к прежнему адресу'}</span>
                    {sameEndpoint && <button type="button" className="pr-button" onClick={() => update({ removeToken: !fields.removeToken, token: '' })}>{fields.removeToken ? 'Отменить удаление' : 'Удалить сохранённый токен'}</button>}
                  </div>
                )}
                <p className="pr-inline-note">Проверка отправляет тестовое событие <code>receipt.test</code> с указанными параметрами.</p>
              </section>
            )}

            <div className="pr-actions">
              {fields.mode === 'webhook' && <button type="button" className="pr-button" onClick={() => submit('test')} disabled={!fields.endpoint.trim()}><PlugZap size={15} aria-hidden="true" />{busy === 'test' ? 'Проверяю…' : 'Проверить передачу'}</button>}
              <button type="submit" className="pr-primary" disabled={!dirty}>{busy === 'save' ? 'Сохраняю…' : 'Сохранить настройки'}</button>
            </div>
          </fieldset>
        </form>
        {feedback && (feedback.ok ? <ProfileSuccess text={feedback.text} /> : <p className="pr-field-error" role="alert">{feedback.text}</p>)}
      </Resource>
    </Panel>
  );
}
