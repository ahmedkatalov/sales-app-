import { useId, useRef, useState } from "react";
import { CalendarDays, ChevronDown } from "lucide-react";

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
  function toggleDates() {
    setDraft(draft ? null : { from: period.from, to: period.to });
  }
  function update(field, value) {
    setDraft(old => ({ ...old, [field]: value }));
  }
  return (
    <section className="report-period" aria-label={`Период ${subject}`}>
      <div className="report-period-row">
        <div className="report-presets" role="group" aria-label={`Быстрый выбор периода ${subject}`}>
          {presets.map(preset => (
            <button type="button" key={preset.id} aria-pressed={preset === active} onClick={() => choose(preset)}>
              {preset.label}
            </button>
          ))}
        </div>
        <select className="report-presets-select" aria-label={`Быстрый выбор периода ${subject}`}
          value={active?.id || "custom"}
          onChange={event => {
            const preset = presets.find(p => p.id === event.target.value);
            if (preset) choose(preset);
            else setDraft({ from: period.from, to: period.to });
          }}>
          {presets.map(preset => <option key={preset.id} value={preset.id}>{preset.label}</option>)}
          <option value="custom">Свой период</option>
        </select>
        <button type="button" className="report-range" ref={toggle} aria-expanded={!!draft} aria-controls={id}
          aria-label={`Свой период. ${label}`} title="Свой период" onClick={toggleDates}>
          <CalendarDays size={16} />
          <span>{label}<small>{caption}</small></span>
          <ChevronDown size={15} />
        </button>
      </div>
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
        {onReset && <button type="button" onClick={() => { setDraft(null); onReset(); }} aria-label="Сбросить фильтры аналитики">Сбросить</button>}
      </div>}
    </section>
  );
}
