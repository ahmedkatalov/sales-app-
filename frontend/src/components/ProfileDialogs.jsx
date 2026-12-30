import Select from './Select';
import { useRef, useState } from 'react';
import { Check, LockKeyhole, Plus, ShieldCheck, Trash2, UserRound } from 'lucide-react';
import { del, post, put } from '../api';
import { DEFAULT_WORKER_PAGES } from '../utils/profile';
import useProfileResource from '../utils/useProfileResource';
import { ProfileDialog as Dialog, ProfileResource as Resource, ProfileSuccess } from './ProfileUI';

const TITLES = { workspace: 'Новая точка', account: 'Новый логин', employee: 'Новая касса', assignment: 'Доступ к кассе', card: 'Новая карта', access: 'Доступ к точке', permissions: 'Права на страницы', verify: 'Выбор кассира', delete: 'Подтвердите удаление', rotate: 'Перевыпустить ключ', logout: 'Выйти из аккаунта' };
export function ProfileEditDialog({ dialog, onClose, onSubmit, workspaces, users, workspaceId, isOwner, pages }) {
  const [form, setForm] = useState({ name: '', owner: '', username: '', password: '', workspaceId: String(workspaceId || ''), userId: dialog.kind === 'assignment' ? String(dialog.target.userId || 0) : '', role: dialog.kind === 'access' ? 'branch_admin' : 'worker', pages: dialog.pages || [] });
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const set = (key, value) => setForm(f => ({ ...f, [key]: value }));
  const kind = dialog.kind, destructive = kind === 'delete' || kind === 'rotate';
  const submit = async e => { e.preventDefault(); if (saving.current) return; saving.current = true; setBusy(true); setError(''); try { await onSubmit(form); } catch (err) { setError(err.message || 'Не удалось сохранить изменения.'); } finally { saving.current = false; setBusy(false); } };
  return <Dialog title={TITLES[kind] || 'Настройки'} onClose={onClose} busy={busy} error={error} wide={kind === 'permissions'}><form onSubmit={submit}><fieldset disabled={busy}>
    {dialog.target && <div className="pr-dialog-target"><span className="pr-avatar"><UserRound size={20} /></span><div><strong>{dialog.target.name || dialog.target.username || dialog.target.workspaceName}</strong><p>{dialog.target.workspaceName || dialog.target.owner || ''}</p></div></div>}
    {['workspace', 'employee', 'card'].includes(kind) && <label className="pr-label">{kind === 'workspace' ? 'Название точки' : kind === 'employee' ? 'Имя кассира' : 'Название карты или банка'}<input required value={form.name} maxLength={100} onChange={e => set('name', e.target.value)} placeholder={kind === 'workspace' ? 'Например, Noor Coffee · Парк' : kind === 'employee' ? 'Имя сотрудника' : 'Название для учёта переводов'} /></label>}
    {['employee', 'assignment'].includes(kind) && <>
      <label className="pr-label">Кому доступна касса
        <Select value={form.userId || '0'} onChange={event => set('userId', event.target.value)}>
          <option value="0">Всем работникам точки</option>
          {dialog.accounts.map(user => <option key={user.id} value={user.id}>Только логину {user.username}</option>)}
          {!!dialog.target?.userId && !dialog.accounts.some(user => user.id === dialog.target.userId) && (
            <option value={dialog.target.userId} disabled>Логин недоступен</option>
          )}
        </Select>
      </label>
      {kind === 'assignment' && <p className="pr-inline-note">Изменится список касс при входе. Пробитые чеки останутся за тем же сотрудником.</p>}
    </>}
    {kind === 'card' && <label className="pr-label">Владелец · необязательно<input value={form.owner} maxLength={100} onChange={e => set('owner', e.target.value)} placeholder="Имя владельца карты" /></label>}
    {kind === 'account' && <>
      {isOwner && <label className="pr-label">Точка
        <Select required value={form.workspaceId} onChange={event => set('workspaceId', event.target.value)}>
          <option value="">Выберите точку</option>
          {workspaces.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
        </Select>
      </label>}
      <label className="pr-label">Роль
        <Select value={form.role} onChange={event => set('role', event.target.value)}>
          <option value="worker">Кассир</option>
          <option value="branch_admin">Администратор точки</option>
        </Select>
      </label>
      <p className="pr-inline-note">{form.role === 'branch_admin'
        ? 'Администратор получит полный доступ к выбранной точке.'
        : 'Один логин для всей смены. Имена сотрудников добавьте в разделе «Кассы».'}</p>
      <label className="pr-label">Логин
        <input required value={form.username} onChange={event => set('username', event.target.value)} maxLength={120} autoComplete="off" placeholder="Уникальный логин" />
      </label>
    </>}
    {['account', 'employee', 'verify'].includes(kind) && <label className="pr-label">{kind === 'employee' ? 'Пароль кассира · необязательно' : kind === 'verify' ? 'Пароль кассира' : 'Пароль для входа'}<input type="password" value={form.password} required={kind !== 'employee'} onChange={e => set('password', e.target.value)} autoComplete={kind === 'verify' ? 'current-password' : 'new-password'} placeholder={kind === 'employee' ? 'Без пароля' : 'Введите пароль'} /></label>}
    {kind === 'employee' && <p className="pr-inline-note">Имя появится в чеках и отчётах. Если задать пароль, он потребуется при выборе кассира.</p>}
    {kind === 'access' && <><label className="pr-label">Пользователь<Select required value={form.userId} onChange={e => set('userId', e.target.value)}><option value="">Выберите логин</option>{users.map(u => <option key={u.id} value={u.id}>{u.username} · {u.workspaceName}</option>)}</Select></label><label className="pr-label">Точка доступа<Select required value={form.workspaceId} onChange={e => set('workspaceId', e.target.value)}><option value="">Выберите точку</option>{workspaces.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}</Select></label><label className="pr-label">Роль в этой точке<Select value={form.role} onChange={e => set('role', e.target.value)}><option value="branch_admin">Администратор точки</option><option value="worker">Кассир</option></Select></label><p className="pr-inline-note">Если доступ уже существует, его роль будет обновлена.</p></>}
    {kind === 'permissions' && <><p className="pr-inline-note">Права для логина «{dialog.target.username}» в его основной точке. Администраторы видят все страницы своей точки.</p><label className="pr-permission-all"><input type="checkbox" checked={form.pages.includes('*')} onChange={e => set('pages', e.target.checked ? ['*'] : pages.map(p => p.path))} /><ShieldCheck size={18} />Полный доступ к страницам</label><div className="pr-permission-grid">{pages.map(p => <label key={p.path} className="pr-permission-option"><input type="checkbox" checked={form.pages.includes('*') || form.pages.includes(p.path)} onChange={e => { const current = form.pages.includes('*') ? pages.map(x => x.path) : form.pages; set('pages', e.target.checked ? [...new Set([...current, p.path])] : current.filter(x => x !== p.path)); }} /><p.icon size={17} /><span>{p.label}</span></label>)}</div><div className="pr-actions"><button type="button" className="pr-button" onClick={() => set('pages', pages.map(p => p.path))}>Выбрать все</button><button type="button" className="pr-button" onClick={() => set('pages', [...DEFAULT_WORKER_PAGES])}>По умолчанию</button></div></>}
    {kind === 'delete' && <p className="pr-dialog-copy">{dialog.description}</p>}
    {kind === 'rotate' && <p className="pr-dialog-copy">Старый ключ перестанет принимать заказы. После перевыпуска укажите новый ключ в настройках сайта меню этой точки.</p>}
    {kind === 'logout' && <p className="pr-dialog-copy">Вы завершите сеанс на этом устройстве. Для продолжения работы потребуется войти снова.</p>}
    <footer className="pr-dialog-footer"><button type="button" className="pr-button" onClick={onClose}>Отмена</button><button type="submit" className={destructive ? 'pr-danger' : 'pr-primary'}>{busy ? 'Выполняю…' : kind === 'delete' ? 'Удалить' : kind === 'rotate' ? 'Перевыпустить' : kind === 'verify' ? 'Выбрать кассира' : kind === 'logout' ? 'Выйти' : 'Сохранить'}</button></footer>
  </fieldset></form></Dialog>;
}

export function ProfileManagedProfiles({ account, onClose, onChanged }) {
  const { id: userId, dataAccountId } = account;
  const resource = useProfileResource(`/employees?userId=${userId}`, dataAccountId);
  const [name, setName] = useState(''), [password, setPassword] = useState(''), [deleting, setDeleting] = useState(null);
  const [sharedId, setSharedId] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [success, setSuccess] = useState('');
  const saving = useRef(false);
  const run = async action => {
    if (saving.current) return;
    saving.current = true;
    setBusy(true); setError(''); setSuccess('');
    try {
      const removedId = await action();
      onChanged(dataAccountId, removedId);
      await resource.reload();
    } catch (e) {
      setError(e.message || 'Не удалось изменить кассу.');
    } finally {
      saving.current = false; setBusy(false);
    }
  };
  const create = event => {
    event.preventDefault();
    run(async () => {
      if (!name.trim()) throw new Error('Введите имя кассира.');
      const result = await post('/employees', { name: name.trim(), password: password.trim(), userId }, { dataAccountId });
      if (!result?.id || Number(result.userId) !== Number(userId)) throw new Error('Не удалось подтвердить привязку кассы. Обновите список перед повтором.');
      setSuccess(`Касса «${result.name}» доступна по логину ${account.username}.`);
      setName(''); setPassword('');
    });
  };
  const remove = () => run(async () => {
    await del(`/employees/${deleting.id}`, undefined, { dataAccountId });
    setDeleting(null); setSuccess('Касса удалена.');
    return deleting.id;
  });
  const own = (resource.data || []).filter(employee => Number(employee.userId) === Number(userId));
  const shared = (resource.data || []).filter(employee => !Number(employee.userId));
  const assign = event => {
    event.preventDefault();
    const employee = shared.find(row => String(row.id) === sharedId);
    if (!employee) return;
    run(async () => {
      const result = await put(`/employees/${employee.id}/assignment`, { userId }, { dataAccountId });
      if (!result?.ok || Number(result.userId) !== Number(userId)) throw new Error('Сервер не подтвердил изменение доступа.');
      setSuccess(`Касса «${employee.name}» закреплена за логином ${account.username}.`);
      setSharedId('');
    });
  };
  return (
    <Dialog title={`Кассы · ${account.username}`} wide onClose={onClose} busy={busy} error={error}>
      <div className="pr-dialog-target">
        <span className="pr-avatar"><LockKeyhole size={20} /></span>
        <div><strong>{account.username}</strong><p>{account.workspaceName}</p></div>
      </div>
      <Resource resource={resource}>
        <p className="pr-inline-note">Добавьте по кассе на каждого работника. При входе сотрудники выбирают своё имя, в течение смены могут сменить его вверху кассы.</p>
        <form onSubmit={create}>
          <fieldset disabled={busy || !resource.ready || !!deleting}>
            <div className="pr-form-grid">
              <label className="pr-label">Имя кассира на чеке
                <input value={name} required onChange={e => setName(e.target.value)} maxLength={100} placeholder="Например, Ахмед" autoComplete="off" />
              </label>
              <label className="pr-label">Пароль кассира · необязательно
                <input type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="new-password" placeholder="Без пароля" />
              </label>
            </div>
            <button type="submit" className="pr-primary" disabled={!name.trim()}><Plus size={15} />Добавить кассу</button>
          </fieldset>
        </form>
        {success && <ProfileSuccess text={success} />}
        <div className="pr-managed-list">
          {own.map(employee => (
            <article key={employee.id}>
              <span className="pr-avatar"><UserRound size={18} /></span>
              <div><strong>{employee.name}</strong><p>{employee.hasPassword ? 'С паролем' : 'Без пароля'}</p></div>
              <button type="button" className="pr-icon-button pr-delete" disabled={busy || !resource.ready || !!deleting}
                aria-label={`Удалить кассу «${employee.name}»`} onClick={() => setDeleting(employee)}><Trash2 size={16} /></button>
            </article>
          ))}
        </div>
        {!own.length && <p className="pr-inline-note">К этому логину пока не привязаны кассы.</p>}
        {deleting && <div className="pr-delete-confirm">
          <p>Удалить кассу «{deleting.name}»? Её больше нельзя будет выбрать при продаже.</p>
          <div className="pr-actions">
            <button type="button" className="pr-button" disabled={busy} onClick={() => setDeleting(null)}>Отмена</button>
            <button type="button" className="pr-danger" disabled={busy || !resource.ready} onClick={remove}>Удалить</button>
          </div>
        </div>}
        {!!shared.length && <form className="pr-cashier-shared" onSubmit={assign}>
          <fieldset disabled={busy || !resource.ready || !!deleting}>
            <label className="pr-label">Общие кассы точки
              <Select value={sharedId} onChange={event => setSharedId(event.target.value)} required>
                <option value="">Выберите существующую кассу</option>
                {shared.map(employee => <option key={employee.id} value={employee.id}>{employee.name}</option>)}
              </Select>
            </label>
            <p className="pr-inline-note">Сейчас эти кассы видны всем работникам точки. После привязки выбранная касса будет доступна только работникам с логином «{account.username}».</p>
            <button type="submit" className="pr-button" disabled={!sharedId}>Закрепить за логином</button>
          </fieldset>
        </form>}
      </Resource>
      <footer className="pr-dialog-footer">
        <button type="button" className="pr-button" onClick={onClose} disabled={busy}><Check size={15} />Готово</button>
      </footer>
    </Dialog>
  );
}
