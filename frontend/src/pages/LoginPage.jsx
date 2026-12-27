import { useEffect, useRef, useState } from 'react';
import { AlertCircle, ArrowLeft, ArrowRight, Check, Eye, EyeOff, LoaderCircle, LockKeyhole, UserRound } from 'lucide-react';
import { post } from '../api';
import EntryLayout from '../components/EntryLayout';
import { authErrorMessage, otpDigits, otpPendingStore, otpSecondsLeft, validOtpPending } from '../utils/auth';

export default function LoginPage({ onAuth, request = post, pendingStore = otpPendingStore, themeControl }) {
  const [initialPending] = useState(() => validOtpPending(pendingStore.read()));
  const [step, setStep] = useState(initialPending ? 'otp' : 'credentials');
  const [username, setUsername] = useState(initialPending?.username || '');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [maskedEmail, setMaskedEmail] = useState(initialPending?.maskedEmail || '');
  const [sentAt, setSentAt] = useState(initialPending?.sentAt || 0);
  const [now, setNow] = useState(Date.now);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState({});
  const [busy, setBusy] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const codeRef = useRef(null), usernameRef = useRef(null), passwordRef = useRef(null);
  const inFlight = useRef(false), mounted = useRef(true);
  const secondsLeft = otpSecondsLeft(sentAt, now);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (step !== 'otp') return;
    setNow(Date.now());
    const interval = setInterval(() => setNow(Date.now()), 1000);
    const onVisible = () => setNow(Date.now());
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(interval); document.removeEventListener('visibilitychange', onVisible); };
  }, [step, sentAt]);
  useEffect(() => {
    if (step === 'otp') codeRef.current?.focus();
    else if (username) passwordRef.current?.focus();
  // Focus on the new step only, without stealing focus during typing.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  const sendCode = async event => {
    event?.preventDefault();
    if (inFlight.current) return;
    const login = username.trim(), secret = password.trim();
    const errors = {};
    if (!login) errors.username = 'Введите логин или email.';
    if (!secret) errors.password = 'Введите пароль.';
    setError(''); setFieldErrors(errors);
    if (Object.keys(errors).length) { (errors.username ? usernameRef : passwordRef).current?.focus(); return; }
    inFlight.current = true; setBusy(true);
    try {
      const result = await request('/auth/login-otp/request', { username: login, password: secret });
      if (!mounted.current) return;
      const pending = { username: login, maskedEmail: result?.maskedEmail || '', sentAt: Date.now() };
      pendingStore.save(pending);
      setMaskedEmail(pending.maskedEmail); setSentAt(pending.sentAt); setNow(Date.now());
      setCode(''); setStep('otp'); codeRef.current?.focus();
    } catch (e) { if (mounted.current) setError(authErrorMessage(e)); }
    finally { inFlight.current = false; if (mounted.current) setBusy(false); }
  };

  const confirmCode = async event => {
    event.preventDefault();
    if (inFlight.current || !/^\d{6}$/.test(code)) return;
    inFlight.current = true; setBusy(true); setError('');
    try {
      const user = await request('/auth/login-otp/confirm', { username: username.trim(), code });
      if (!mounted.current) return;
      if (!user?.accountId) throw new Error('Не получены данные аккаунта. Попробуйте подтвердить вход ещё раз.');
      pendingStore.clear();
      onAuth(user);
    } catch (e) {
      if (mounted.current) { setError(authErrorMessage(e, true)); setCode(''); codeRef.current?.focus(); }
    } finally { inFlight.current = false; if (mounted.current) setBusy(false); }
  };

  const resendCode = () => {
    if (inFlight.current || otpSecondsLeft(sentAt) > 0) return;
    if (!password.trim()) {
      setStep('credentials'); setError('Введите пароль ещё раз, чтобы отправить новый код.');
      return;
    }
    sendCode();
  };

  const changeCredentials = () => {
    if (inFlight.current) return;
    pendingStore.clear(); setStep('credentials'); setCode(''); setError(''); setFieldErrors({});
  };

  return <EntryLayout themeControl={themeControl}>
    <section className="entry-signin-panel" aria-labelledby="entry-title">
      <ol className="entry-progress" aria-label="Этапы входа" role="list">
        <li aria-current={step === 'credentials' ? 'step' : undefined}>
          <span aria-hidden="true">{step === 'otp' ? <Check size={16} /> : 1}</span>
          {step === 'otp' && <span className="sr-only">Пройдено. </span>}Данные входа
        </li>
        <li aria-current={step === 'otp' ? 'step' : undefined}>
          <span aria-hidden="true">2</span>Код из письма
        </li>
      </ol>
      <h1 id="entry-title">{step === 'otp' ? 'Проверьте почту' : 'Вход в аккаунт'}</h1>
      <p className="entry-copy" id="entry-instructions" aria-live="polite">{step === 'otp' ? <>Отправили код на <strong>{maskedEmail || 'ваш email'}</strong>. Введите шесть цифр из письма.</> : 'После проверки пароля отправим код на почту.'}</p>
      {error && <div className="entry-feedback" role="alert"><AlertCircle size={18} /><span>{error}</span></div>}
      {step === 'credentials' ? <form className="entry-form" onSubmit={sendCode} aria-busy={busy} noValidate>
        <div className="entry-field">
          <label htmlFor="entry-username" className="entry-code-label">Логин или email</label>
          <div className="entry-control">
            <UserRound size={19} aria-hidden="true" />
            <input ref={usernameRef} id="entry-username" className="entry-input" name="username" autoComplete="username" autoCapitalize="none" spellCheck={false} placeholder="Ваш логин" value={username} readOnly={busy} aria-invalid={!!fieldErrors.username} aria-describedby={fieldErrors.username ? 'entry-login-error' : undefined} onChange={e => { setUsername(e.target.value); setFieldErrors(p => ({ ...p, username: '' })); setError(''); }} />
          </div>
          {fieldErrors.username && <small id="entry-login-error" className="entry-field-error">{fieldErrors.username}</small>}
        </div>
        <div className="entry-field">
          <label htmlFor="entry-password" className="entry-code-label">Пароль</label>
          <div className="entry-control entry-password">
            <LockKeyhole size={19} aria-hidden="true" />
            <input ref={passwordRef} id="entry-password" className="entry-input" name="password" type={showPassword ? 'text' : 'password'} autoComplete="current-password" placeholder="Введите пароль" value={password} readOnly={busy} aria-invalid={!!fieldErrors.password} aria-describedby={fieldErrors.password ? 'entry-password-error' : undefined} onChange={e => { setPassword(e.target.value); setFieldErrors(p => ({ ...p, password: '' })); setError(''); }} />
            <button type="button" aria-label={showPassword ? 'Скрыть пароль' : 'Показать пароль'} aria-pressed={showPassword} onClick={() => setShowPassword(v => !v)}>{showPassword ? <EyeOff size={19} /> : <Eye size={19} />}</button>
          </div>
          {fieldErrors.password && <small id="entry-password-error" className="entry-field-error">{fieldErrors.password}</small>}
        </div>
        <button className="entry-primary" type="submit" disabled={busy}>{busy && <LoaderCircle size={18} className="entry-spin" />}<span>{busy ? 'Отправляем код…' : 'Получить код'}</span>{!busy && <ArrowRight size={18} />}</button>
      </form> : <form className="entry-form" onSubmit={confirmCode} aria-busy={busy} noValidate>
        <label htmlFor="entry-code" className="entry-code-label">Код из письма</label>
        <input ref={codeRef} id="entry-code" className="entry-input entry-code-input" name="code" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} placeholder="000000" value={code} readOnly={busy} aria-describedby="entry-instructions entry-code-help" aria-invalid={!!error} onChange={e => { setCode(otpDigits(e.target.value)); setError(''); }} onPaste={e => { if (busy) return; e.preventDefault(); setCode(otpDigits(e.clipboardData.getData('text'))); setError(''); }} />
        <p id="entry-code-help" className="entry-code-help">Код действует 10 минут. Можно вставить его целиком.</p>
        <button className="entry-primary" type="submit" disabled={code.length !== 6 || busy}>{busy && <LoaderCircle size={18} className="entry-spin" />}<span>{busy ? 'Проверяем код…' : 'Подтвердить вход'}</span>{!busy && <ArrowRight size={18} />}</button>
        <div className="entry-resend">{secondsLeft > 0 ? <span>Новый код через {secondsLeft} сек.</span> : <button type="button" className="entry-text-button" onClick={resendCode} disabled={busy}>Отправить код ещё раз</button>}</div>
        <button type="button" className="entry-text-button entry-back" disabled={busy} onClick={changeCredentials}><ArrowLeft size={15} />Изменить данные входа</button>
      </form>}
      {import.meta.env.MODE === 'android' && step === 'credentials' && !busy && (
        <a className="entry-secondary w-full mt-3" href="https://demo.okvionsales.ru/">Открыть демо-кассу</a>
      )}
      <div className="entry-help"><strong>{step === 'otp' ? 'Письмо не пришло?' : 'Нужен доступ?'}</strong>{step === 'otp' ? 'Проверьте папку «Спам» и почту, привязанную к логину.' : 'Обратитесь к владельцу аккаунта.'}</div>
    </section>
  </EntryLayout>;
}
