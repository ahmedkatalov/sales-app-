import assert from 'node:assert/strict';
import test from 'node:test';
import { cashierAccounts, cashierChoices, validateProfileSetting } from '../src/utils/profile.js';

test('тёзки в разных логинах различимы по номеру кассы без изменения имени в чеке', () => {
  const choices = cashierChoices([{id: 5, name: 'Ахмед'}, {id: 7, name: 'Ахмед'}, {id: 8, name: 'Магомед'}]);
  assert.deepEqual(choices.map(c => c.displayName || c.name), ['Ахмед · №5', 'Ахмед · №7', 'Магомед']);
  assert.equal(choices[0].name, 'Ахмед');
});

test('cashier assignment lists only worker logins at the selected point', () => {
  const users = [
    { id: 20, username: 'Кухня', role: 'worker', dataAccountId: 10 },
    { id: '21', username: 'Бар', role: 'workspace', dataAccountId: 15 },
    { id: 22, username: 'Смена', role: 'worker', dataAccountId: 15 },
    { id: 23, username: 'Админ', role: 'branch_admin', dataAccountId: 10 },
    { id: 24, username: 'Вечер', role: 'worker', dataAccountId: 15 },
  ];
  const access = [
    { userId: 20, role: 'worker', dataAccountId: 10 },
    { userId: 21, role: 'worker', dataAccountId: '10' },
    { userId: 22, role: 'branch_admin', dataAccountId: 10 },
    { userId: 23, role: 'worker', dataAccountId: 10 },
    { userId: 24, role: 'worker', dataAccountId: 11 },
    { userId: 25, role: 'worker', dataAccountId: 10 },
  ];
  assert.deepEqual(cashierAccounts(users, access, 10), [
    { id: 21, username: 'Бар' },
    { id: 20, username: 'Кухня' },
  ]);
  assert.deepEqual(cashierAccounts(users, null, 10), [{ id: 20, username: 'Кухня' }]);
  assert.deepEqual(cashierAccounts(null, access, 10), []);
});

test('cashier reset time keeps minutes and rejects malformed settings', () => {
  for (const resetTime of ['00:00', '07:00', '07:43', '23:59']) {
    assert.deepEqual(validateProfileSetting('/settings/cashier', { resetTime }), { resetTime });
  }
  for (const resetTime of ['7:00', '24:00', '12:60', '', null, undefined, 7]) {
    assert.throws(() => validateProfileSetting('/settings/cashier', { resetTime }));
  }
});
