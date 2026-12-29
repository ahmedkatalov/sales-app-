import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, Download } from "lucide-react";
import { prepareTitleFont, receiptBrand, shopFonts, shopSizes, titleFont } from "../utils/receiptAppearance";
import { downloadReceiptPdf, useReceiptPrinterSettings } from "../utils/receiptExport";
import { buildTestReceiptPdf } from "../utils/receiptPdf";
import { renderTestReceiptCanvases } from "../utils/receiptRaster";
import { pointTestReceipt } from "../utils/testReceipt";

function ReceiptSample({ receipt }) {
  const settings = useReceiptPrinterSettings();
  const roll = ["system", "usb-escpos", "serial"].includes(settings.printer) ? settings.paperWidth : settings.format;
  const [override, setOverride] = useState(null);
  const width = override ?? (["53", "58"].includes(String(roll)) ? 58 : 80);
  const label = `${width} мм`;
  const paper = useRef(null);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let current = true;
    // Use the printer's own layout and line breaks rather than scaling a DOM mock-up.
    prepareTitleFont(receipt).then(() => {
      if (!current) return;
      const [canvas] = renderTestReceiptCanvases(label, { width: width === 58 ? 384 : 576 }, receipt);
      paper.current.replaceChildren(canvas);
    }).catch(() => {
      if (current) paper.current.textContent = "Не удалось показать образец.";
    });
    return () => { current = false; };
  }, [label, receipt, width]);

  const download = async () => {
    setError("");
    setExporting(true);
    try {
      const file = await buildTestReceiptPdf(width, label, receipt);
      await downloadReceiptPdf(file, `receipt-${width}mm.pdf`);
    } catch (failure) {
      setError(failure.message || "Не удалось скачать образец.");
    } finally { setExporting(false); }
  };

  return <figure className="receipt-design-sample">
    <figcaption>
      <span>Предпросмотр</span>
      <div className="receipt-design-width" role="group" aria-label="Ширина образца">
        {[58, 80].map(mm => <button type="button" key={mm} aria-pressed={width === mm}
          onClick={() => setOverride(mm)}>{mm} мм</button>)}
      </div>
    </figcaption>
    <div ref={paper} className="receipt-design-paper" data-roll={width} role="img"
      aria-label={`Пробный чек · ${receipt.shopName} · ${label}${receipt.showBrand ? " · " + receiptBrand : ""}`} />
    <button className="receipt-design-download" type="button" onClick={download} disabled={exporting}>
      <Download size={15} aria-hidden="true" />{exporting ? "Готовим образец…" : "Скачать образец PDF"}
    </button>
    {error && <p className="pr-field-error" role="alert">{error}</p>}
  </figure>;
}

export default function ReceiptDesign({ fields, pointName, update }) {
  const id = useId();
  const { shopName, shopSize, shopFont, showBrand } = fields;
  const sample = useMemo(() => pointTestReceipt({ shopName, shopSize, shopFont, showBrand }, pointName),
    [shopName, shopSize, shopFont, showBrand, pointName]);

  return <section className="receipt-design" id="receipt-design" aria-labelledby={id}>
    <div className="receipt-design-form">
      <h3 id={id}>Оформление чека</h3>
      <label className="pr-label">
        Название на чеке
        <input value={shopName} maxLength={100} placeholder={pointName} aria-describedby={id + "-help"}
          onChange={event => update({ shopName: event.target.value })} />
      </label>
      <p className="receipt-design-help" id={id + "-help"}>Оставьте поле пустым, чтобы печатать название точки.</p>
      <fieldset>
        <legend>Шрифт названия</legend>
        <div className="receipt-design-fonts">
          {shopFonts.map(font => <label key={font.value}>
            <input type="radio" name="shopFont" checked={shopFont === font.value}
              value={font.value} onChange={() => update({ shopFont: font.value })} />
            <span style={titleFont({ shopFont: font.value }).html} aria-hidden="true">Аа</span>
            {font.label}
            {shopFont === font.value && <Check size={16} aria-hidden="true" />}
          </label>)}
        </div>
      </fieldset>
      <fieldset>
        <legend>Размер названия</legend>
        <div className="receipt-design-sizes">
          {shopSizes.map(size => <label key={size.value}>
            <input type="radio" name="shopSize" checked={shopSize === size.value}
              value={size.value} onChange={() => update({ shopSize: size.value })} />
            {size.label}
          </label>)}
        </div>
      </fieldset>
      <label className="receipt-design-signature">
        <input type="checkbox" checked={showBrand} onChange={event => update({ showBrand: event.target.checked })} />
        Подпись {receiptBrand} внизу чека
      </label>
      {fields.mode === "webhook" && <p className="pr-inline-note">Шрифт и подпись применяются к печати из кассы и PDF. Внешняя программа для ККТ использует свой шаблон.</p>}
    </div>
    <ReceiptSample receipt={sample} />
  </section>;
}
