export const DEFAULT_RESET = "07:00";

export function cashierTime(value) {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : DEFAULT_RESET;
}

// The device's local civil time is also used while offline. Move the calendar
// day instead of adding 24 hours, so a change of UTC offset doesn't shift it.
export function cashierWindow(value, now = Date.now()) {
  const [hours, minutes] = cashierTime(value).split(":").map(Number);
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

export function validCashierProfile(profile, { point, user, resetTime, now = Date.now() }) {
  if (!profile?.id || !point || !user || !Number.isFinite(profile.selectedAt)) return false;
  return String(profile.pointId) === String(point) && String(profile.selectedBy) === String(user)
    && profile.selectedAt <= now && profile.selectedAt >= cashierWindow(resetTime, now).start;
}
