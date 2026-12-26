import { Link } from "react-router-dom";
import { useRef } from "react";
import { ArrowRight, ArrowUpRight, Boxes, ChartNoAxesCombined, Check, ChevronDown, Clock, MapPin, MessageSquare, PackagePlus, ReceiptText, Warehouse, X } from "lucide-react";
import { formatMoney, num } from "../utils/format";
import { unitLabel } from "../utils/menu";
import useDialogFocus from "../utils/useDialogFocus";

const ASSISTANT_STARTERS = [
  { title: "Проверить остатки", description: "Что пора заказать на склад", prompt: "Что заканчивается на складе?", icon: Boxes },
  { title: "Посмотреть продажи", description: "Выручка и чеки за сегодня", prompt: "Покажи продажи за сегодня", icon: ChartNoAxesCombined },
  { title: "Добавить закупку", description: "Товары, количество и стоимость", prompt: "Купили молоко 4 пачки по 1 л за 420 ₽", icon: PackagePlus },
  { title: "Записать расход", description: "Назначение и сумма платежа", prompt: "Запиши расход: доставка продуктов, 650 ₽", icon: ReceiptText },
];

export function AssistantWelcome({ onDraft, draft }) {
  return (
    <div className="assistant-welcome">
      <h2>С чего начнём?</h2>
      <p>Выберите пример и отредактируйте его перед отправкой.</p>
      <div className="assistant-starters">
        {ASSISTANT_STARTERS.map(({ title, description, prompt, icon: Icon }) => (
          <button type="button" key={title} aria-current={draft === prompt || undefined} onClick={() => onDraft(prompt)}>
            <span className="assistant-starter-icon"><Icon size={21} aria-hidden="true" /></span>
            <span><strong>{title}</strong><small>{description}</small></span>
            {draft === prompt ? <Check size={17} aria-hidden="true" /> : <ArrowUpRight size={17} aria-hidden="true" />}
          </button>
        ))}
      </div>
    </div>
  );
}

const movementDate = (value) => {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "Дата не указана";
};

function PanelHeading({ name, count, icon: Icon, open, onToggle }) {
  return (
    <button type="button" className="assistant-panel-heading" aria-expanded={open} onClick={onToggle}>
      <Icon size={16} /><span>{name}</span>{count !== undefined && <small>{count}</small>}<ChevronDown size={14} />
    </button>
  );
}

export function AssistantContext({ targetName, contextOpen, onClose, sidePanels, onToggle, items, recent, loading, error, ready, onDraft }) {
  const panelRef = useRef(null);
  useDialogFocus(panelRef, contextOpen);
  const emptyText = loading ? "Загружаем данные…" : error || !ready ? "Обновите данные точки" : "На складе пока нет позиций";
  return (
    <>
      {contextOpen && <button type="button" className="assistant-context-backdrop" aria-label="Закрыть данные точки" onClick={onClose} />}
      <aside ref={panelRef} className={`assistant-context ${contextOpen ? "is-open" : ""}`} aria-label="Данные точки" role={contextOpen ? "dialog" : undefined} aria-modal={contextOpen || undefined}>
        <div className="assistant-context-title"><div><p className="assistant-eyebrow">Рабочая точка</p><h2><MapPin size={15} />{targetName || "Текущая точка"}</h2></div><button type="button" className="assistant-icon-button assistant-context-close" aria-label="Свернуть данные точки" onClick={onClose}><X size={18} /></button></div>
        <div className="assistant-context-section">
          <PanelHeading name="Остатки" count={ready ? items.length : undefined} icon={Boxes} open={sidePanels.stocks} onToggle={() => onToggle("stocks")} />
          {sidePanels.stocks && (
            <div className="assistant-stock-list">
              {items.length ? items.map((item) => {
                const minimum = num(item.minQuantity ?? item.min_quantity);
                const low = minimum > 0 && num(item.quantity) <= minimum;
                return <div className={low ? "is-low" : ""} key={item.id}><span><strong>{item.name}</strong>{low && <small>Пора пополнить</small>}</span><span>{formatMoney(item.quantity)}<small>{unitLabel(item.unit)}</small></span></div>;
              }) : <p className="assistant-context-empty">{emptyText}</p>}
            </div>
          )}
        </div>
        <div className="assistant-context-section">
          <PanelHeading name="Последние приходы" count={ready ? recent.length : undefined} icon={Clock} open={sidePanels.recent} onToggle={() => onToggle("recent")} />
          {sidePanels.recent && (
            <div className="assistant-recent-list">
              {recent.length ? recent.map((movement, index) => (
                <div key={movement.id || index}><span className="assistant-recent-dot" /><div><strong>{movement.itemName || movement.item_name || "Сырьё"}</strong><small>{movementDate(movement.createdAt || movement.created_at)}</small></div><span>+{formatMoney(movement.quantity)}<small>{unitLabel(movement.unit)}</small></span></div>
              )) : <p className="assistant-context-empty">{loading ? "Загружаем приходы…" : error || !ready ? "Данные недоступны" : "Приходов пока нет"}</p>}
            </div>
          )}
        </div>
        <div className="assistant-context-section">
          <PanelHeading name="Примеры запросов" icon={MessageSquare} open={sidePanels.suggestions} onToggle={() => onToggle("suggestions")} />
          {sidePanels.suggestions && (
            <div className="assistant-context-suggestions">
              {["Какие товары самые прибыльные?", "Кто должен деньги?", "Как снизить себестоимость меню?"].map((prompt) => <button type="button" key={prompt} onClick={() => { onDraft(prompt); onClose(); }}>{prompt}<ArrowRight size={13} /></button>)}
            </div>
          )}
        </div>
        <Link to="/warehouse" className="assistant-warehouse-link"><Warehouse size={16} />Открыть склад<ArrowRight size={14} /></Link>
      </aside>
    </>
  );
}
