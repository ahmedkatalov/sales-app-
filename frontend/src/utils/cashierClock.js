export const DEFAULT_RESET = "07:00";

export function cashierTime(value) {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : DEFAULT_RESET;
}

// The device's local civil time is also used while offline. Move the calendar
// day instead of adding 24 hours, so a change of UTC offset doesn't shift it.
export function cashierWindow(value, now = Date.now(), utcOffsetMinutes = null) {
  const [hours, minutes] = cashierTime(value).split(":").map(Number);
  if (Number.isInteger(utcOffsetMinutes)) {
    const offset = (hours * 60 + minutes - utcOffsetMinutes) * 60000;
    const start = Math.floor((now - offset) / 86400000) * 86400000 + offset;
    return { start, end: start + 86400000 };
  }
  const date = new Date(now);
  date.setHours(hours, minutes, 0, 0);
  if (date.getTime() > now) {
    date.setDate(date.getDate() - 1);
    date.setHours(hours, minutes, 0, 0);
  }
  const start = date.getTime();
  date.setDate(date.getDate() + 1);
  date.setHours(hours, minutes, 0, 0);
  return { start, end: date.getTime() };
}

export function validCashierProfile(profile, { point, user, resetTime, utcOffsetMinutes, now = Date.now() }) {
  if (!profile?.id || !point || !user || !Number.isFinite(profile.selectedAt)) return false;
  return String(profile.pointId) === String(point) && String(profile.selectedBy) === String(user)
    && profile.selectedAt <= now && profile.selectedAt >= cashierWindow(resetTime, now, utcOffsetMinutes).start;
}
