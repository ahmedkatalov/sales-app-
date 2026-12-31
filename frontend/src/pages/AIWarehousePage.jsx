import Select from "../components/Select";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { RefreshCw, FileUp, X, Send, FileDown, Paperclip, ImagePlus, Trash2, Warehouse, Pencil, Check, Camera, Images, MessageSquare, MapPin, ArrowLeft, PanelLeft, AlertTriangle, Loader2 } from "lucide-react";
import { del, get, getCurrentProfile, getCurrentWorkspace, getSession, post } from "../api";
import { formatMoney, num } from "../utils/format";
import { CONTAINER_UNITS, unitLabel } from "../utils/menu";
import { escHtml, printHtmlDocument } from "../utils/print";
import { compressImageToDataURL, shrinkDataURL } from "../utils/image";
import { AssistantContext, AssistantWelcome } from "../components/AssistantPanels";
import { parseCash, newClientRef } from "../utils/checkout";
import { expenseSource, SOURCE_LABELS } from "../utils/expenses";
import { assistantAccess, assistantStorageKey, assistantDraft, executeAssistantDraft, askAssistant, isAssistantConfirmation, paymentCorrection, localPurchaseReply, matchPurchaseItem, purchasePackaging, purchaseTotal, saveAssistantPurchase } from "../utils/assistantCommands";
import MenuImportModal from "../components/MenuImportModal";
import "./AIWarehousePage.css";
import useDialogFocus from "../utils/useDialogFocus";


const normalizeText = (text) => String(text || "").replace(/ё/g, "е").replace(/,/g, ".").replace(/\s+/g, " ").trim();
const lower = (text) => normalizeText(text).toLowerCase();


const isCancelContextText = (text) => {
  const t = lower(text).replace(/[.!]+$/u, "");
  return /^(стоп|отмена|отмени|не надо|не нужно|забей|хватит|закрой|сброс|сбрось|другая тема|другое|сменим тему|уходи от этой темы|уйди от этой темы|забудь это|не записывай|не сохраняй)$/i.test(t)
    || /(уходи|уйди|отстань|забей|закрой)\s+(от\s+)?(этой\s+)?тем/i.test(t);
};

// «Как очистить чат?» и «очисти историю закупок» не стирают переписку.
const isClearChatCommand = text => /^(?:новый чат|clear chat|reset chat|(?:очисти|удали|сотри|сбрось|почисти) (?:весь |всю |все )?(?:чат|переписку|диалог|беседу|сообщения))[.!]*$/u.test(lower(text));

// Имена и фасовка приходят со склада или с сервера. Не сокращаем
// «Молоко кокосовое» до «молоко» и не удаляем «250 мл» из названий.
const normalizeProductEntityName = value => String(value || "").replace(/\s+/g, " ").trim();

const normalizeQuestionText = (questions) => Array.isArray(questions) ? questions.filter(Boolean).join("\n") : "";

const computeWarehouseAmount = (form) => {
  const purchaseQty = num(form.purchaseQuantity || form.quantity);
  const purchaseUnit = form.purchaseUnit || form.unit || "g";
  const storageUnit = form.unit || "g";
  const unitsPerPackage = Math.max(num(form.unitsPerPackage) || 1, 1);
  const basePerUnit = Math.max(num(form.basePerUnit) || 1, 1);

  if (purchaseQty <= 0) return { quantity: 0, unit: storageUnit, unitCost: 0, detail: "" };

  let total = purchaseQty;
  let unit = storageUnit;
  let detail = `${purchaseQty} ${unitLabel(purchaseUnit)}`;

  if (purchaseUnit === "kg") {
    unit = "g";
    total = purchaseQty * 1000;
    detail = `${purchaseQty} кг × 1000 = ${total} г`;
  } else if (purchaseUnit === "l") {
    unit = "ml";
    total = purchaseQty * 1000;
    detail = `${purchaseQty} л × 1000 = ${total} мл`;
  } else if (["g", "ml"].includes(purchaseUnit)) {
    unit = purchaseUnit;
  } else if (purchaseUnit === "pcs") {
    unit = storageUnit;
    if (["g", "ml"].includes(storageUnit) && basePerUnit > 1) {
      total = purchaseQty * basePerUnit;
      detail = `${purchaseQty} шт × ${basePerUnit} ${unitLabel(unit)} = ${total} ${unitLabel(unit)}`;
    } else {
      unit = "pcs";
    }
  } else if (CONTAINER_UNITS.includes(purchaseUnit) && purchaseUnit !== storageUnit) {
    unit = storageUnit;
    total = purchaseQty * unitsPerPackage * basePerUnit;
    detail = `${purchaseQty} ${unitLabel(purchaseUnit)} × ${unitsPerPackage} шт × ${basePerUnit} ${unitLabel(unit)} = ${total} ${unitLabel(unit)}`;
  }

  return { quantity: total, unit, unitCost: total > 0 ? num(form.price) / total : 0, detail };
};

// Можно ли уточнить вес позиции: покупали ПОШТУЧНО, а храним в г/мл — значит объём
// одной штуки (basePerUnit) влияет на итог и его есть смысл поправить (в т.ч. если
// он взят «по среднему» или ИИ ошибся). Для кг/л (точный вес) и для штучного счёта
// (стаканы и т.п.) уточнять нечего.
const canClarifyWeight = (x) => {
  const pu = x?.form?.purchaseUnit || x?.form?.unit;
  return (pu === "pcs" || CONTAINER_UNITS.includes(pu)) && ["g", "ml"].includes(x?.computed?.unit) && num(x?.computed?.quantity) > 0;
};

const formFromAIResult = (result) => {
  const unit = result.unit || result.storageUnit || "g";
  return {
    name: normalizeProductEntityName(result.name || ""),
    purchaseQuantity: String(result.purchaseQuantity || result.quantity || ""),
    quantity: String(result.purchaseQuantity || result.quantity || ""),
    purchaseUnit: result.purchaseUnit || unit,
    unit,
    price: result.price ? String(result.price) : "",
    minQuantity: result.minQuantity ? String(result.minQuantity) : "",
    supplier: result.supplier || "",
    expiryDate: result.expiryDate || "",
    note: result.note || "",
    unitsPerPackage: String(result.unitsPerPackage || 1),
    basePerUnit: String(result.basePerUnit || result.packagingQuantity || 1),
    packagingQuantity: String(result.basePerUnit || result.packagingQuantity || 1),
    controlMode: unit === "pcs" ? "piece" : "approximate",
    lossPercent: unit === "ml" ? 5 : unit === "g" ? 3 : 0,
    inventoryMethod: unit === "pcs" ? "fifo" : "average",
  };
};

const payloadFromForm = (sourceForm) => {
  const computed = computeWarehouseAmount(sourceForm);
  const noteParts = [];
  if (String(sourceForm.note || "").trim()) noteParts.push(String(sourceForm.note || "").trim());
  if (computed.detail) noteParts.push(`AI расчёт: ${computed.detail}`);
  const safeName = normalizeProductEntityName(sourceForm.name || "");
  return {
    name: safeName,
    quantity: computed.quantity,
    unit: computed.unit,
    price: num(sourceForm.price),
    minQuantity: num(sourceForm.minQuantity),
    min_quantity: num(sourceForm.minQuantity),
    supplier: String(sourceForm.supplier || "").trim(),
    expiryDate: sourceForm.expiryDate || "",
    expiry_date: sourceForm.expiryDate || "",
    note: noteParts.join(" · "),
    controlMode: sourceForm.controlMode,
    lossPercent: num(sourceForm.lossPercent),
    inventoryMethod: sourceForm.inventoryMethod,
    packagingQuantity: purchasePackaging(sourceForm),
  };
};


const AI_WELCOME_MESSAGE = {
  role: "bot", welcome: true,
  text: "Здравствуйте! Я AI-ассистент вашего бизнеса.\n\nМогу помочь со складом, меню, продажами, долгами, расходами. Или просто поговорим — спрашивайте что угодно: калорийность, советы по бизнесу, рецепты. Пишите как обычно.",
};


// Склонение «позиция» по числу: forms = [1, 2–4, 5+]. «Нужно уточнить 5 позиций», а не «5 позиции».
const pluralPositions = (n, forms) => {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return forms[0];
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return forms[1];
  return forms[2];
};

const DEFAULT_SIDE_PANELS = {
  recent: true,
  stocks: true,
  suggestions: true,
};


const normalizeSidePanels = (value) => ({
  ...DEFAULT_SIDE_PANELS,
  ...(value && typeof value === "object" ? value : {}),
});


const safeJsonParse = (value, fallback = null) => {
  try {
    return JSON.parse(value || "null") ?? fallback;
  } catch {
    return fallback;
  }
};

// История сообщений локальная. Исполняемые черновики живут только в открытом
// диалоге, чтобы старая кнопка или «да» не восстановили операцию при входе.
function loadAIChatState(storageKey) {
  let saved;
  try {
    if (storageKey) saved = safeJsonParse(localStorage.getItem(storageKey), null);
  } catch { /* Браузер может запрещать локальное хранилище. */ }
  const history = Array.isArray(saved?.messages) ? saved.messages.filter(m => m?.text && !m.welcome) : [];
  return {
    messages: [AI_WELCOME_MESSAGE, ...history.slice(-80)],
    pendingItems: [], pendingPurchaseConfirmation: null,
    sidePanels: normalizeSidePanels(saved?.sidePanels),
  };
}

function preparePurchase(result, items, form = formFromAIResult(result)) {
  const matched = matchPurchaseItem(result, items);
  if (matched && CONTAINER_UNITS.includes(matched.unit) && form.purchaseUnit === matched.unit) {
    form = { ...form, unit: matched.unit, unitsPerPackage: "1", basePerUnit: "1" };
  }
  const payload = payloadFromForm(form);
  const questions = (result.questions || []).filter(Boolean);
  if (!questions.length) {
    if (!payload.name) questions.push("Как называется товар?");
    if (result.matchedItemId && !matched) questions.push("Позиция не найдена на складе. Уточните название товара.");
    if (matched && (payload.unit !== matched.unit || (CONTAINER_UNITS.includes(matched.unit) && form.purchaseUnit !== matched.unit))) {
      questions.push("Единица закупки отличается от складской. Уточните фасовку.");
    }
    if (!(payload.quantity > 0) || !Number.isFinite(payload.quantity)) questions.push("Сколько купили?");
    if (!(parseCash(payload.price) > 0)) questions.push("Сколько заплатили за всю позицию?");
    if ([...CONTAINER_UNITS, "pcs"].includes(form.purchaseUnit) && ["g", "ml"].includes(form.unit) && num(form.basePerUnit) <= 1) {
      questions.push("Укажите вес или объём в одной упаковке.");
    }
  }
  return { result, form, payload, computed: computeWarehouseAmount(form), matched, questions };
}

function PaymentSource({ value, onChange, disabled }) {
  return (
    <label className="assistant-payment-source">
      <span>Источник оплаты</span>
      <Select value={value} onChange={event => onChange(event.target.value)} disabled={disabled}>
        {Object.entries(SOURCE_LABELS).map(([id, label]) => <option value={id} key={id}>{label}</option>)}
      </Select>
    </label>
  );
}

// ── Лёгкий markdown-рендер для ответов ассистента ──────────────────────
// Разбирает **жирный**, *курсив*, `код`, заголовки #/##/###, списки -,*,•,1.
// чтобы ответ выглядел красиво, а не «звёздочками».
function renderInline(text, kp) {
  const nodes = [];
  const re = /(\*\*[^*\n]+\*\*|__[^_\n]+__|`[^`\n]+`|\*[^*\n]+\*|_[^_\n]+_)/g;
  let last = 0, m, i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    const t = m[0];
    if (t.startsWith("**") || t.startsWith("__"))
      nodes.push(<strong key={`${kp}-${i}`} className="font-semibold text-(color:--text)">{t.slice(2, -2)}</strong>);
    else if (t.startsWith("`"))
      nodes.push(<code key={`${kp}-${i}`} className="rounded-md bg-(--ui-field) px-1.5 py-0.5 text-[12px] font-bold text-(color:--ui-accent)">{t.slice(1, -1)}</code>);
    else
      nodes.push(<em key={`${kp}-${i}`} className="text-(color:--text)">{t.slice(1, -1)}</em>);
    last = m.index + t.length;
    i++;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

const RichText = memo(function RichText({ text }) {
  const lines = String(text || "").split("\n");
  const blocks = [];
  let list = null;
  const flush = () => { if (list) { blocks.push(list); list = null; } };
  lines.forEach((raw) => {
    const l = raw.trim();
    if (!l) { flush(); return; }
    const h = l.match(/^(#{1,3})\s+(.*)$/);
    const b = l.match(/^[-*•]\s+(.*)$/);
    const n = l.match(/^(\d+)[.)]\s+(.*)$/);
    if (h) { flush(); blocks.push({ type: "h", level: h[1].length, text: h[2] }); }
    else if (b) { if (!list || list.type !== "ul") { flush(); list = { type: "ul", items: [] }; } list.items.push(b[1]); }
    else if (n) { if (!list || list.type !== "ol") { flush(); list = { type: "ol", items: [] }; } list.items.push(n[2]); }
    else { flush(); blocks.push({ type: "p", text: l }); }
  });
  flush();

  return (
    <div className="assistant-richtext">
      {blocks.map((blk, bi) => {
        if (blk.type === "h") {
          const cls = blk.level === 1 ? "text-[15px]" : blk.level === 2 ? "text-sm" : "text-[13px]";
          return <p key={bi} className={`${cls} font-semibold text-(color:--text) ${bi ? "mt-2.5" : ""}`}>{renderInline(blk.text, `h${bi}`)}</p>;
        }
        if (blk.type === "ul" || blk.type === "ol") {
          return (
            <ul key={bi} className="space-y-1">
              {blk.items.map((it, ii) => (
                <li key={ii} className="flex gap-2">
                  {blk.type === "ol"
                    ? <span className="shrink-0 font-semibold text-(color:--ui-accent)">{ii + 1}.</span>
                    : <span className="mt-[9px] h-1 w-1 shrink-0 rounded-full bg-(--text-muted)" />}
                  <span className="min-w-0 leading-6">{renderInline(it, `li${bi}-${ii}`)}</span>
                </li>
              ))}
            </ul>
          );
        }
        return <p key={bi} className="leading-6">{renderInline(blk.text, `p${bi}`)}</p>;
      })}
    </div>
  );
});

// Экспорт ответа ассистента в PDF: собираем чистый светлый документ и печатаем
// (через окно печати браузера → «Сохранить как PDF»). Без внешних библиотек.
function exportTextToPdf(text) {
  const ws = getCurrentWorkspace?.() || {};
  const business = ws.name || ws.companyName || ws.workspaceName || "Okvion Sales";
  const esc = escHtml;
  const inline = (s) => esc(s)
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/__([^_\n]+)__/g, "<strong>$1</strong>")
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
  const lines = String(text || "").split("\n");
  let body = "", list = null;
  const closeList = () => { if (list) { body += list === "ul" ? "</ul>" : "</ol>"; list = null; } };
  for (const raw of lines) {
    const l = raw.trim();
    if (!l) { closeList(); continue; }
    const h = l.match(/^(#{1,3})\s+(.*)$/);
    const b = l.match(/^[-*•]\s+(.*)$/);
    const n = l.match(/^(\d+)[.)]\s+(.*)$/);
    if (h) { closeList(); const lvl = Math.min(h[1].length + 1, 4); body += `<h${lvl}>${inline(h[2])}</h${lvl}>`; }
    else if (b) { if (list !== "ul") { closeList(); body += "<ul>"; list = "ul"; } body += `<li>${inline(b[1])}</li>`; }
    else if (n) { if (list !== "ol") { closeList(); body += "<ol>"; list = "ol"; } body += `<li>${inline(n[2])}</li>`; }
    else { closeList(); body += `<p>${inline(l)}</p>`; }
  }
  closeList();
  const firstH = lines.map((s) => s.trim()).find((s) => /^#{1,3}\s+/.test(s));
  const title = firstH ? firstH.replace(/^#{1,3}\s+/, "").replace(/[*`]/g, "") : "Отчёт";
  const now = new Date();
  const dateStr = now.toLocaleDateString("ru-RU", { day: "2-digit", month: "long", year: "numeric" }) +
    ", " + now.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
    :root{--ink:#202326;--muted:#575b60;--line:#dedfe0;--accent:#4a5159}
    *{box-sizing:border-box}
    html,body{background:#ffffff}
    body{font-family:'Segoe UI',system-ui,-apple-system,Arial,sans-serif;color:var(--ink);max-width:780px;margin:0 auto;padding:30px 32px;line-height:1.62;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    .head{padding-bottom:16px;margin-bottom:22px;border-bottom:1px solid var(--line)}
    .head .row{display:flex;align-items:center;justify-content:space-between;gap:16px}
    .brand{font-size:17px;font-weight:650;letter-spacing:-.01em}
    .meta{color:var(--muted);font-size:11.5px;text-align:right;white-space:nowrap;line-height:1.5}
    h1{font-size:25px;font-weight:800;letter-spacing:-.02em;margin:2px 0 18px}
    h2{font-size:15.5px;font-weight:800;margin:24px 0 8px;padding-left:11px;border-left:3px solid var(--accent)}
    h3{font-size:14px;font-weight:800;color:#1e293b;margin:18px 0 5px}
    h4{font-size:13px;font-weight:700;color:#334155;margin:14px 0 4px}
    p{margin:8px 0;font-size:13.5px}
    ul,ol{margin:8px 0;padding-left:22px}
    li{margin:5px 0;font-size:13.5px}
    ul li::marker{color:var(--accent)}
    strong{font-weight:800}
    em{font-style:italic;color:#334155}
    code{background:#f1f5f9;border:1px solid #e4e8f0;border-radius:5px;padding:1px 6px;font-size:12.5px;font-family:'SF Mono',ui-monospace,Menlo,monospace}
    .foot{margin-top:34px;padding-top:12px;border-top:1px solid var(--line);color:#94a3b8;font-size:11px;display:flex;align-items:center;justify-content:space-between}
    @page{margin:14mm}
    @media print{body{padding:0}h2,h3{break-after:avoid}li,p{break-inside:avoid}}
    </style></head><body>
    <div class="head"><div class="row">
      <div class="brand">${esc(business)}</div>
      <div class="meta">${esc(dateStr)}</div>
    </div></div>
    <h1>${esc(title)}</h1>
    <div class="content">${body}</div>
    <div class="foot"><span>Okvion Sales</span><span>okvionsales.ru</span></div>
    </body></html>`;
  printHtmlDocument(html);
}

const Message = memo(function Message({ msg, idx, onCancelCard, onAttachPhoto, onDismissPhoto, onOpenImage }) {
  const isUser = msg.role === "user";
  const showPdf = !isUser && msg.text && msg.text !== AI_WELCOME_MESSAGE.text && msg.text.length > 120 && !msg.error;
  const isPhotoMsg = isUser && (Boolean(msg.image) || /^📷/.test(msg.text || ""));
  const userText = isUser ? String(msg.text || "").replace(/^📷\s*/, "") : "";
  return (
    <article className={`assistant-message ${isUser ? "is-user" : "is-bot"} ${msg.error ? "is-error" : ""}`} aria-label={isUser ? "Ваше сообщение" : "Ответ помощника"}>
      {!isUser && <span className="assistant-message-avatar" aria-hidden="true">{msg.error ? <AlertTriangle size={17} /> : <MessageSquare size={18} />}</span>}
      <div className="assistant-message-body">
        {!isUser && <p className="assistant-message-author">{msg.error ? "Не удалось получить ответ" : "Помощник"}{msg.source === "local" && <small className="assistant-local">Без расхода ИИ</small>}{msg.source === "model" && <small className="assistant-local">Ответ модели</small>}</p>}
        {msg.image && <button type="button" className="assistant-message-image" onClick={() => onOpenImage?.(msg.image)} aria-label="Открыть отправленное фото"><img src={msg.image} alt="Отправленное фото" /></button>}
        {isUser ? <p className="assistant-user-text">{isPhotoMsg && <Camera size={14} />}{userText}</p> : <div role={msg.error ? "alert" : undefined}><RichText text={msg.text} /></div>}
        {msg.cards?.length > 0 && (
          <div className="assistant-result-cards">
            {msg.cards.map((card, i) => card.kind === "photoPrompt" ? (
              <div key={i} className="assistant-result-card">
                {card.done ? <p className="assistant-success"><Paperclip size={14} />Фото накладной прикреплено</p> : card.dismissed ? <p className="assistant-muted">Без фото</p> : (
                  <><p>Можно прикрепить чек или накладную к расходу.</p><div className="assistant-result-actions">
                    <label className={`assistant-file-option assistant-button ${card.uploading ? "is-disabled" : ""}`}><Paperclip size={14} />{card.uploading ? "Загружаем…" : "Прикрепить фото"}<input type="file" accept="image/*" aria-label="Фото к сохранённому расходу" disabled={card.uploading} onChange={(event) => { onAttachPhoto?.(idx, i, card, event.target.files?.[0]); event.target.value = ""; }} /></label>
                    <button type="button" className="assistant-text-button" disabled={card.uploading} onClick={() => onDismissPhoto?.(idx, i)}>Без фото</button>
                  </div></>
                )}
              </div>
            ) : (
              <div key={i} className={`assistant-result-card ${card.cancelled ? "is-cancelled" : ""}`}>
                <div className="assistant-result-heading"><div><strong>{card.name}</strong><p>{card.detail}</p></div><span>+{card.qty}</span></div>
                {card.cancelled ? <p className="assistant-muted">Позиция отменена</p> : onCancelCard && card.itemId && card.batchId ? <button type="button" className="assistant-text-button assistant-danger" onClick={() => onCancelCard(idx, i, card)}><X size={13} />Отменить приход</button> : null}
              </div>
            ))}
          </div>
        )}
        {showPdf && <button type="button" className="assistant-export" onClick={() => exportTextToPdf(msg.text)} aria-label="Скачать отчёт в PDF"><FileDown size={14} />Скачать PDF</button>}
      </div>
    </article>
  );
});

export default function AIWarehousePage({ initialWorkspace, initialChat, persistHistory = true, roleOverride, userPages }) {
  const session = getSession();
  const activeWs = initialWorkspace || getCurrentWorkspace() || session?.workspace;
  const [selection, setSelection] = useState(null);
  const [points, setPoints] = useState([]);
  const role = roleOverride || session?.role;
  const canSwitchPoints = ["owner", "admin"].includes(role);
  const activeId = activeWs?.dataAccountId || session?.dataAccountId || activeWs?.id;
  const targetWs = (canSwitchPoints && selection) || points.find(ws => ws.dataAccountId === activeId) || activeWs;
  const point = targetWs?.dataAccountId || activeId;
  const profile = getCurrentProfile();
  const storageKey = persistHistory ? assistantStorageKey(session, profile, point, userPages) : "";
  const access = assistantAccess(role, userPages);
  const userId = session?.id;

  useEffect(() => {
    if (!canSwitchPoints) return;
    let alive = true;
    get("/my-workspaces").then(list => {
      if (alive && Array.isArray(list)) setPoints(list.filter(ws => ws.dataAccountId));
    }).catch(() => {});
    return () => { alive = false; };
  }, [canSwitchPoints, userId]);

  // A new child per point, staff profile and permission set isolates stale
  // responses, photos and drafts. Requests retain the original point ID.
  return <AssistantSession key={storageKey || point}
    point={point} targetName={targetWs?.name || "Текущая точка"} storageKey={storageKey}
    initialChat={point === activeId ? initialChat : undefined} points={canSwitchPoints ? points : []}
    switchTargetPoint={setSelection} access={access} employeeId={activeId === point ? profile?.id || 0 : 0}
    canImport={access.menu_create && activeId === point && Boolean(activeId)}
    userPages={userPages}
  />;
}

const receiptPhotoPath = "/ai/warehouse/parse-photo";

async function pollReceiptPhoto(jobId, resume, targetOpts, pageRef) {
  const deadline = Date.now() + 80_000;
  let failures = 0;
  while (pageRef.current) {
    if (!resume) await new Promise(resolve => setTimeout(resolve, 2000));
    resume = false;
    if (!pageRef.current) return;
    if (Date.now() >= deadline) throw new Error("Распознавание заняло слишком долго.");
    const opts = { ...targetOpts(), timeoutMs: 8000 };
    try {
      const job = await get(`${receiptPhotoPath}/${encodeURIComponent(jobId)}`, opts);
      if (job?.status === "done" || job?.status === "error") return job;
      if (job?.status !== "pending") throw new Error("Сервер не подтвердил результат.");
      failures = 0;
    } catch (e) {
      if ((e?.status && e.status < 500) || ++failures >= 3) throw e;
    }
  }
}

function AssistantSession({ point, targetName, storageKey, initialChat, points, switchTargetPoint, access, employeeId, canImport, userPages }) {
  const [items, setItems] = useState([]);
  const [movements, setMovements] = useState([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const restoredChat = useMemo(() => ({ ...loadAIChatState(storageKey), ...initialChat }), [storageKey, initialChat]);
  const [pendingAction, setPendingAction] = useState(null);
  const [paymentSource, setPaymentSource] = useState("cash");
  const [importOpen, setImportOpen] = useState(false);
  const busy = useRef(false);

  const [contextLoading, setContextLoading] = useState(true);
  const [contextReady, setContextReady] = useState(false);
  const [contextError, setContextError] = useState("");
  const [contextOpen, setContextOpen] = useState(false);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [historyWarning, setHistoryWarning] = useState("");
  const contextRequest = useRef(0);
  const inputRef = useRef(null);
  const pageRef = useRef(null);
  const [pendingItems, setPendingItems] = useState(restoredChat.pendingItems);

  const [pendingPurchaseConfirmation, setPendingPurchaseConfirmation] = useState(() =>
    restoredChat.pendingPurchaseConfirmation || restoredChat.pendingItems.length
      ? { items: [], ...restoredChat.pendingPurchaseConfirmation, purchaseRef: newClientRef() } : null);
  const editingPurchase = Number.isInteger(pendingItems[0]?.editIndex);
  const [sidePanels, setSidePanels] = useState(normalizeSidePanels(restoredChat.sidePanels));
  const [messages, setMessages] = useState(restoredChat.messages);
  const bottomRef = useRef(null);
  const messagesRef = useRef(null);
  // Keep the job ID with the attachment in memory only, scoped to this session.
  // purchasePhotoRef несёт фото сквозь поток закупки, чтобы прицепить его к расходу.
  const [attachedPhoto, setAttachedPhoto] = useState(null);
  const [photoParsing, setPhotoParsing] = useState(false);
  const [photoMenuOpen, setPhotoMenuOpen] = useState(false); // меню «камера / галерея»
  const purchasePhotoRef = useRef(null);
  // Черновик уточнения веса по позициям (индекс → значение) и какие инпуты раскрыты.
  // Инпут показываем только после нажатия «Уточнить» — не держим их открытыми пачкой.
  const [weightDraft, setWeightDraft] = useState({});
  const [weightOpen, setWeightOpen] = useState({});
  // Черновик ответов на уточнения по позициям (что за товар / марка / фасовка), индекс → текст.
  const [clarifyDraft, setClarifyDraft] = useState({});
  // Панель уточнений: отдельная прокручиваемая модалка (много позиций не влезали в
  // нижнюю панель). clarifyOpen — у какой позиции раскрыт инпут (по кнопке «Уточнить»).
  const [clarifyModalOpen, setClarifyModalOpen] = useState(false);
  const [clarifyOpen, setClarifyOpen] = useState({});
  // Фото накладной текущей закупки — чтобы открыть его прямо из окна уточнений/подтверждения.
  const [pendingPhoto, setPendingPhoto] = useState(null);
  // Просмотр отправленного фото на весь экран (клик по превью в сообщении).
  const [zoomImage, setZoomImage] = useState(null);
  useDialogFocus(pageRef, !!(zoomImage || clearConfirmOpen || clarifyModalOpen), zoomImage ? '[aria-label="Просмотр фото"]' : clearConfirmOpen ? '[aria-labelledby="assistant-clear-title"]' : '[aria-label="Уточнения по закупке"]');

  const hasMultiPoints = points.length > 1;
  const warehouseAccess = access.writeoff;
  const targetOpts = useCallback(() => {
    if (!point || (storageKey && assistantStorageKey(getSession(), getCurrentProfile(), point, userPages) !== storageKey)) {
      throw new Error("Пользователь или точка изменились. Откройте помощника заново.");
    }
    return { dataAccountId: point };
  }, [point, storageKey, userPages]);
  const gPost = useCallback((url, body) => post(url, body, targetOpts()), [targetOpts]);
  const gDel = useCallback((url, body) => del(url, body, targetOpts()), [targetOpts]);

  const load = useCallback(async () => {
    const requestId = ++contextRequest.current;
    setContextLoading(true);
    setContextError("");
    try {
      const opts = targetOpts();
      const [warehouseList, movementList] = warehouseAccess ? await Promise.all([
        get("/warehouse/items", opts), get("/warehouse/movements", opts),
      ]) : [[], []];
      if (requestId !== contextRequest.current) return;
      if (![warehouseList, movementList].every(Array.isArray)) throw new Error("Не удалось получить данные склада.");
      setItems(warehouseList);
      setMovements(movementList);
      setContextReady(true);
    } catch (error) {
      if (requestId === contextRequest.current) setContextError(error.message || "Не удалось загрузить данные точки");
    } finally {
      if (requestId === contextRequest.current) setContextLoading(false);
    }
  }, [targetOpts, warehouseAccess]);

  useEffect(() => {
    load();
  }, [load]);

  // Выход из полноэкранного помощника: назад / на главную / по Esc — чтобы не «застрять».
  const navigate = useNavigate();
  const goBack = () => (window.history.length > 1 ? navigate(-1) : navigate("/home"));
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== "Escape" || importOpen) return;
      if (zoomImage) { setZoomImage(null); return; }
      if (clearConfirmOpen) { setClearConfirmOpen(false); return; }
      if (clarifyModalOpen) { setClarifyModalOpen(false); return; }
      if (photoMenuOpen) { setPhotoMenuOpen(false); return; }
      if (contextOpen) { setContextOpen(false); return; }
      const tag = document.activeElement?.tagName;
      if (tag === "TEXTAREA" || tag === "INPUT") return; // не мешаем вводу в чат
      navigate("/home");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate, zoomImage, clearConfirmOpen, clarifyModalOpen, photoMenuOpen, contextOpen, importOpen]);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  }, [input]);

  useEffect(() => {
    const media = window.matchMedia("(min-width: 1051px)");
    const onChange = () => setContextOpen(false);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    if (!storageKey || assistantStorageKey(getSession(), getCurrentProfile(), point, userPages) !== storageKey) return;
    const kept = messages.filter(m => !m.welcome).slice(-80);
    const base = { sidePanels };
    const write = (msgs) => localStorage.setItem(storageKey, JSON.stringify({ ...base, messages: msgs }));
    try {
      write(kept);
      setHistoryWarning("");
    } catch {
      // Скорее всего превышена квота из-за фото накладных. Стираем картинки из
      // всех сообщений кроме последних четырёх и пробуем снова — так чат
      // продолжит сохраняться, а свежие превью останутся.
      try {
        const trimmed = kept.map((m, i, arr) => (m?.image && i < arr.length - 4 ? { ...m, image: undefined } : m));
        write(trimmed);
        setHistoryWarning("Часть старых фото не сохранена в истории на этом устройстве.");
      } catch {
        // localStorage недоступен (приватный режим) — чат работает в памяти страницы.
        setHistoryWarning("История доступна до закрытия страницы: сохранить её на устройстве не удалось.");
      }
    }
  }, [storageKey, messages, sidePanels, point, userPages]);

  useEffect(() => {
    const box = messagesRef.current;
    if (!box || !messages.some((message) => message.text !== AI_WELCOME_MESSAGE.text)) return;
    box.scrollTo({ top: box.scrollHeight, behavior: "auto" });
  }, [messages, loading]);

  // Когда уточнений не осталось — закрываем окно уточнений и его временные состояния.
  useEffect(() => {
    if (pendingItems.length === 0) {
      setClarifyModalOpen(false);
      setClarifyOpen({});
    }
  }, [pendingItems.length]);

  const recentAdded = useMemo(() => (Array.isArray(movements) ? movements : []).filter((m) => String(m.movementType || m.movement_type) === "in").slice(0, 5), [movements]);
  const topItems = useMemo(() => {
    const low = x => num(x.quantity) <= Math.max(0, num(x.minQuantity ?? x.min_quantity));
    return items.filter(x => !(x.hidden || x.isHidden || x.is_hidden))
      .sort((a, b) => Number(low(b)) - Number(low(a)) || a.name.localeCompare(b.name, "ru")).slice(0, 7);
  }, [items]);


  // Выборочная отмена одной позиции прямо из карточки ответа ИИ: снимает её со
  // склада и уменьшает связанный расход (или снимает весь, если это была последняя).
  const cancelPurchaseCard = useCallback(async (msgIdx, cardIdx, card) => {
    if (!card?.itemId || !card?.batchId) {
      window.notify?.("Эту позицию можно отменить в «Склад → История закупок»", "error");
      return;
    }
    if (!window.confirm(`Отменить «${card.name}»? Позиция снимется со склада, расход уменьшится.`)) return;
    try {
      const res = await gDel(`/warehouse/items/${card.itemId}/batches/${card.batchId}`);
      if (res?.success !== true) throw new Error("Сервер не подтвердил отмену.");
      setMessages((prev) => prev.map((m, i) => (i !== msgIdx ? m : {
        ...m,
        cards: (m.cards || []).map((c, j) => (j === cardIdx ? { ...c, cancelled: true } : c)),
      })));
      await load();
      const removed = num(res?.expenseRemoved);
      window.notify?.(removed > 0 ? `Отменено · расход −${formatMoney(removed)}` : "Отменено", "success");
    } catch (e) {
      window.notify?.(e?.message || "Не удалось отменить", "error");
    }
  }, [gDel, load]);

  // Хелпер: точечно обновить поля карточки в сообщении (флаги фото).
  const patchCard = (msgIdx, cardIdx, patch) => setMessages((prev) => prev.map((m, i) => (
    i !== msgIdx ? m : { ...m, cards: (m.cards || []).map((c, j) => (j === cardIdx ? { ...c, ...patch } : c)) }
  )));

  // Прикрепить фото накладной/чека к расходу прямо из карточки-подсказки ИИ.
  const onAttachPhoto = useCallback(async (msgIdx, cardIdx, card, file) => {
    if (!file || !card?.expenseId) return;
    patchCard(msgIdx, cardIdx, { uploading: true });
    try {
      const dataUrl = await compressImageToDataURL(file);
      const result = await gPost(`/global-expenses/${card.expenseId}/photo`, { photo: dataUrl });
      if (!result?.hasPhoto) throw new Error("Сервер не подтвердил загрузку фото.");
      patchCard(msgIdx, cardIdx, { uploading: false, done: true });
      window.notify?.("Фото накладной прикреплено", "success");
    } catch (e) {
      patchCard(msgIdx, cardIdx, { uploading: false });
      window.notify?.(e?.message || "Не удалось прикрепить фото", "error");
    }
  }, [gPost]);

  const onDismissPhoto = useCallback((msgIdx, cardIdx) => {
    patchCard(msgIdx, cardIdx, { dismissed: true });
  }, []);

  const reply = (text, extra = {}) => setMessages(prev => [...prev, { role: "bot", text, ...extra }]);
  const hasDraft = Boolean(pendingAction || pendingPurchaseConfirmation || pendingItems.length);

  const resetDraft = () => {
    setPendingAction(null);
    setPendingItems([]);
    setPendingPurchaseConfirmation(null);
    setWeightDraft({});
    setWeightOpen({});
    setClarifyDraft({});
    setClarifyOpen({});
    setClarifyModalOpen(false);
    setPendingPhoto(null);
    purchasePhotoRef.current = null;
    setPaymentSource("cash");
  };

  const cancelDraft = () => {
    if (busy.current) return;
    resetDraft();
    reply("Черновик отменён. Ничего не записано.");
  };

  const clearChat = () => {
    if (busy.current) return;
    resetDraft();
    setAttachedPhoto(null);
    setZoomImage(null);
    setMessages([AI_WELCOME_MESSAGE]);
    if (storageKey) {
      try { localStorage.removeItem(storageKey); } catch { /* приватный режим */ }
    }
  };

  const runLocked = async task => {
    if (busy.current) return;
    busy.current = true;
    setLoading(true);
    try {
      await task();
    } catch (e) {
      reply(e?.message || "Не удалось получить ответ.", { error: true });
    } finally {
      busy.current = false;
      setLoading(false);
    }
  };

  const confirmDraft = () => runLocked(async () => {
    if (!hasDraft || pendingItems.length || Object.values(weightOpen).some(Boolean) || !contextReady || contextError || contextLoading) return;
    try {
      if (pendingAction) {
        if (!access[pendingAction.intent]) throw new Error("Нет доступа к этой операции.");
        const { text, cards } = await executeAssistantDraft(pendingAction, {
          post: gPost, get: url => get(url, targetOpts()), employeeId,
        });
        reply(text + " · " + targetName, { cards });
      } else {
        if (!access.purchase) throw new Error("Для закупки нужен доступ к складу и расходам.");
        const { expense, cards, photoAttached } = await saveAssistantPurchase(pendingPurchaseConfirmation, {
          post: gPost, paymentSource, employeeId, photo: purchasePhotoRef.current,
        });
        const note = photoAttached ? " Накладная прикреплена." : purchasePhotoRef.current ? " Прикрепите фото повторно." : "";
        reply(`Закупка на точке «${targetName}» записана в расходы. ${formatMoney(expense.amount)} ₽ · ${SOURCE_LABELS[paymentSource]}.${note}`, { cards });
      }
      resetDraft();
    } catch (e) {
      // Never split a failed transaction into individual stock and expense
      // requests. A retry of this draft keeps its original purchaseRef.
      if (pendingPurchaseConfirmation) {
        const warning = !e?.status || e.status === 409 || e.status >= 500
          ? " Перед повтором сверьте склад и расходы выбранной точки." : "";
        reply((e?.message || "Нет подтверждения закупки.") + warning, { error: true });
      } else {
        resetDraft();
        reply((e?.message || "Нет подтверждения операции.") + " Проверьте записи в точке перед повтором.", { error: true });
      }
    } finally {
      await load();
    }
  });

  // Уточнить вес одной позиции (занесённой «по среднему») перед записью: пересчитываем
  // её объём/вес по введённому значению за штуку и снимаем метку «среднее».
  const applyItemWeight = (i) => {
    const grams = num(weightDraft[i]);
    if (!Number.isFinite(grams) || grams <= 1) { window.notify?.("Введите вес или объём больше 1 г или мл", "error"); return; }
    setPendingPurchaseConfirmation((prev) => {
      if (!prev?.items?.[i]) return prev;
      const items = prev.items.map((x, j) => {
        if (j !== i) return x;
        const form = { ...x.form, basePerUnit: String(grams), packagingQuantity: String(grams) };
        return { ...x, form, payload: payloadFromForm(form), computed: computeWarehouseAmount(form), result: { ...(x.result || {}), assumedWeight: false, assumedNote: "уточнено" } };
      });
      return { ...prev, items };
    });
    setWeightDraft((p) => { const n = { ...p }; delete n[i]; return n; });
    setWeightOpen((p) => { const n = { ...p }; delete n[i]; return n; });
  };

  // Keep the original receipt intact until an edited row is valid. In
  // particular, editing one line never uploads the full receipt again.
  const editPurchase = (index, text = "") => {
    const row = pendingPurchaseConfirmation?.items[index];
    if (!row || busy.current) return;
    setPendingItems([{ ...row, resolved: false, editIndex: index, questions: [] }]);
    setClarifyOpen({ 0: true });
    setClarifyDraft({ 0: text });
    setInput("");
    setClarifyModalOpen(true);
  };

  // Уточнение из чата и из карточки проходит один и тот же путь. Пока
  // не подтверждена вся накладная, ни товар, ни расход не записываются.
  const clarifyItem = async (index, raw) => {
    const row = pendingItems[index];
    if (!row || row.resolved || !raw.trim()) return;
    const local = localPurchaseReply(row.form, raw, row.questions);
    let next;
    if (local) {
      next = preparePurchase({ ...row.result, questions: [] }, items, local);
    } else {
      const known = row.form;
      const text = [
        known.name, known.purchaseQuantity && known.purchaseQuantity + " " + known.purchaseUnit,
        purchasePackaging(known) > 1 && "по " + purchasePackaging(known) + " " + unitLabel(known.unit),
        known.price && "за " + known.price + " ₽", row.questions.join(" "), "Уточнение по этой позиции: " + raw,
      ].filter(Boolean).join(" ");
      const result = await gPost("/ai/warehouse/parse", { text });
      if (!result?.name) throw new Error("Не удалось уточнить позицию. Впишите название и фасовку.");
      const form = formFromAIResult(result);
      if (!form.price) form.price = known.price;
      if (!form.purchaseQuantity) {
        form.purchaseQuantity = known.purchaseQuantity;
        form.quantity = known.quantity;
        form.purchaseUnit = known.purchaseUnit;
      }
      next = preparePurchase(result, items, form);
    }
    const waiting = pendingItems.map((item, i) => i === index ? { ...next, editIndex: row.editIndex, resolved: !next.questions.length } : item);
    setClarifyDraft(prev => ({ ...prev, [index]: "" }));
    if (waiting.every(item => item.resolved)) {
      setPendingPurchaseConfirmation(prev => ({
        ...prev,
        items: editingPurchase
          ? prev.items.map((item, i) => i === row.editIndex ? next : item)
          : [...(prev?.items || []), ...waiting],
      }));
      setPendingItems([]);
      setClarifyModalOpen(false);
      reply("Все позиции готовы. Проверьте количество, сумму и источник оплаты перед записью.");
    } else {
      setPendingItems(waiting);
      if (next.questions.length) reply(next.questions.join("\n"));
      setClarifyModalOpen(true);
    }
  };

  const applyClarification = index => runLocked(() => clarifyItem(index, clarifyDraft[index] || ""));

  const runPurchaseItems = (parsedItems, data = {}) => {
    if (!access.purchase) throw new Error("Для закупки нужен доступ к складу и расходам.");
    if (!Array.isArray(parsedItems) || !parsedItems.length) {
      reply(data.answer || "Укажите товар, количество и сумму закупки.");
      return;
    }
    const parsed = parsedItems.map(result => preparePurchase(result, items));
    const waiting = parsed.filter(p => p.questions.length);
    const ready = parsed.filter(p => !p.questions.length);
    setPaymentSource(expenseSource(data));
    setPendingPurchaseConfirmation({ items: ready, purchaseRef: newClientRef() });
    if (waiting.length) {
      setPendingItems(waiting);
      setClarifyModalOpen(true);
      reply("Нужно уточнить несколько деталей перед записью закупки.", { source: data.source });
    } else {
      reply("Проверьте закупку, затем нажмите «Записать закупку».", { source: data.source });
    }
  };

  // Выбор фото из камеры или галереи → сжимаем и кладём в поле ввода (ждёт «Отправить»).
  const handlePhotoFile = async (file, e) => {
    if (e?.target) e.target.value = "";
    setPhotoMenuOpen(false);
    if (!file) return;
    setPhotoParsing(true);
    try { setAttachedPhoto({ image: await compressImageToDataURL(file) }); }
    catch (err) { window.notify?.(err?.message || "Не удалось обработать фото", "error"); }
    finally { setPhotoParsing(false); }
  };

  // Фото накладной → распознавание → тот же поток закупки. Фото цепляем к расходу.
  const sendPhotoPurchase = async (hint) => {
    if (!attachedPhoto || !access.purchase) return;
    const { image: photo } = attachedPhoto;
    let jobId = attachedPhoto.hint === hint ? attachedPhoto.jobId : null;
    setAttachedPhoto(null);
    setInput("");
    // Показываем отправленное фото прямо в чате. В сообщение (и localStorage)
    // кладём лёгкое превью, а не тяжёлый оригинал — иначе забьётся квота.
    if (!jobId) {
      const preview = await shrinkDataURL(photo).catch(() => undefined);
      setMessages((p) => [...p, { role: "user", text: hint ? `Накладная — ${hint}` : "Накладная (фото)", image: preview }]);
    }
    try {
      if (!pageRef.current) return;
      // Recheck the existing job after a network interruption. Never restart
      // recognition automatically, even if the server has expired the job.
      const start = jobId ? null : await gPost(receiptPhotoPath, { image: photo, hint });
      jobId ||= start?.jobId;
      const res = jobId && (!start || start.status === "pending")
        ? await pollReceiptPhoto(jobId, !start, targetOpts, pageRef) : start;
      if (!pageRef.current) return;
      targetOpts();
      if (!res || !Array.isArray(res.items)) throw new Error("Сервер не подтвердил распознавание накладной.");
      jobId = null;
      const parsedItems = res.items;
      if (!parsedItems.length) {
        setMessages((p) => [...p, { role: "bot", text: res.note || "Не смогла разобрать накладную. Сфотографируйте чётче или впишите вручную." }]);
        return;
      }
      purchasePhotoRef.current = photo; // прикрепим к расходу после сохранения
      setPendingPhoto(photo); // чтобы можно было открыть накладную из окна уточнений
      reply(`Накладная распознана${res.total ? ` на ${formatMoney(res.total)} ₽` : ""}.${res.note ? " " + res.note : ""}`);
      runPurchaseItems(parsedItems, res);
    } catch (e) {
      const retry = !e?.status || e.status >= 500;
      if (retry) {
        setAttachedPhoto({ image: photo, hint, jobId });
        setInput(hint);
      }
      const note = retry && jobId ? " Нажмите «Отправить», чтобы проверить результат без повторного распознавания." : "";
      reply((e?.message || "Не получилось распознать фото.") + note, { error: true });
    }
  };

  const send = async () => {
    if (busy.current || loading || photoParsing || contextLoading || !contextReady || contextError) return;
    const text = input.trim();
    if (text && !attachedPhoto && isClearChatCommand(text)) {
      setInput("");
      setClearConfirmOpen(true);
      return;
    }
    if (attachedPhoto) return runLocked(() => sendPhotoPurchase(text));
    if (!text) return;
    setInput("");
    setPhotoMenuOpen(false);
    setMessages(prev => [...prev, { role: "user", text }]);
    if (isCancelContextText(text) || (hasDraft && /^нет[.!]*$/iu.test(text))) {
      if (hasDraft) cancelDraft();
      else reply("Отменять нечего. Можете задать новый вопрос.");
      return;
    }
    if (hasDraft && isAssistantConfirmation(text)) {
      if (pendingItems.length) setClarifyModalOpen(true);
      else if (Object.values(weightOpen).some(Boolean)) reply("Сначала сохраните или закройте уточнение веса.");
      else await confirmDraft();
      return;
    }
    const purchaseSource = pendingPurchaseConfirmation && paymentCorrection(text);
    if (purchaseSource) {
      setPaymentSource(purchaseSource);
      reply("Источник оплаты закупки · " + SOURCE_LABELS[purchaseSource] + ". Проверьте черновик.", { source: "local", draftHint: true });
      return;
    }
    if (pendingItems.length) {
      const unresolved = pendingItems.filter(row => !row.resolved);
      if (unresolved.length !== 1 || text.endsWith("?")) {
        setClarifyModalOpen(true);
        reply("Откройте нужную позицию и введите уточнение. Для нового запроса отмените закупку.");
      } else {
        await runLocked(() => clarifyItem(pendingItems.indexOf(unresolved[0]), text));
      }
      return;
    }
    if (pendingPurchaseConfirmation) {
      if (Object.values(weightOpen).some(Boolean)) {
        reply("Сначала сохраните или закройте уточнение веса.");
      } else if (pendingPurchaseConfirmation.items.length === 1) {
        editPurchase(0, text);
      } else {
        setInput(text);
        reply("Нажмите «Изменить» у нужной позиции. Я подставлю ваше уточнение.");
      }
      return;
    }

    await runLocked(async () => {
      // A revision supersedes the older draft. Never confirm the old amount
      // after a failed correction, even if the next message is just «да».
      if (pendingAction) setPendingAction(null);
      const result = await askAssistant(gPost, text, messages, pendingAction);
      const { intent, source } = result;
      if (intent === "question" || intent === "clarify") {
        if (!result.answer?.trim()) throw new Error("Нет ответа. Попробуйте уточнить запрос.");
        reply(result.answer.trim(), { source });
      } else if (intent === "purchase") {
        runPurchaseItems(result.items, result);
      } else if (intent === "cancel") {
        resetDraft();
        reply("Ничего не записано.", { source });
      } else {
        try {
          const draft = assistantDraft(result, items, access);
          setPendingAction(draft);
          reply(result.revision || "Проверьте черновик и подтвердите действие или напишите, что изменить.", { source, draftHint: true });
        } catch (e) {
          reply(e.message, { source });
        }
      }
    });
  };

  const interactionBlocked = importOpen || loading || photoParsing || contextLoading || !contextReady || !!contextError;
  const examples = [
    ...(warehouseAccess ? [["Остатки", "Что заканчивается?"]] : []),
    ...(access.manager ? [["Продажи", "Выручка сегодня"], ["Топ", "Топ продаж за неделю"]] : []),
    ...(access.expense ? [["Расход", "Запиши расход такси 350 ₽"]] : []),
    ...(access.writeoff ? [["Списать", "Спиши 200 мл молока"]] : []),
    ...(access.menu_price ? [["Цена", "Измени цену латте 350 мл на 300 ₽"]] : []),
    ...(!access.manager ? [["Помощь", "Что ты умеешь?"]] : []),
  ];
  const suggestions = [
    "Что заканчивается на складе?",
    ...(access.manager ? ["Сравни выручку сегодня и вчера", "Что докупить на 5 латте 350 мл?", "Расход ИИ"] : []),
    ...(access.manager || userPages?.includes("/debts") ? ["Кто нам должен?"] : []),
    "Что ты умеешь?",
  ];
  const conversation = messages.map((message, index) => ({ message, index })).filter(({ message }) => message.text !== AI_WELCOME_MESSAGE.text);
  const draftMessage = (text) => {
    setInput(text);
    setContextOpen(false);
    inputRef.current?.focus();
  };
  const togglePanel = (key) => {
    setSidePanels((previous) => ({ ...previous, [key]: !previous[key] }));
  };

  return (
    <div className="assistant-page" ref={pageRef}>
      <header className="assistant-header">
        <div className="assistant-brand">
          <button type="button" className="assistant-icon-button" onClick={goBack} aria-label="Назад"><ArrowLeft size={19} /></button>
          <h1>Помощник</h1>
        </div>
        <div className="assistant-header-actions">
          {hasMultiPoints ? (
            <label className="assistant-workspace-selector"><MapPin size={16} /><Select aria-label="Точка помощника" value={point || ""} disabled={loading || photoParsing || contextLoading} onChange={(event) => { const point = points.find((point) => String(point.dataAccountId || point.id) === event.target.value); if (point) switchTargetPoint(point); }}>
              {points.map((point) => <option key={point.dataAccountId || point.id} value={point.dataAccountId || point.id}>{point.name}</option>)}
            </Select></label>
          ) : <span className="assistant-workspace-name"><MapPin size={14} />{targetName || "Текущая точка"}</span>}
          {warehouseAccess && <button type="button" className="assistant-icon-button assistant-context-toggle" title="Данные точки" aria-label="Данные точки" aria-expanded={contextOpen} onClick={() => setContextOpen((previous) => !previous)}><PanelLeft size={18} /></button>}
          <button type="button" className="assistant-icon-button" title="Обновить данные точки" aria-label="Обновить данные точки" disabled={loading || photoParsing || contextLoading} onClick={load}><RefreshCw size={17} className={contextLoading ? "animate-spin" : ""} /></button>
          <button type="button" className="assistant-icon-button" title="Очистить чат" aria-label="Очистить чат" disabled={loading || photoParsing} onClick={() => setClearConfirmOpen(true)}><Trash2 size={17} /></button>
          {warehouseAccess && <Link to="/warehouse" className="assistant-button assistant-header-warehouse"><Warehouse size={16} />Склад<ArrowLeft size={14} className="assistant-arrow-forward" /></Link>}
        </div>
      </header>
      {contextError && <div className="assistant-context-error" role="alert"><AlertTriangle size={17} /><span>{contextError}{contextReady ? " Показаны последние загруженные данные." : ""}</span><button type="button" disabled={contextLoading || loading || photoParsing} onClick={load}>Обновить</button></div>}
      <div className={warehouseAccess ? "assistant-layout" : "assistant-layout no-warehouse"}>
        {warehouseAccess && <AssistantContext suggestions={suggestions} targetName={targetName} contextOpen={contextOpen} onClose={() => setContextOpen(false)} sidePanels={sidePanels} onToggle={togglePanel} items={topItems} recent={recentAdded} loading={contextLoading} error={contextError} ready={contextReady} onDraft={draftMessage} />}
        <main className="assistant-conversation" aria-label="Диалог с помощником">
          {contextLoading && <div className="assistant-conversation-heading" role="status"><Loader2 size={14} className="animate-spin" />Загружаем данные точки…</div>}
          <div className={`assistant-thread ${conversation.length ? "has-messages" : ""}`} ref={messagesRef} role="log" aria-label="Переписка" aria-relevant="additions text" aria-busy={loading}>
            <div className="assistant-thread-content">
              {conversation.length ? conversation.map(({ message, index }) => <Message key={index} idx={index} msg={message} onCancelCard={cancelPurchaseCard} onAttachPhoto={onAttachPhoto} onDismissPhoto={onDismissPhoto} onOpenImage={setZoomImage} />) : access.manager && access.purchase ? <AssistantWelcome onDraft={draftMessage} draft={input} /> : (
                <div className="assistant-welcome">
                  <h2>Какой у вас вопрос?</h2>
                  <p>Помощник учитывает ваши права и данные выбранной точки.</p>
                  <div className="assistant-quick-prompts">
                    {examples.map(([label, prompt]) => <button key={prompt} type="button" onClick={() => draftMessage(prompt)}><span>{label}</span><span>{prompt}</span></button>)}
                  </div>
                </div>
              )}
              {loading && <div className="assistant-thinking" role="status"><Loader2 size={17} className="animate-spin" /><span>Проверяю данные и готовлю ответ…</span></div>}
              <div ref={bottomRef} />
            </div>
          </div>
          <div className="assistant-compose-shell">
            <div className="assistant-compose-content">
              <div className="assistant-pending-area">
              {pendingAction && (
                <section className="assistant-purchase-review assistant-action" aria-label="Подтверждение действия">
                  <p>{pendingAction.title} · {targetName}</p>
                  <strong>{pendingAction.summary}</strong>
                  {pendingAction.details.map((line, i) => <p key={i}>{line}</p>)}
                  {pendingAction.paymentSource && <PaymentSource value={pendingAction.paymentSource} disabled={loading}
                    onChange={value => setPendingAction(prev => ({ ...prev, paymentSource: value }))} />}
                  <div className="assistant-purchase-actions">
                    <button type="button" onClick={confirmDraft} disabled={interactionBlocked || !!input.trim()} className="workspace-primary">{pendingAction.confirm}</button>
                    <button type="button" onClick={cancelDraft} disabled={loading} className="assistant-button">Отмена</button>
                  </div>
                </section>
              )}
              {pendingPurchaseConfirmation?.items?.length > 0 && !pendingItems.length && (
                <div className="assistant-purchase-review">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <p className="min-w-0 text-xs font-semibold text-(color:--ui-accent)">
                      Проверьте закупку · {targetName}
                    </p>
                    {pendingPhoto && (
                      <button type="button" onClick={() => setZoomImage(pendingPhoto)}
                        className="flex shrink-0 items-center gap-1 rounded-full bg-(--ui-field) px-2.5 py-1 text-[11px] font-semibold text-(color:--ui-accent) transition hover:bg-(--surface-hover)">
                        <ImagePlus size={12} strokeWidth={2.6} /> Фото
                      </button>
                    )}
                  </div>
                  <div className="assistant-purchase-list">
                    {pendingPurchaseConfirmation.items.map((x, i) => {
                      const nm = normalizeProductEntityName(x.form?.name || x.payload?.name || x.result?.name || "товар");
                      const tgt = x.matched ? `прибавить к «${normalizeProductEntityName(x.matched.name)}»` : "создать новый";
                      return (
                        <div key={i} className="rounded-[var(--ui-radius)] bg-(--ui-field) px-3 py-2">
                          <p className="text-[13px] font-semibold text-(color:--text)">{nm} — {formatMoney(x.computed.quantity)} {unitLabel(x.computed.unit)}</p>
                          <p className="text-[11px] font-bold text-(color:--text-muted)">{num(x.payload?.price) > 0 ? `${formatMoney(x.payload.price)} ₽ · ` : ""}{tgt}</p>
                          <button type="button" className="assistant-text-button assistant-edit-item"
                            disabled={interactionBlocked || Object.values(weightOpen).some(Boolean)}
                            onClick={() => editPurchase(i, input.trim())}>
                            <Pencil size={12} /> Изменить
                          </button>
                          {x.result?.assumedWeight && (
                            <p className="mt-1 inline-flex items-center rounded-md bg-(--ui-field) px-1.5 py-0.5 text-[10px] font-semibold text-[color-mix(in_oklab,var(--color-amber-400)_70%,var(--text))]">≈ вес по среднему{x.result?.assumedNote && x.result.assumedNote !== "уточнено" ? ` · ${x.result.assumedNote}` : ""}</p>
                          )}
                          {x.result?.assumedNote === "уточнено" && (
                            <p className="mt-1 inline-flex items-center gap-1 rounded-md bg-(--ui-field) px-1.5 py-0.5 text-[10px] font-semibold text-[color-mix(in_oklab,var(--color-emerald-400)_70%,var(--text))]"><Check size={11} strokeWidth={3} /> вес уточнён</p>
                          )}
                          {canClarifyWeight(x) && (
                            weightOpen[i] ? (
                              <div className="assistant-weight-editor">
                                <input type="text" inputMode="decimal" autoFocus value={weightDraft[i] ?? ""}
                                  onChange={(e) => setWeightDraft((p) => ({ ...p, [i]: e.target.value }))}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter") { e.preventDefault(); applyItemWeight(i); }
                                    if (e.key === "Escape") { setWeightOpen((p) => { const n = { ...p }; delete n[i]; return n; }); }
                                  }}
                                  placeholder={`${unitLabel(x.computed.unit)} в 1 шт`}
                                  className="w-28 rounded-lg border border-(--border) bg-(--ui-field) px-2 py-1 text-[11px] font-bold text-(color:--text) outline-none focus:border-(--ui-accent)" />
                                <button type="button" onClick={() => applyItemWeight(i)}
                                  className="rounded-lg bg-(--brand-soft) px-2.5 py-1 text-[11px] font-semibold text-(color:--ui-accent) outline-none transition hover:bg-(--surface-hover)">Сохранить</button>
                                <button type="button" onClick={() => setWeightOpen((p) => { const n = { ...p }; delete n[i]; return n; })} aria-label="Отмена"
                                  className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-(--ui-field) text-(color:--text-muted) transition hover:bg-(--surface-hover) hover:text-(color:--text)"><X size={12} strokeWidth={2.6} /></button>
                              </div>
                            ) : (
                              <button type="button" onClick={() => setWeightOpen((p) => ({ ...p, [i]: true }))}
                                className={`mt-1.5 inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition  ${x.result?.assumedWeight ? "bg-(--ui-field) text-[color-mix(in_oklab,var(--color-amber-400)_70%,var(--text))] hover:bg-(--surface-hover)" : "bg-(--ui-field) text-(color:--text-muted) hover:bg-(--surface-hover)"}`}>
                                <Pencil size={11} strokeWidth={2.6} /> Уточнить {x.computed.unit === "ml" ? "объём" : "вес"}
                              </button>
                            )
                          )}
                        </div>
                      );
                    })}
                  </div>
                  <p className="assistant-purchase-total">В расходы · {formatMoney(purchaseTotal(pendingPurchaseConfirmation.items))} ₽</p>
                  <PaymentSource value={paymentSource} onChange={setPaymentSource} disabled={loading} />
                  <div className="assistant-purchase-actions">
                    <button
                      onClick={confirmDraft}
                      disabled={interactionBlocked || !!input.trim() || Object.values(weightOpen).some(Boolean)}
                      className="workspace-primary"
                    >
                      Записать закупку
                    </button>
                    <button
                      onClick={cancelDraft}
                      disabled={loading}
                      className="assistant-button"
                    >
                      Отмена
                    </button>
                  </div>
                </div>
              )}
              {pendingItems.length > 0 && (
                <div className="assistant-clarification-banner">
                  <span className="min-w-0 flex-1 text-xs font-semibold leading-snug text-[color-mix(in_oklab,var(--color-amber-400)_70%,var(--text))]">
                    Нужно уточнить {pendingItems.filter((x) => !x.resolved).length} {pluralPositions(pendingItems.filter((x) => !x.resolved).length, ["позицию", "позиции", "позиций"])}
                  </span>
                  <button
                    onClick={() => setClarifyModalOpen(true)}
                    className="min-h-[40px] shrink-0 rounded-full bg-(--ui-field) px-3 py-2 text-xs font-semibold text-[color-mix(in_oklab,var(--color-amber-400)_70%,var(--text))] transition hover:bg-(--surface-hover)"
                  >
                    Заполнить
                  </button>
                  <button
                    onClick={cancelDraft} disabled={loading}
                    className="min-h-[40px] shrink-0 rounded-full border border-(--border) bg-(--ui-field) px-3 py-2 text-xs font-bold text-(color:--text) transition hover:bg-(--surface-hover)"
                  >
                    Отменить
                  </button>
                </div>
              )}

              </div>
              {conversation.length > 0 && !hasDraft && !attachedPhoto && (
                <div className="assistant-quick-prompts" role="group" aria-label="Примеры запросов">
                  {examples.map(([label, prompt]) => (
                    <button type="button" key={prompt} onClick={() => draftMessage(prompt)} title={prompt}>
                      <span>{label}</span><span>{prompt}</span>
                    </button>
                  ))}
                </div>
              )}
              {attachedPhoto && <div className="assistant-attachment">
                <button type="button" onClick={() => setZoomImage(attachedPhoto.image)} aria-label="Посмотреть прикреплённую накладную"><img src={attachedPhoto.image} alt="Прикреплённая накладная" /></button>
                <span><strong>Накладная прикреплена</strong><small>{attachedPhoto.jobId
                  ? input.trim() === attachedPhoto.hint ? "Проверим готовность без нового запроса к ИИ" : "Изменение комментария запустит новое распознавание"
                  : "Распознавание фото у провайдера может быть платным"}</small></span>
                <button type="button" className="assistant-icon-button" disabled={loading || photoParsing} onClick={() => setAttachedPhoto(null)} aria-label="Убрать фото"><X size={16} /></button>
              </div>}
              <div className="assistant-composer">
                <textarea ref={inputRef} aria-label="Сообщение помощнику" value={input} onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); } }} placeholder={attachedPhoto ? "Комментарий к накладной…" : pendingAction?.intent === "expense" ? "Например, «сумма 500» или «с карты»" : pendingAction ? "Что изменить в черновике?" : pendingItems.length ? "Уточните данные закупки…" : "Задайте вопрос или опишите задачу…"} rows={1} disabled={loading || photoParsing} />
                <div className="assistant-composer-toolbar">
                  {access.purchase && !hasDraft && <div className="assistant-photo-control">
                    <button type="button" className="assistant-attach-button" aria-label="Прикрепить фото" aria-expanded={photoMenuOpen} aria-controls="assistant-photo-menu" disabled={interactionBlocked} onClick={() => setPhotoMenuOpen((previous) => !previous)}>{photoParsing ? <Loader2 size={18} className="animate-spin" /> : <ImagePlus size={18} />}<span>Фото накладной</span></button>
                    {photoMenuOpen && <><button type="button" className="assistant-photo-menu-backdrop" aria-label="Закрыть меню фото" onClick={() => setPhotoMenuOpen(false)} /><div className="assistant-photo-menu" id="assistant-photo-menu" role="group" aria-label="Выбор фото"><label className="assistant-file-option"><Camera size={17} />Сфотографировать<input type="file" accept="image/*" capture="environment" aria-label="Сфотографировать накладную" onChange={(event) => handlePhotoFile(event.target.files?.[0], event)} /></label><label className="assistant-file-option"><Images size={17} />Выбрать из галереи<input type="file" accept="image/*" aria-label="Выбрать фото накладной" onChange={(event) => handlePhotoFile(event.target.files?.[0], event)} /></label></div></>}
                  </div>}
                  {canImport && !hasDraft && !attachedPhoto && <button type="button" className="assistant-attach-button assistant-import"
                    aria-label="Импорт меню" title="Импорт меню из PDF, CSV, Excel, Word или фото"
                    disabled={interactionBlocked} onClick={() => {
                      if ((getCurrentWorkspace()?.dataAccountId || getSession()?.dataAccountId) !== point) {
                        reply("Активная точка изменилась. Перейдите в нужную точку и откройте импорт заново.");
                        return;
                      }
                      setPhotoMenuOpen(false);
                      setImportOpen(true);
                    }}><FileUp size={18} /><span>Импорт меню</span></button>}
                  <button type="button" className="assistant-send workspace-primary" onClick={() => send()} disabled={interactionBlocked || (!input.trim() && !attachedPhoto)} aria-label="Отправить сообщение">{loading ? <Loader2 size={17} className="animate-spin" /> : <Send size={17} />}<span>Отправить</span></button>
                </div>
              </div>
              <div className="assistant-compose-note">
                <span><MapPin size={13} />{targetName || "Текущая точка"}</span>
                <span><kbd>Enter</kbd> отправить <kbd>Shift + Enter</kbd> новая строка</span>
              </div>
              {historyWarning && <p className="assistant-history-warning" role="status">{historyWarning}</p>}
            </div>
          </div>
        </main>
      </div>
      {importOpen && canImport && <MenuImportModal onClose={() => setImportOpen(false)} onImported={async () => {
        reply(`Меню точки «${targetName}» обработано. Результат импорта доступен в открытом окне.`);
        await load();
      }} />}
      {clarifyModalOpen && pendingItems.length > 0 && (
        <div
          className="assistant-dialog-overlay"
          onClick={() => setClarifyModalOpen(false)}
          role="dialog"
          aria-label="Уточнения по закупке"
        >
          <div
            className="assistant-dialog-panel"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-(--border) px-4 py-3">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-(color:--text)">Нужно уточнить</p>
                <p className="truncate text-[11px] font-bold text-[color-mix(in_oklab,var(--color-amber-400)_70%,var(--text))]">
                  {pendingItems.filter((x) => !x.resolved).length} {pluralPositions(pendingItems.filter((x) => !x.resolved).length, ["позиция", "позиции", "позиций"])} · запись после подтверждения
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {pendingPhoto && (
                  <button type="button" onClick={() => setZoomImage(pendingPhoto)}
                    className="flex items-center gap-1 rounded-full bg-(--ui-field) px-3 py-1.5 text-[11px] font-semibold text-(color:--ui-accent) transition hover:bg-(--surface-hover)">
                    <ImagePlus size={13} strokeWidth={2.6} /> Фото
                  </button>
                )}
                <button type="button" onClick={() => setClarifyModalOpen(false)} aria-label="Свернуть"
                  className="flex h-9 w-9 items-center justify-center rounded-full bg-(--ui-field) text-(color:--text-muted) transition hover:bg-(--surface-hover)">
                  <X size={18} strokeWidth={2.4} />
                </button>
              </div>
            </div>

            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain p-3">
              {pendingItems.map((x, i) => {
                const nm = normalizeProductEntityName(x.result?.name || x.form?.name || x.payload?.name || "товар") || "Товар";
                const q = normalizeQuestionText(x.questions || x.result?.questions) || (editingPurchase
                  ? x.computed.detail + " · " + formatMoney(x.payload.price) + " ₽. Что изменить?"
                  : "Уточните данные по позиции.");
                if (x.resolved) {
                  return (
                    <div key={i} className="rounded-[var(--ui-radius-lg)] border border-(--border) bg-(--surface) px-3.5 py-3">
                      <p className="text-[14px] font-semibold text-(color:--text)">{nm} — {x.computed?.quantity} {unitLabel(x.computed?.unit)}</p>
                      <p className="mt-1 inline-flex items-center gap-1 rounded-md bg-(--ui-field) px-1.5 py-0.5 text-[10px] font-semibold text-[color-mix(in_oklab,var(--color-emerald-400)_70%,var(--text))]"><Check size={11} strokeWidth={3} /> уточнено</p>
                    </div>
                  );
                }
                const open = !!clarifyOpen[i];
                return (
                  <div key={i} className="rounded-[var(--ui-radius-lg)] border border-(--border) bg-(--ui-field) px-3.5 py-3">
                    <p className="text-[14px] font-semibold text-(color:--text)">{nm}</p>
                    <p className="mt-1 whitespace-pre-line text-[12px] font-bold leading-snug text-[color-mix(in_oklab,var(--color-amber-400)_70%,var(--text))]">{q}</p>
                    {!open ? (
                      <button type="button" onClick={() => setClarifyOpen((p) => ({ ...p, [i]: true }))}
                        className="mt-2.5 rounded-[var(--ui-radius)] bg-(--ui-field) px-4 py-2 text-[12px] font-semibold text-[color-mix(in_oklab,var(--color-amber-400)_70%,var(--text))] outline-none transition hover:bg-(--surface-hover)">
                        Уточнить
                      </button>
                    ) : (
                      <div className="mt-2.5 space-y-2">
                        <input
                          type="text"
                          autoFocus
                          value={clarifyDraft[i] ?? ""}
                          onChange={(e) => setClarifyDraft((p) => ({ ...p, [i]: e.target.value }))}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") { e.preventDefault(); applyClarification(i); }
                            if (e.key === "Escape") { setClarifyOpen((p) => { const n = { ...p }; delete n[i]; return n; }); }
                          }}
                          aria-label="Уточнение позиции"
                          placeholder={editingPurchase ? "Например, 450 ₽ или 2 кг" : "Например, пекинская капуста или 250 г"}
                          disabled={interactionBlocked}
                          className="w-full rounded-[var(--ui-radius)] border border-(--border) bg-(--ui-field) px-3 py-2.5 text-[13px] font-bold text-(color:--text) outline-none transition placeholder:text-(color:--text-muted) focus:border-(--ui-accent) disabled:opacity-50"
                        />
                        <div className="flex gap-2">
                          <button type="button" onClick={() => applyClarification(i)} disabled={interactionBlocked || !clarifyDraft[i]?.trim()}
                            className="flex-1 rounded-[var(--ui-radius)] bg-(--ui-primary-bg) px-4 py-2.5 text-[12px] font-semibold text-(color:--ui-primary-ink) outline-none transition disabled:opacity-50">
                            {loading ? "Обрабатываю…" : "Готово"}
                          </button>
                          <button type="button" onClick={() => setClarifyOpen((p) => { const n = { ...p }; delete n[i]; return n; })}
                            className="rounded-[var(--ui-radius)] border border-(--border) bg-(--ui-field) px-4 py-2.5 text-[12px] font-semibold text-(color:--text) transition hover:bg-(--surface-hover)">
                            Скрыть
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="flex shrink-0 gap-2 border-t border-(--border) p-3">
              <button type="button"
                onClick={editingPurchase ? () => { setPendingItems([]); setClarifyDraft({}); } : cancelDraft} disabled={loading}
                className="flex-1 rounded-[var(--ui-radius)] border border-(--border) bg-(--ui-field) px-4 py-2.5 text-[12px] font-semibold text-[color-mix(in_oklab,var(--color-rose-400)_70%,var(--text))] transition hover:bg-(--surface-hover)">
                {editingPurchase ? "Оставить как было" : "Отменить всё"}
              </button>
              <button type="button" onClick={() => setClarifyModalOpen(false)}
                className="flex-1 rounded-[var(--ui-radius)] border border-(--border) bg-(--surface) px-4 py-2.5 text-[12px] font-semibold text-(color:--text) transition hover:bg-(--surface-hover)">
                Свернуть
              </button>
            </div>
          </div>
        </div>
      )}

      {zoomImage && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center bg-black/85 p-4"
          onClick={() => setZoomImage(null)}
          role="dialog"
          aria-label="Просмотр фото"
        >
          <img src={zoomImage} alt="Отправленное фото" className="max-h-full max-w-full rounded-[var(--ui-radius-lg)] object-contain" onClick={(e) => e.stopPropagation()} />
          <button type="button" onClick={() => setZoomImage(null)} aria-label="Закрыть"
            className="absolute right-4 top-4 flex h-11 w-11 items-center justify-center rounded-full bg-(--ui-field) text-(color:--text) transition hover:bg-(--surface-hover)">
            <X size={22} strokeWidth={2.4} />
          </button>
        </div>
      )}

      {clearConfirmOpen && <div className="assistant-dialog-overlay" onClick={() => setClearConfirmOpen(false)}><section className="assistant-dialog-panel assistant-clear-dialog" role="dialog" aria-modal="true" aria-labelledby="assistant-clear-title" onClick={(event) => event.stopPropagation()}><Trash2 size={28} /><h2 id="assistant-clear-title">Очистить переписку?</h2><p>Сообщения и незавершённые уточнения будут удалены из этого чата. Записанные закупки и расходы сохранятся.</p><div><button type="button" className="assistant-button" onClick={() => setClearConfirmOpen(false)}>Назад</button><button type="button" className="assistant-button assistant-danger" disabled={loading || photoParsing} onClick={() => { clearChat(); setClearConfirmOpen(false); }}>Очистить чат</button></div></section></div>}
    </div>
  );
}
