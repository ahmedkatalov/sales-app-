import Select from './Select';
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Clock, Copy, Eye, EyeOff, RefreshCw, ShoppingBag, UserRound } from 'lucide-react';
import { post, put } from '../api';
import { businessDayExample, businessDayForm, businessDayPayload, confirmBusinessDay, pointTimeLabel } from '../utils/profile';
import useProfileResource from '../utils/useProfileResource';
import { ProfilePanel as Panel, ProfileResource as Resource, ProfileSuccess } from './ProfileUI';
import './ProfileSettings.css';

const exampleHours = { mode: 'daily', opensAt: '08:00', closesAt: '01:00', start: '07:00' };

function BusinessDayForm({ settings, busy, onSave, onEdit }) {
  const [draft, setDraft] = useState(null);
  const saved = businessDayForm(settings);
  const form = draft ?? saved;
  const { mode, start, opensAt, closesAt } = form;
  const payload = businessDayPayload(form);
  const changed = payload && Object.keys(payload).some(key => settings[key] !== payload[key]);
  const example = businessDayExample(form);
  const edit = changes => { setDraft(changes ? { ...form, ...changes } : null); onEdit(); };

  return <form onSubmit={event => {
    event.preventDefault();
    if (changed) onSave(payload, () => setDraft(null));
  }}>
    <fieldset disabled={!!busy}>
      <div className="pr-hours-columns">
        <div>
          <label className="pr-label">Режим работы
            <Select value={mode} onChange={event => edit({ mode: event.target.value })}>
              <option value="none">Без графика</option>
              <option value="daily">Каждый день</option>
              <option value="always">Круглосуточно</option>
            </Select>
          </label>
          {mode === 'daily' && <div className="pr-hours-pair">
            <label className="pr-label">Открытие
              <input type="time" required step={60} value={opensAt} onChange={event => edit({ opensAt: event.target.value })} />
            </label>
            <label className="pr-label">Закрытие
              <input type="time" required step={60} value={closesAt} onChange={event => edit({ closesAt: event.target.value })} />
            </label>
          </div>}
          {mode === 'none' && <p className="pr-inline-note">Можно задать только время сброса. Для часов открытия и закрытия выберите «Каждый день».</p>}
          {(mode === 'always' || (mode === 'daily' && opensAt && opensAt === closesAt)) &&
            <p className="pr-inline-note">Точка работает круглосуточно. Время сброса разделит продажи по дням.</p>}
          {example?.overnight && <p className="pr-inline-note">Закрытие в {closesAt} следующего дня.</p>}
        </div>
        <div>
          <label className="pr-label">Сброс кассового дня
            <input type="time" required step={60} value={start} onChange={event => edit({ start: event.target.value })} />
          </label>
          {example && <>
            <p className="pr-inline-note">В {start} смена закроется автоматически без пересчёта. Чеки перейдут во «Вчера». Для первой продажи нового дня кассиру нужно указать, сколько наличных в кассе. При смене сотрудника повторный ввод не нужен.</p>
            <table className="pr-hours-example" aria-label="Пример учёта чеков">
              <thead><tr><th scope="col">Пример чека</th><th scope="col">Дата в отчёте</th></tr></thead>
              <tbody>
                <tr><td>{start === '00:00' ? '10 мая' : '11 мая'} · {example.before}</td><td>10 мая</td></tr>
                <tr><td>11 мая · {start}</td><td>11 мая</td></tr>
              </tbody>
            </table>
          </>}
        </div>
      </div>
      <div aria-live="polite">
        {example?.lateTime && <p className="pr-hours-late">Если задержитесь на час после закрытия, чек от 11 мая в <strong>{example.lateTime}</strong> попадёт в отчёт за <strong>{example.lateDay}</strong>.</p>}
        {example?.warning && <p className="pr-hours-warning"><AlertTriangle size={17} aria-hidden="true" />{example.warning}</p>}
        {example && start !== saved.start && <p className="pr-inline-note">В отчётах по чекам новая граница применяется и к прошлым продажам. Время на самих чеках не изменится.</p>}
      </div>
      <div className="pr-hours-actions">
        <button type="button" className="pr-button" onClick={() => edit(exampleHours)}
          disabled={Object.keys(exampleHours).every(key => form[key] === exampleHours[key])}>
          Подставить 08:00–01:00, сброс в 07:00
        </button>
        <div>
          {draft && <button type="button" className="pr-button" onClick={() => edit(null)}>Отменить</button>}
          <button type="submit" className="pr-primary" disabled={!changed}>
            {busy === 'day' ? 'Сохраняю…' : 'Сохранить график и сброс'}
          </button>
        </div>
      </div>
    </fieldset>
  </form>;
}

export default function ProfileSettings({ dataAccountId, preview, onRotate }) {
  const business = useProfileResource('/settings/business-day', dataAccountId, true, false);
  const cashier = useProfileResource('/settings/cashier', dataAccountId, true, false);
  const [resetDraft, setResetDraft] = useState(null);
  const resetTime = resetDraft ?? cashier.data?.resetTime ?? '';
  const intake = useProfileResource('/online-orders/key', dataAccountId, true, false);
  const zone = pointTimeLabel(business.data?.utcOffsetMinutes);
  const [busy, setBusy] = useState('');
  const busyRef = useRef(false), mounted = useRef(true);
  const [feedback, setFeedback] = useState(null);
  const [showKey, setShowKey] = useState(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const perform = async (key, task) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(key); setFeedback(null);
    try { await task(); } catch (e) { if (mounted.current) setFeedback({ key, error: e.message || 'Не удалось сохранить настройки.' }); }
    finally { busyRef.current = false; if (mounted.current) setBusy(''); }
  };
  const responseOk = result => { if (!result?.ok) throw new Error('Сервер не подтвердил сохранение.'); };
  const message = key => feedback?.key === key && (feedback.error ? <p className="pr-field-error" role="alert">{feedback.error}</p> : <ProfileSuccess text={feedback.text} />);
  const rotate = () => onRotate(async () => { const result = await post('/online-orders/key/rotate', {}, { dataAccountId }); if (!result?.key) throw new Error('Новый ключ не получен.'); return intake.reload(); });
  const saveBusiness = (payload, clearDraft) => perform('day', async () => {
    const result = confirmBusinessDay(await put('/settings/business-day', payload, { dataAccountId }), payload);
    if (!preview) window.dispatchEvent(new CustomEvent('sales-business-day-change', { detail: { point: dataAccountId, settings: result } }));
    if (!mounted.current) return;
    setFeedback({ key: 'day', text: 'График и время сброса сохранены. Время выбора кассы не изменилось.' });
    if (await business.reload()) clearDraft();
  });
  const saveReset = event => {
    event.preventDefault();
    perform('cashier', async () => {
      const result = await put('/settings/cashier', { resetTime }, { dataAccountId });
      responseOk(result);
      if (result.resetTime !== resetTime) throw new Error('Проверьте время, которое сохранилось на сервере.');
      if (!preview) window.dispatchEvent(new Event('sales-cashiers-change'));
      if (!mounted.current) return;
      setFeedback({ key: 'cashier', text: `Сотрудники будут выбирать кассу каждый день в ${resetTime}.` });
      if (await cashier.reload()) setResetDraft(null);
    });
  };
  return <div className="pr-settings-grid">
    <Panel className="pr-hours" title="График работы и кассовый день" icon={Clock}
      desc="После окончания работы можно продолжать продажи до сброса кассового дня."
      action={<span className="pr-badge">{zone}</span>}>
      <Resource resource={business}>
        <BusinessDayForm settings={business.data} busy={busy || !business.ready}
          onSave={saveBusiness} onEdit={() => setFeedback(null)} />
        {message('day')}
      </Resource>
    </Panel>
    <Panel title="Ежедневный выбор кассы" icon={UserRound} desc="Работники выбирают своё имя перед продажей.">
      <Resource resource={cashier}>
        <form onSubmit={saveReset}>
          <fieldset disabled={!cashier.ready || !!busy}>
            <label className="pr-label">{zone}
              <input type="time" required step={60} value={resetTime} onChange={event => { setResetDraft(event.target.value); setFeedback(null); }} />
            </label>
            <div className="pr-day-example">
              <Clock size={19} aria-hidden="true" />
              <div>
                <strong>{resetTime ? `Каждый день в ${resetTime}` : 'Выберите время'}</strong>
                <p>Приложение попросит выбрать кассира. Время закрытия смены настраивается отдельно в поле «Сброс кассового дня».</p>
              </div>
            </div>
            <button type="submit" className="pr-primary" disabled={!resetTime || resetTime === cashier.data?.resetTime}>
              {busy === 'cashier' ? 'Сохраняю…' : 'Сохранить время'}
            </button>
          </fieldset>
        </form>
        {message('cashier')}
      </Resource>
    </Panel>
    <Panel title="Заказы с сайта" icon={ShoppingBag} desc="Ключ связывает сайт меню с заказами в кассе этой точки."><Resource resource={intake}><label className="pr-label">Ключ приёма заказов<div className="pr-secret"><input type={showKey ? 'text' : 'password'} aria-label="Ключ приёма заказов" readOnly value={intake.data?.key || ''} /><button type="button" className="pr-icon-button" aria-label={showKey ? 'Скрыть ключ' : 'Показать ключ'} onClick={() => setShowKey(v => !v)}>{showKey ? <EyeOff size={16} /> : <Eye size={16} />}</button></div></label><p className="pr-inline-note">Храните ключ в настройках сайта меню. Он даёт возможность отправлять заказы в эту точку.</p><div className="pr-actions"><button type="button" className="pr-button" disabled={!intake.ready || !!busy} onClick={() => perform('intake', async () => { await navigator.clipboard.writeText(intake.data.key); if (mounted.current) setFeedback({ key: 'intake', text: 'Ключ скопирован.' }); })}><Copy size={15} />Скопировать</button><button type="button" className="pr-button" disabled={!intake.ready || !!busy} onClick={rotate}><RefreshCw size={15} />Перевыпустить</button></div>{message('intake')}<div className="pr-endpoint"><span>Адрес для приёма заказов</span><code>https://okvionsales.ru/api/public/orders</code></div></Resource></Panel>
  </div>;
}
