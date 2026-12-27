import { useLayoutEffect, useRef, useState } from "react";
import { ArrowRight, Clock3, LockKeyhole, LogOut, RefreshCw, Search, Store, Users, X } from "lucide-react";
import BrandMark from "./BrandMark";
import "./CashierStart.css";

export default function CashierStart({ pointName, login, roster, onChoose, onLogout, onClose, busy, children }) {
  const panel = useRef(null);
  const [query, setQuery] = useState("");
  const { items, resetTime, loading, error, refresh } = roster;
  const password = Boolean(children);
  useLayoutEffect(() => {
    const dialog = panel.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  useLayoutEffect(() => {
    panel.current.querySelector(password ? 'input[type="password"]' : ".cashier-person")?.focus({ preventScroll: true });
  }, [password, loading]);

  const list = items.filter(item => item.name.toLocaleLowerCase("ru").includes(query.trim().toLocaleLowerCase("ru")));
  return (
    <dialog ref={panel} className="cashier-start" aria-labelledby="cashier-heading"
      onKeyDown={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); if (!password) onClose?.(); }}>
      <div className="cashier-screen">
        <header className="cashier-bar">
          <div className="cashier-brand"><BrandMark size={30} />Okvion Sales</div>
          {onClose ? <button type="button" className="cashier-secondary" disabled={busy} onClick={onClose}><X size={17} />Закрыть</button>
            : <button type="button" className="cashier-secondary" onClick={onLogout}><LogOut size={16} />Выйти</button>}
        </header>
        <main className="cashier-content">
          <div className="cashier-location"><Store size={17} /><strong>{pointName}</strong><span>·</span>{login}</div>
          <h1 id="cashier-heading">{password ? "Пароль кассира" : "Кто за кассой?"}</h1>
          {password ? <div className="cashier-unlock shell-dialog">{children}</div> : <>
            <p>Выберите своё имя. Оно появится в чеках и отчёте о продажах.</p>
            {loading ? <div role="status" className="cashier-empty"><RefreshCw className="animate-spin" size={20} />Загружаем кассы…</div>
              : error || !items.length ? (
                <div className="cashier-empty" role="status">
                  <Users size={24} />
                  <strong>{error || "Нет доступных касс"}</strong>
                  {!error && <span>Владелец может добавить кассиров в настройках этого логина. Затем обновите список.</span>}
                </div>
              ) : <>
                {items.length > 6 && <label className="cashier-search"><Search size={18} /><input type="search" value={query} onChange={event => setQuery(event.target.value)} aria-label="Поиск кассира" placeholder="Найти кассира" /></label>}
                <div className="cashier-list">
                  {list.map(person => <button key={person.id} type="button" onClick={() => onChoose(person.id)} className="cashier-person">
                    <span className="cashier-initial" aria-hidden="true">{person.name.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join("").toUpperCase()}</span>
                    <strong>{person.displayName || person.name}</strong>
                    {person.hasPassword ? <LockKeyhole size={18} aria-label="Требуется пароль" /> : <ArrowRight size={19} aria-hidden="true" />}
                  </button>)}
                </div>
                {!list.length && <p role="status">Такого имени нет. Проверьте написание.</p>}
              </>}
            <footer className="cashier-footer">
              <span><Clock3 size={15} />Повторный выбор каждый день в {resetTime}</span>
              <button type="button" className="cashier-secondary" disabled={loading} onClick={() => { setQuery(""); refresh(); }}><RefreshCw size={15} />Обновить</button>
            </footer>
          </>}
        </main>
      </div>
    </dialog>
  );
}
