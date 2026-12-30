// The server groups receipts by local wall time. Use the same offset on a
// tablet in another time zone. Older servers only supply dayStartHour.
const clockPart = n => String(n).padStart(2, "0");
const minute = 60000;

export function businessSettings(value = {}) {
  const { dayStartHour, dayStartMinute, opensAt, closesAt, utcOffsetMinutes } = value;
  return {
    dayStartHour: Number.isInteger(dayStartHour) && dayStartHour >= 0 && dayStartHour < 24 ? dayStartHour : 0,
    dayStartMinute: Number.isInteger(dayStartMinute) && dayStartMinute >= 0 && dayStartMinute < 60 ? dayStartMinute : 0,
    opensAt: opensAt || "",
    closesAt: closesAt || "",
    utcOffsetMinutes: Number.isInteger(utcOffsetMinutes) && Math.abs(utcOffsetMinutes) <= 14 * 60 ? utcOffsetMinutes : null,
  };
}

let current = businessSettings();
export function configureBusinessDay(settings) {
  current = businessSettings(settings);
}
export const setDayStartHour = h => configureBusinessDay({ dayStartHour: Math.trunc(Number(h)) });
export const getDayStartHour = () => current.dayStartHour;
export const getDayStartMinute = () => current.dayStartMinute;

// UTC getters on this shifted value yield the point's clock components.
// Never persist it as a timestamp or use it for elapsed time.
export function pointClock(date, settings = current) {
  return new Date(date.getTime() + (settings.utcOffsetMinutes ?? -date.getTimezoneOffset()) * minute);
}

// A printed receipt always shows the actual time of sale, including after midnight.
const stamp = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", dateStyle: "short", timeStyle: "short" });
export function receiptTime(createdAt) {
  const date = new Date(createdAt);
  return Number.isFinite(date.getTime()) ? stamp.format(pointClock(date)) : "";
}

export function businessISO(date = new Date(), settings = current) {
  const wall = pointClock(date, settings);
  wall.setUTCMinutes(wall.getUTCMinutes() - settings.dayStartHour * 60 - settings.dayStartMinute);
  return wall.toISOString().slice(0, 10);
}

export function businessDayAt(date = new Date(), settings = current) {
  const { dayStartHour, dayStartMinute, opensAt, closesAt, utcOffsetMinutes } = settings;
  const today = businessISO(date, settings);
  const previous = new Date(today + "T00:00:00Z");
  previous.setUTCDate(previous.getUTCDate() - 1);
  const clock = pointClock(date, settings).toISOString().slice(11, 16);
  const outsideHours = !!(opensAt && closesAt && opensAt !== closesAt) &&
    (opensAt < closesAt ? clock < opensAt || clock >= closesAt : clock >= closesAt && clock < opensAt);
  return {
    today, yesterday: previous.toISOString().slice(0, 10),
    resetAt: clockPart(dayStartHour) + ":" + clockPart(dayStartMinute),
    opensAt, closesAt, outsideHours, utcOffsetMinutes,
  };
}

export const clockKey = point => "sales_app_business_day_" + point;
export function cachedBusinessDay(point) {
  try {
    const raw = JSON.parse(localStorage.getItem(clockKey(point)));
    if (Number.isInteger(raw?.dayStartHour)) return businessSettings(raw);
  } catch { /* Storage is optional on shared and private devices. */ }
  return null;
}
