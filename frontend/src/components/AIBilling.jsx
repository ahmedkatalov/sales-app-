import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { ExternalLink, RefreshCw, Wallet } from 'lucide-react';
import { post, put } from '../api';
import { aiCost, aiProvider, aiSettingsPayload, formatAIAmount } from '../utils/aiSettings';
import useProfileResource from '../utils/useProfileResource';
import { ProfileResource as Resource } from './ProfileUI';

function balanceHint(balance) {
  if (balance.budget != null && balance.budget <= 0) return 'Лимит ключа исчерпан. Проверьте его в кабинете AITUNNEL.';
  if (balance.amount <= 0) return 'На счёте нет средств. Пополните баланс для новых запросов.';
  if (balance.low) return 'Осталось мало средств. Проверьте баланс и лимит ключа.';
  return '';
}

// Mounted per connection revision. A late reply cannot appear under a different key or route.
export function AIBalance({ provider, fields, saved, dataAccountId, automatic, tested }) {
  const [balance, setBalance] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const request = useRef(0);
  const returning = useRef(false);
  const ownKey = !!fields.apiKey.trim() || (saved?.hasOwnAPIKey && saved.baseUrl === provider.baseUrl);
  const supported = !!provider.currency;
  const canCheck = supported && ownKey;

  const refresh = async () => {
    if (!canCheck) return;
    const seq = ++request.current;
    setLoading(true);
    setError('');
    try {
      const payload = aiSettingsPayload(fields, saved, false);
      const result = await post('/settings/ai/balance', payload, { dataAccountId, timeoutMs: 30000 });
      if (seq !== request.current) return;
      if (result?.provider !== provider.id || result.currency !== provider.currency ||
          !Number.isFinite(result.amount) || (result.budget != null && !Number.isFinite(result.budget)) ||
          !Number.isFinite(Date.parse(result.checkedAt))) {
        throw new Error('Провайдер не вернул данные о балансе.');
      }
      setBalance(result);
    } catch (e) {
      if (seq !== request.current) return;
      setBalance(null);
      setError(e.message || 'Не удалось получить баланс.');
    } finally {
      if (seq === request.current) setLoading(false);
    }
  };

  const refreshLatest = useEffectEvent(refresh);
  useEffect(() => {
    const timer = canCheck && (automatic || tested) ? setTimeout(refreshLatest, 0) : null;
    const onReturn = () => {
      if (!returning.current || document.hidden) return;
      returning.current = false;
      refreshLatest();
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      clearTimeout(timer);
      request.current = 0;
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [automatic, canCheck, tested]);

  if (!provider.billingUrl) return null;
  const keyExhausted = balance?.budget != null && balance.budget <= 0 && balance.amount > 0;
  let hint = '';
  if (!supported) hint = 'Баланс и платежи доступны в кабинете провайдера.';
  else if (!ownKey) hint = saved?.hasKey && saved.baseUrl === provider.baseUrl
    ? 'Используется ключ сервера. Для просмотра баланса нужен ключ компании.'
    : 'Вставьте ключ и проверьте баланс без запроса к модели.';
  else if (!balance && !loading && !error) hint = 'Баланс можно проверить до сохранения без запроса к модели.';
  else if (balance && provider.id === 'openrouter') hint = 'Показаны оплаченные кредиты без грантов.';
  return (
    <section className="pr-ai-balance" aria-label="Баланс и оплата">
      <div aria-live="polite">
        <h3><Wallet size={16} aria-hidden="true" />{supported ? 'Баланс' : 'Оплата'} · {provider.name}
          {balance?.demo && <span className="pr-badge">Демо</span>}
        </h3>
        {balance && <>
          <div className="pr-ai-amount">{formatAIAmount(balance.amount, balance.currency)}</div>
          {balance.budget != null && <span>Остаток по ключу · {formatAIAmount(balance.budget, balance.currency)}</span>}
          {!!balanceHint(balance) && <p className="pr-ai-warning">{balanceHint(balance)}</p>}
        </>}
        {loading ? <span>Проверяю баланс…</span> : balance && (
          <span>Обновлено в {new Date(balance.checkedAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}</span>
        )}
        {hint && <span>{hint}</span>}
        {error && <p className="pr-field-error" role="alert">{error}</p>}
      </div>
      <div className="pr-actions">
        {canCheck && <button className="pr-button" type="button" disabled={loading} onClick={refresh}>
          <RefreshCw size={14} className={loading ? 'pr-spin' : ''} aria-hidden="true" />{balance ? 'Обновить' : 'Проверить баланс'}
        </button>}
        <a className="pr-button" href={keyExhausted ? provider.keysUrl : provider.billingUrl} target="_blank" rel="noopener noreferrer"
          onClick={() => { returning.current = canCheck; }}>
          {keyExhausted ? 'Лимит ключа' : supported ? 'Пополнить' : 'Открыть кабинет'}<ExternalLink size={14} aria-hidden="true" />
        </a>
      </div>
    </section>
  );
}

function LimitForm({ initial, dataAccountId }) {
  const [values, setValues] = useState(initial);
  const [saved, setSaved] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const dirty = values !== saved;
  const submit = async event => {
    event.preventDefault();
    if (busy || !dirty) return;
    setBusy(true);
    const draft = { dailyRub: Number(values.dailyRub), monthlyRub: Number(values.monthlyRub) };
    try {
      const response = await put('/settings/ai/limits', draft, { dataAccountId });
      if (response?.dailyRub !== draft.dailyRub || response.monthlyRub !== draft.monthlyRub) {
        throw new Error('Не удалось подтвердить сохранение лимитов.');
      }
      setSaved(response);
      setValues(response);
      setFeedback({ ok: true, text: 'Лимиты компании сохранены.' });
    } catch (error) {
      setFeedback({ ok: false, text: error.message || 'Не удалось сохранить лимиты.' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="pr-ai-section">
      <summary>Лимиты AITUNNEL <span>{saved.dailyRub ? saved.dailyRub + ' ₽ в день' : 'Без дневного лимита'} · {saved.monthlyRub ? saved.monthlyRub + ' ₽ в месяц' : 'Без месячного лимита'}</span></summary>
      <p className="pr-inline-note">Учитываем подтверждённые расходы по ключам компании в Okvion по московскому времени. При достижении лимита новые запросы остановятся. Уже отправленные запросы могут превысить лимит. Ноль отключает ограничение.</p>
      <form className="pr-ai-limit-form" onSubmit={submit}>
        {[['dailyRub', 'В день, ₽'], ['monthlyRub', 'В месяц, ₽']].map(([key, title]) =>
          <label key={key} className="pr-label">{title}
            <input type="number" inputMode="numeric" min="0" max="10000000" step="1" required disabled={busy} value={values[key]}
              onChange={event => { setValues({ ...values, [key]: event.target.value }); setFeedback(null); }} />
          </label>
        )}
        <button type="submit" className="pr-button" disabled={!dirty || busy}>{busy ? 'Сохраняю…' : 'Сохранить лимиты'}</button>
      </form>
      {feedback && <p className={feedback.ok ? 'pr-inline-note' : 'pr-field-error'} role="status">{feedback.text}</p>}
    </details>
  );
}

export function AILimits({ dataAccountId }) {
  const limits = useProfileResource('/settings/ai/limits', dataAccountId, true, false);
  return <Resource resource={limits}>{limits.ready && <LimitForm initial={limits.data} dataAccountId={dataAccountId} />}</Resource>;
}

const number = n => n.toLocaleString('ru-RU');

function UsageBreakdown({ rows, byDate = false }) {
  return (
    <details className="pr-ai-breakdown">
      <summary>{byDate ? 'По дням' : 'По моделям'}</summary>
      {rows.map(item =>
        <div className="pr-ai-row" key={byDate ? item.date : item.provider + '/' + item.model}>
          <div>
            <strong>{byDate ? item.date.split('-').reverse().join('.') : item.model}</strong>
            <small>{!byDate && (aiProvider(item.provider)?.name || 'Свой API') + ' · '}Запросы {number(item.calls)} · Токены {number(item.totalTokens)}</small>
          </div>
          <div><strong>{aiCost(item)}</strong>{item.pricedCalls < item.calls && <small>Цена известна для {item.pricedCalls} из {item.calls}</small>}</div>
        </div>
      )}
    </details>
  );
}

export function AIUsage({ dataAccountId }) {
  const usage = useProfileResource('/settings/ai/usage', dataAccountId, true, false);
  const data = usage.data;
  return (
    <section className="pr-ai-section pr-ai-usage" aria-label="Расходы на ИИ">
      <div className="pr-ai-line">
        <h3>Расходы компании{data && ' · ' + new Date(data.date + 'T12:00:00').toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' })}</h3>
        <button className="pr-icon-button" type="button" aria-label="Обновить расходы" onClick={usage.reload} disabled={usage.loading}>
          <RefreshCw size={15} className={usage.loading ? 'pr-spin' : ''} aria-hidden="true" />
        </button>
      </div>
      <Resource resource={usage}>
        {data && (data.total.calls ? <>
          <dl className="pr-ai-stats">
            <div><dt>Сегодня</dt><dd>{aiCost(data.today)}</dd></div>
            <div><dt>За месяц</dt><dd>{aiCost(data.total)}</dd></div>
            <div><dt>Запросы</dt><dd>{number(data.total.calls)}</dd></div>
            <div><dt>Токены</dt><dd>{number(data.total.totalTokens)}</dd></div>
          </dl>
          <p className="pr-inline-note">По ключам компании в Okvion, включая проверки модели. Время московское. {data.total.pricedCalls < data.total.calls && 'Цена известна для ' + data.total.pricedCalls + ' из ' + data.total.calls + ' запросов. Прочерк означает, что данных о цене нет.'}</p>
          <UsageBreakdown rows={data.models} />
          <UsageBreakdown rows={[...data.days].reverse()} byDate />
        </> : <p className="pr-inline-note">В этом месяце ещё нет учтённых запросов. Здесь появятся обращения из Okvion по ключам компании и суммы, которые сообщил провайдер.</p>)}
      </Resource>
    </section>
  );
}
