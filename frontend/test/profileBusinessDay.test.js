import test from 'node:test';
import assert from 'node:assert/strict';
import {
  businessDayExample, businessDayForm, businessDayPayload, confirmBusinessDay, pointTimeLabel, validateProfileSetting,
} from '../src/utils/profile.js';

const read = value => validateProfileSetting('/settings/business-day', value);
const hours = { dayStartHour: 7, dayStartMinute: 0, opensAt: '08:00', closesAt: '01:00' };
const form = businessDayForm(hours);

test('hour-only settings load without assuming a schedule', () => {
  const saved = read({ dayStartHour: 7 });
  assert.deepEqual(businessDayForm(saved), { mode: 'none', start: '07:00', opensAt: '', closesAt: '' });
  assert.equal(pointTimeLabel(saved.utcOffsetMinutes), 'Время точки');
  assert.equal(pointTimeLabel(180), 'Время точки · UTC+03:00');
  assert.equal(pointTimeLabel(-210), 'Время точки · UTC-03:30');
  assert.equal(pointTimeLabel(0), 'Время точки · UTC+00:00');
});

test('daily, 24-hour and unset schedules keep a separate minute-precise reset', () => {
  const edited = { ...form, start: '07:45' };
  assert.deepEqual(businessDayPayload(edited), { ...hours, dayStartMinute: 45 });
  assert.deepEqual(businessDayPayload({ ...edited, mode: 'none' }),
    { dayStartHour: 7, dayStartMinute: 45, opensAt: '', closesAt: '' });
  assert.deepEqual(businessDayPayload({ ...edited, mode: 'always' }),
    { dayStartHour: 7, dayStartMinute: 45, opensAt: '00:00', closesAt: '00:00' });
  const allDay = { ...hours, closesAt: '08:00' };
  assert.equal(businessDayForm(allDay).mode, 'always');
  assert.deepEqual(businessDayPayload(businessDayForm(allDay)), allDay);
  assert.equal(businessDayPayload({ ...form, start: '' }), null);
  assert.equal(businessDayPayload({ ...form, opensAt: '' }), null);
});

test('example follows the last minute of each day and the actual time of the late sale', () => {
  const example = start => businessDayExample({ ...form, start });
  assert.equal(example('07:00').before, '06:59');
  assert.equal(example('00:00').before, '23:59');
  assert.equal(example('07:01').before, '07:00');
  assert.equal(example('07:00').lateTime, '02:00');
  assert.equal(example('02:01').lateDay, '10 мая');
  assert.equal(example('02:00').lateDay, '11 мая');
  assert.equal(example('00:00').lateDay, '11 мая');
  assert.equal(businessDayExample({ ...form, closesAt: '01:45' }).lateTime, '02:45');
});

test('reset during work or exactly at closing gives an advisory, without rejecting the input', () => {
  for (const start of ['00:30', '01:00', '08:00', '23:59']) {
    const changed = { ...form, start };
    assert.ok(businessDayExample(changed).warning);
    assert.ok(businessDayPayload(changed));
  }
  assert.equal(businessDayExample({ ...form, start: '01:01' }).warning, '');
  assert.equal(businessDayExample({ ...form, mode: 'always' }).warning, '');
  const day = { ...form, closesAt: '21:00' };
  assert.equal(businessDayExample(day).overnight, false);
  assert.ok(businessDayExample({ ...day, start: '12:00' }).warning);
  assert.equal(businessDayExample({ ...day, start: '21:01' }).warning, '');
});

test('reject invalid settings and incomplete or mismatched save confirmations', () => {
  for (const bad of [{ dayStartHour: 24 }, { dayStartMinute: -1 }, { dayStartMinute: 60 },
    { dayStartMinute: 7.5 }, { opensAt: '' }, { closesAt: '1:00' }, { opensAt: '23:60' }, { utcOffsetMinutes: 841 }]) {
    assert.throws(() => read({ ...hours, ...bad }));
  }
  const response = { ...hours, ok: true, utcOffsetMinutes: 180 };
  assert.deepEqual(confirmBusinessDay(response, hours), response);
  for (const bad of [{ ok: false }, { dayStartMinute: undefined }, { closesAt: '03:00' }, { utcOffsetMinutes: undefined }]) {
    assert.throws(() => confirmBusinessDay({ ...response, ...bad }, hours));
  }
});
