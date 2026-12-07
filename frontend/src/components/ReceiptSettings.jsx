import { useEffect, useRef, useState } from 'react';
import { PlugZap, Printer, ReceiptText } from 'lucide-react';
import { post, put } from '../api';
import useProfileResource from '../utils/useProfileResource';
import { ProfilePanel as Panel, ProfileResource as Resource, ProfileSuccess } from './ProfileUI';

function receiptDraft(settings = {}) {
  return {
    enabled: settings.enabled === true,
    mode: settings.mode === 'webhook' ? 'webhook' : 'print',
    shopName: settings.shopName || '',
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
  const shopName = fields.shopName.trim();
  const endpoint = fields.endpoint.trim();
  const token = fields.token.trim();
  if (mode === 'webhook' && (test || enabled || endpoint)) checkEndpoint(endpoint);
  return {
    enabled, mode, shopName, endpoint,
    ...(token ? { token } : {}),
    ...(removeToken ? { removeToken: true } : {}),
  };
}

export default function ReceiptSettings({ dataAccountId }) {
  const resource = useProfileResource('/settings/receipts', dataAccountId, true, false);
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
    fields.shopName.trim() !== baseline.shopName || !sameEndpoint || !!fields.token.trim() || fields.removeToken;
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
    <Panel title="Выдача чеков" icon={ReceiptText} className="pr-receipts-panel" desc="Выберите, как касса оформляет покупку после оплаты в этой точке.">
      <Resource resource={resource}>
        <form autoComplete="off" onSubmit={event => { event.preventDefault(); submit('save'); }}>
          <fieldset disabled={!resource.ready || !!busy}>
            <label className="pr-receipts-enable">
              <input type="checkbox" role="switch" checked={fields.enabled} onChange={event => update({ enabled: event.target.checked })} />
              <span>Включить выдачу чеков</span>
            </label>
            <div className="pr-form-grid">
              <label className="pr-label">
                Способ выдачи
                <select value={fields.mode} onChange={event => update(event.target.value === 'print'
                  ? { mode: 'print', endpoint: baseline.endpoint, token: '' }
                  : { mode: 'webhook' }
                )}>
                  <option value="print">Печать / PDF</option>
                  <option value="webhook">Программа выдачи чеков</option>
                </select>
              </label>
              <label className="pr-label">
                Название на чеке
                <input value={fields.shopName} onChange={event => update({ shopName: event.target.value })} placeholder="Название точки" />
              </label>
            </div>

            {fields.mode === 'print' ? (
              <div className="pr-day-example">
                <Printer size={19} aria-hidden="true" />
                <div>
                  <strong>Подтверждение покупки</strong>
                  <p>После оплаты откроется подтверждение. Печатайте через подключённый Bluetooth-принтер или меню печати телефона.</p>
                </div>
              </div>
            ) : (
              <>
                <p className="pr-inline-note">Отправляем данные после оплаты. Укажите HTTPS-адрес программы, которая принимает события в JSON.</p>
                <div className="pr-form-grid">
                  <label className="pr-label">
                    Адрес программы
                    <input type="text" inputMode="url" autoComplete="off" spellCheck={false} value={fields.endpoint} onChange={event => update({ endpoint: event.target.value, token: '' })} placeholder="https://bridge.example/receipts" />
                  </label>
                  <label className="pr-label">
                    Токен доступа (если нужен)
                    <input type="password" autoComplete="new-password" spellCheck={false} value={fields.token} onChange={event => update({ token: event.target.value, removeToken: false })} placeholder={reuseToken ? 'Пустое поле сохраняет токен' : 'Введите токен сервиса'} />
                  </label>
                </div>
                {saved?.hasToken && (
                  <div className="pr-receipts-token">
                    <span>{fields.removeToken ? 'Токен удалится после сохранения' : sameEndpoint ? 'Токен сохранён' : 'Для нового адреса укажите его токен'}</span>
                    {sameEndpoint && <button type="button" className="pr-button" onClick={() => update({ removeToken: !fields.removeToken, token: '' })}>{fields.removeToken ? 'Отменить удаление' : 'Удалить сохранённый токен'}</button>}
                  </div>
                )}
                <p className="pr-inline-note">Проверка отправит событие receipt.test без покупки и сохранения настроек.</p>
              </>
            )}

            <div className="pr-actions">
              {fields.mode === 'webhook' && <button type="button" className="pr-button" onClick={() => submit('test')} disabled={!fields.endpoint.trim()}><PlugZap size={15} aria-hidden="true" />{busy === 'test' ? 'Проверяю…' : 'Проверить подключение'}</button>}
              <button type="submit" className="pr-primary" disabled={!dirty}>{busy === 'save' ? 'Сохраняю…' : 'Сохранить настройки'}</button>
            </div>
          </fieldset>
        </form>
        {feedback && (feedback.ok ? <ProfileSuccess text={feedback.text} /> : <p className="pr-field-error" role="alert">{feedback.text}</p>)}
      </Resource>
    </Panel>
  );
}
