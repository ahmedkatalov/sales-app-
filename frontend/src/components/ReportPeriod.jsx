import Select from "./Select";
import { useId, useRef, useState } from "react";
import { CalendarDays, ChevronDown, RotateCcw } from "lucide-react";
import "./ReportUI.css";

function compactRange({ from, to }, label) {
  if (!from || !to || from.length !== 10 || from.slice(0, 7) !== to.slice(0, 7) || from > to) return label;
  const month = new Date(to + "T12:00:00").toLocaleDateString("ru-RU", { month: "short" });
  const days = from === to ? Number(to.slice(-2)) : `${Number(from.slice(-2))}–${Number(to.slice(-2))}`;
  return `${days} ${month} ${to.slice(0, 4)}`;
}

// В журнале расходов даты применяются сразу, в отчётах — по кнопке.
// Общая строка сохраняет один способ выбора периода на обоих экранах.
export function ReportPeriodRow({
  subject, presets, selected, period, label, caption, id, toggle, disabled, open, onOpen, onChoose,
}) {
  return (
    <div className="report-period-row">
      <div className="report-presets" role="group" aria-label={`Быстрый выбор периода ${subject}`}>
        {presets.map(preset => (
          <button type="button" key={preset.id} disabled={disabled} aria-pressed={preset.id === selected} onClick={() => onChoose(preset)}>
            {preset.label}
          </button>
        ))}
      </div>
      <Select className="report-presets-select" aria-label={`Быстрый выбор периода ${subject}`}
        disabled={disabled} value={selected || "custom"}
        onChange={event => {
          const preset = presets.find(p => p.id === event.target.value);
          if (preset) onChoose(preset);
          else onOpen(true);
        }}>
        {presets.map(preset => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
        <option value="custom">Свой период</option>
      </Select>
      <button type="button" className="report-range" ref={toggle} disabled={disabled} aria-expanded={open} aria-controls={id}
        aria-label={`Свой период. ${label}`} title="Свой период" onClick={() => onOpen(!open)}>
        <CalendarDays size={16} />
        <span className="report-full-date">{label}{caption && <small>{caption}</small>}</span>
        <span className="report-compact-date">{compactRange(period, label)}</span>
        <ChevronDown size={15} />
      </button>
    </div>
  );
}

export default function ReportPeriod({
  subject, presets, period, selected, label, caption, monthly, onChoose, validate,
  children, onReset,
}) {
  const id = useId();
  const toggle = useRef(null);
  const [draft, setDraft] = useState(null);
  const error = draft && validate(draft);
  const active = presets.find(p => p.from === period.from && p.to === period.to && (!selected || selected === p.id));

  function choose(next) {
    setDraft(null);
    onChoose(next);
  }
  function toggleDates(open) {
    setDraft(open ? { from: period.from, to: period.to } : null);
  }
  function update(field, value) {
    setDraft(old => ({ ...old, [field]: value }));
  }
  return (
    <section className="report-period" aria-label={`Период ${subject}`}>
      <ReportPeriodRow subject={subject} presets={presets} period={period} selected={active?.id}
        label={label} caption={caption} id={id} toggle={toggle}
        open={!!draft} onOpen={toggleDates} onChoose={choose} />
      {draft && (
        <form className="report-custom" id={id} onSubmit={event => {
          event.preventDefault();
          if (!error) { choose(draft); toggle.current?.focus(); }
        }} onKeyDown={event => {
          if (event.key === "Escape") { setDraft(null); toggle.current?.focus(); }
        }}>
          {["from", "to"].map(field => (
            <label key={field}>
              {field === "from" ? monthly ? "С месяца" : "С даты" : monthly ? "По месяц" : "По дату"}
              <input type={monthly ? "month" : "date"}
                aria-label={`${field === "from" ? "Начало" : "Конец"} периода ${subject}`}
                value={draft[field]} onInput={event => update(field, event.currentTarget.value)}
                onChange={event => update(field, event.target.value)} />
            </label>
          ))}
          <button type="submit" className="workspace-primary" disabled={!!error}>Применить</button>
          {error && <p role="alert">{error}</p>}
        </form>
      )}
      {children && <div className="report-scope">
        {children}
        {onReset && <button type="button" onClick={() => { setDraft(null); onReset(); }} aria-label="Сбросить фильтры аналитики" title="Сбросить фильтры"><RotateCcw size={16} /><span>Сбросить</span></button>}
      </div>}
    </section>
  );
}
