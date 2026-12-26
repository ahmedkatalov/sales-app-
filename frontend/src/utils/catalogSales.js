import { businessISO, num } from "./format.js";
import { roundMoney } from "./checkout.js";

export function catalogSalesPath() {
  const today = businessISO();
  return `/sales?from=${today.slice(0, 7)}-01&to=${today}`;
}

// Одна выборка и одна формула для карточек, общего итога и графика.
// Старые серверы возвращали только суммы строк до скидки.
export function catalogSales(sales, month) {
  const byId = new Map(), byName = new Map(), byDay = new Map();
  let quantity = 0, revenue = 0, cost = 0;
  for (const sale of sales) {
    const created = new Date(sale.createdAt || sale.created_at);
    if (!Number.isFinite(created.getTime())) continue;
    const day = businessISO(created);
    if (!day.startsWith(month)) continue;
    const items = Array.isArray(sale.items) ? sale.items : sale.qty != null || sale.quantity != null ? [sale] : [];
    const subtotal = num(sale.subtotal);
    let net = 0, dayCost = 0;
    for (const item of items) {
      const qty = num(item.qty ?? item.quantity ?? item.count ?? 1);
      if (qty <= 0) continue;
      const gross = num(item.total ?? num(item.price) * qty);
      const lineRevenue = num(item.netTotal ?? (subtotal > 0 && sale.total != null ? gross * sale.total / subtotal : gross));
      const lineCost = num(item.cost) * qty;
      quantity += qty;
      dayCost += lineCost;
      net += lineRevenue;

      // Разовая позиция «Чай» не должна увеличивать продажи товара с тем же именем.
      const id = num(item.productId || item.product_id);
      if (id <= 0 && ["Доп. позиция", "Заказ с сайта"].includes(item.type)) continue;
      const bucket = id > 0 ? byId : byName;
      const key = id > 0 ? id : String(item.name || item.productName || item.product_name || "").trim().toLowerCase();
      if (!key) continue;
      const entry = bucket.get(key) || { quantity: 0, revenue: 0, cost: 0 };
      entry.quantity += qty;
      entry.revenue += lineRevenue;
      entry.cost += lineCost;
      bucket.set(key, entry);
    }
    const paid = roundMoney(num(sale.total ?? net));
    revenue += paid;
    cost += dayCost;
    const summary = byDay.get(day) || { revenue: 0, cost: 0 };
    summary.revenue += paid;
    summary.cost += dayCost;
    byDay.set(day, summary);
  }
  // Сырьё может стоить доли копейки. Как в отчёте продаж, округляем
  // себестоимость только после суммирования по товару, дню или месяцу.
  for (const bucket of [byId, byName]) {
    for (const entry of bucket.values()) {
      entry.revenue = roundMoney(entry.revenue);
      entry.cost = roundMoney(entry.cost);
    }
  }
  revenue = roundMoney(revenue);
  cost = roundMoney(cost);
  return {
    byId, byName, monthTotals: { quantity, revenue, cost, cleanProfit: roundMoney(revenue - cost) },
    dailyProfit: [...byDay.keys()].sort().map(day => {
      const summary = byDay.get(day);
      return { day, profit: roundMoney(roundMoney(summary.revenue) - roundMoney(summary.cost)) };
    }),
  };
}
