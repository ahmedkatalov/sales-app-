import { formatMoney } from "../utils/format";
import { receiptBrand, titleFont } from "../utils/receiptAppearance";
import { TEST_RECEIPT_NOTE, TEST_RECEIPT_TITLE } from "../utils/testReceipt";

const rubles = (value) => `${formatMoney(value)} ₽`;
const quantity = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 6 });
const receiptDate = new Intl.DateTimeFormat("ru-RU", { dateStyle: "short", timeStyle: "short" });

export default function ReceiptBody({ receipt, printable = false, testPaperLabel }) {
  const date = new Date(receipt.createdAt);
  const cash = receipt.paymentType === "cash";
  const hasCashGiven = cash && receipt.cashGiven > 0;
  return <article className={`purchase-receipt${testPaperLabel ? " purchase-receipt-test" : ""}`}>
    <header>
      {receipt.shopName && <strong className="purchase-receipt-name" style={titleFont(receipt).html}>{receipt.shopName}</strong>}
      {testPaperLabel
        ? <p className="purchase-receipt-test-title">{TEST_RECEIPT_TITLE}</p>
        : printable && <p>Подтверждение покупки</p>}
      {testPaperLabel && receipt.testPointName && <p>Точка · {receipt.testPointName}</p>}
      <p>№{receipt.saleId}{Number.isFinite(date.getTime()) ? ` · ${receiptDate.format(date)}` : ""}</p>
      {receipt.employeeName && <p>Кассир · {receipt.employeeName}</p>}
      {testPaperLabel && <p>Формат бумаги · {testPaperLabel}</p>}
    </header>
    <ul className="purchase-receipt-items">
      {receipt.items.map((item, index) => <li key={index}>
        <div><strong>{item.name}</strong><small>{quantity.format(item.qty)} × {rubles(item.price)}</small></div>
        <span>{rubles(item.total)}</span>
      </li>)}
    </ul>
    <dl className="purchase-receipt-totals">
      {receipt.discountAmount > 0 && <>
        <div><dt>До скидки</dt><dd>{rubles(receipt.subtotal)}</dd></div>
        <div><dt>Скидка</dt><dd>−{rubles(receipt.discountAmount)}</dd></div>
      </>}
      <div className="purchase-receipt-paid"><dt>{testPaperLabel ? "К оплате" : "Оплачено"}</dt><dd>{rubles(receipt.total)}</dd></div>
      <div><dt>Способ оплаты</dt><dd>{cash ? "Наличные" : "Перевод"}</dd></div>
      {hasCashGiven && <>
        <div><dt>Получено</dt><dd>{rubles(receipt.cashGiven)}</dd></div>
        <div><dt>Сдача</dt><dd>{rubles(Math.max(0, receipt.cashGiven - receipt.total))}</dd></div>
      </>}
    </dl>
    {testPaperLabel && <p className="purchase-receipt-test-note">{TEST_RECEIPT_NOTE}</p>}
    {receipt.showBrand !== false && <small className="purchase-receipt-brand">{receiptBrand}</small>}
  </article>;
}
