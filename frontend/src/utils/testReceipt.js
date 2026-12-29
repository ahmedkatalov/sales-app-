import { getCurrentWorkspace, getSession } from "../api.js";
import { receiptAppearance } from "./receiptAppearance.js";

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
  shopName: "Основная точка",
  paymentType: "cash",
  items,
  subtotal,
  discountAmount,
  total: subtotal - discountAmount,
  cashGiven: 1000,
};

export function pointTestReceipt(settings, pointName = getCurrentWorkspace()?.name || getSession()?.workspaceName) {
  const appearance = receiptAppearance(settings, pointName || TEST_RECEIPT.shopName);
  return {
    ...TEST_RECEIPT, ...appearance,
    testPointName: pointName && appearance.shopName !== pointName ? pointName : "",
  };
}
