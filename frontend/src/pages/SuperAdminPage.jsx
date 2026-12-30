import { useState, useEffect, useCallback } from "react";
import { AlertCircle, Building2, Check, KeyRound, LoaderCircle, LogOut, Plus, Trash2 } from "lucide-react";
import WorkspaceHeading from "../components/WorkspaceHeading";
import ThemeToggle from "../components/ThemeToggle";
import "./SuperAdminPage.css";

const API = import.meta.env.VITE_API_URL || "/api";

// ---------------------------------------------------------------------------
// Super Admin страница — только для тебя.
// Доступ через /super-admin в браузере.
// Требует SUPER_ADMIN_TOKEN из .env.
// ---------------------------------------------------------------------------

function useSuperApi(token) {
  const headers = {
    "Content-Type": "application/json",
    "X-Super-Token": token,
  };

  const request = async (method, path, body) => {
    const res = await fetch(`${API}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text }; }
    if (!res.ok) throw new Error(data?.error || `Ошибка ${res.status}`);
    return data;
  };

  return {
    getAccounts: () => request("GET", "/super/accounts"),
    createAccount: (body) => request("POST", "/super/accounts", body),
    deleteAccount: (id) => request("DELETE", `/super/accounts/${id}`),
  };
}

export default function SuperAdminPage() {
  const [token, setToken] = useState(() => sessionStorage.getItem("super_token") || "");
  const [tokenInput, setTokenInput] = useState("");
  const [authed, setAuthed] = useState(false);

  const [accounts, setAccounts] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const [form, setForm] = useState({ companyName: "", username: "", password: "" });
  const [creating, setCreating] = useState(false);
  const [showForm, setShowForm] = useState(false);
  // Safe array guards
  const accountList = Array.isArray(accounts) ? accounts : [];

  const api = useSuperApi(token);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const list = await api.getAccounts();
      setAccounts(list || []);
      setAuthed(true);
    } catch (e) {
      setError(e.message);
      if (/Неверный|Unauthorized|403|401/i.test(e.message)) {
        setAuthed(false);
        sessionStorage.removeItem("super_token");
      }
    } finally {
      setLoading(false);
    }
  }, [token]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (token) load();
  }, [token, load]);

  const handleAuth = async (e) => {
    e?.preventDefault?.();
    const t = tokenInput.trim();
    if (!t) return;
    sessionStorage.setItem("super_token", t);
    setToken(t);
  };

  const handleCreate = async (e) => {
    e?.preventDefault?.();
    setError("");
    setSuccess("");

    if (!form.companyName.trim()) return setError("Введите название компании");
    if (!form.username.trim()) return setError("Введите логин владельца");
    if (!form.password.trim()) return setError("Введите пароль владельца");

    setCreating(true);
    try {
      const res = await api.createAccount({
        companyName: form.companyName.trim(),
        username: form.username.trim(),
        password: form.password.trim(),
      });
      setSuccess(`Компания «${res.companyName}» создана. Логин: ${res.username}`);
      setForm({ companyName: "", username: "", password: "" });
      setShowForm(false);
      await load();
    } catch (e) {
      setError(e.message);
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async (acc) => {
    if (!confirm(`Удалить компанию «${acc.name}»?\n\nБудут удалены ВСЕ данные: пользователи, продажи, склад, расходы. Это необратимо!`)) return;
    setError("");
    setSuccess("");
    try {
      await api.deleteAccount(acc.id);
      setSuccess(`Компания «${acc.name}» удалена`);
      await load();
    } catch (e) {
      setError(e.message);
    }
  };

  if (!authed) {
    return (
      <div className="sa-page sa-access">
        <section className="sa-panel">
          <WorkspaceHeading icon={KeyRound} title="Управление компаниями" actions={<ThemeToggle />} />
          {error && <p className="sa-feedback is-error" role="alert"><AlertCircle size={18} aria-hidden="true" />{error}</p>}
          <form className="sa-form" onSubmit={handleAuth}>
            <label htmlFor="super-admin-key">Ключ доступа</label>
            <input id="super-admin-key" type="password" value={tokenInput} autoComplete="off" onChange={(event) => setTokenInput(event.target.value)} />
            <button type="submit" className="workspace-primary" disabled={loading || !tokenInput.trim()}>{loading ? "Проверяем…" : "Войти"}</button>
          </form>
        </section>
      </div>
    );
  }

  return (
    <div className="sa-page">
      <main className="sa-content">
        <WorkspaceHeading icon={Building2} title="Компании"
          actions={<>
            <button type="button" className="workspace-primary" onClick={() => { setShowForm(true); setError(""); setSuccess(""); }} disabled={showForm}>
              <Plus size={17} aria-hidden="true" />Создать компанию
            </button>
            <ThemeToggle />
            <button type="button" className="sa-button sa-logout" aria-label="Выйти" title="Выйти" onClick={() => { sessionStorage.removeItem("super_token"); setAuthed(false); setToken(""); }}>
              <LogOut size={17} aria-hidden="true" /><span>Выйти</span>
            </button>
          </>}
        />
        {error && <p className="sa-feedback is-error" role="alert"><AlertCircle size={18} aria-hidden="true" />{error}</p>}
        {success && <p className="sa-feedback" role="status"><Check size={18} aria-hidden="true" />{success}</p>}

        {showForm && (
          <form className="sa-panel sa-create" onSubmit={handleCreate}>
            <h2>Новая компания</h2>
            <fieldset className="sa-fields" disabled={creating}>
              <label>Название компании<input value={form.companyName} onChange={event => setForm(p => ({ ...p, companyName: event.target.value }))} autoFocus /></label>
              <label>Логин владельца<input value={form.username} onChange={event => setForm(p => ({ ...p, username: event.target.value }))} autoComplete="off" /></label>
              <label>Пароль владельца<input value={form.password} onChange={event => setForm(p => ({ ...p, password: event.target.value }))} type="password" autoComplete="new-password" /></label>
            </fieldset>
            <div className="sa-actions">
              <button type="button" className="sa-button" disabled={creating} onClick={() => { setShowForm(false); setForm({ companyName: "", username: "", password: "" }); }}>
                Отмена
              </button>
              <button type="submit" className="workspace-primary" disabled={creating}>{creating ? "Создаём…" : "Создать"}</button>
            </div>
          </form>
        )}

        {loading ? (
          <p className="sa-panel sa-state" role="status"><LoaderCircle size={19} className="animate-spin" aria-hidden="true" />Загружаем компании…</p>
        ) : !accountList.length ? (
          <section className="sa-panel sa-state"><Building2 size={22} aria-hidden="true" /><h2>Компаний пока нет</h2></section>
        ) : (
          <section className="sa-list" aria-label="Компании">
            {accountList.map(acc => (
              <article className="sa-record" key={acc.id}>
                <span className="sa-record-icon"><Building2 size={21} aria-hidden="true" /></span>
                <div className="sa-record-name"><h2>{acc.name}</h2><p>№{acc.id}{acc.createdAt && ` · ${new Date(acc.createdAt).toLocaleDateString("ru-RU")}`}</p></div>
                <span className="sa-record-count">Владельцев: {acc.userCount}</span>
                <button type="button" className="sa-button sa-delete" onClick={() => handleDelete(acc)} aria-label={`Удалить компанию «${acc.name}»`}><Trash2 size={16} aria-hidden="true" /><span>Удалить</span></button>
              </article>
            ))}
          </section>
        )}
      </main>
    </div>
  );
}
