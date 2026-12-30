// Локальная дата в формате YYYY-MM-DD (НЕ UTC). new Date(...).toISOString()
// на «локальной полуночи» уезжает на день назад в поясах UTC+, из-за чего
// пресет «Этот месяц» терял последний день месяца. Здесь вычитаем смещение,
// чтобы срез .slice(0,10) давал именно локальную календарную дату.
export const localISO = (d = new Date()) =>
  new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);

export { businessISO, getDayStartHour, setDayStartHour } from "./businessDay.js";

export const num = (value) => {
  if (value === null || value === undefined || value === "") return 0;
  return Number(String(value).replace(/\s/g, "").replace(",", ".")) || 0;
};

export const money = (value) => Number(value || 0);

// Безопасный массив: избавляет от повторяющегося `Array.isArray(x) ? x : []` перед .map/.reduce.
export const asArray = (v) => (Array.isArray(v) ? v : []);

// Целые числа показываем без копеек (300, а не 300,00),
// дробные — до 2 знаков без хвостовых нулей (0,06; 120,5).
export const formatMoney = (value) =>
  money(value).toLocaleString("ru-RU", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });

// Красивое имя для показа: «кричащие» названия ЗАГЛАВНЫМИ приводим к виду
// «С большой буквы» (первая заглавная, остальные строчные). Намеренный смешанный
// регистр не трогаем — только полностью верхний регистр. Данные не меняем,
// это только отображение.
export const prettyName = (value) => {
  const str = String(value ?? "").trim();
  if (!str) return str;
  const letters = str.replace(/[^\p{L}]/gu, "");
  const isShouty =
    letters.length >= 2 && letters === letters.toUpperCase() && letters !== letters.toLowerCase();
  if (!isShouty) return str;
  const lower = str.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
};
