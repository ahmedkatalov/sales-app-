import { getCurrentWorkspace, getSession } from "../api.js";

export const TEST_RECEIPT_TITLE = "Пробный чек";
export const TEST_RECEIPT_NOTE = "Тестовый заказ. Оплата не проводилась.";

const items = [
  { name: "Капучино", qty: 2, price: 180 },
  { name: "Круассан", qty: 1, price: 140 },
  { name: "Чай", qty: 1, price: 120 },
].map(item => ({ ...item, total: item.qty * item.price }));
const subtotal = items.reduce((sum, item) => sum + item.total, 0);
const discountAmount = 20;

export const TEST_RECEIPT = {
  saleId: "ТЕСТ-001",
  shopName: "Okvion Sales",
  paymentType: "cash",
  items,
  subtotal,
  discountAmount,
  total: subtotal - discountAmount,
  cashGiven: 1000,
};

export function pointTestReceipt() {
  const shopName = getCurrentWorkspace()?.name || getSession()?.workspaceName || TEST_RECEIPT.shopName;
  return { ...TEST_RECEIPT, shopName };
}
