// Reading raw Lark Base cell values.
const test = require('node:test');
const assert = require('node:assert/strict');
const { textOf, usersOf, numberOf, dateOf } = require('../base-parse.js');

test('textOf: plain text from the shapes Lark returns', () => {
  assert.equal(textOf('Annual leave'), 'Annual leave');
  assert.equal(textOf(12), '12');
  assert.equal(textOf([{ type: 'text', text: 'Hello ' }, { type: 'text', text: 'world' }]), 'Hello world');
  assert.equal(textOf({ type: 3, value: ['Approved'] }), 'Approved'); // lookup / formula wrapper
  assert.equal(textOf({ name: 'Option' }), 'Option');
  assert.equal(textOf(null), '');
  assert.equal(textOf(undefined), '');
});

test('usersOf: people from user fields and lookups', () => {
  assert.deepEqual(usersOf([{ id: 'ou_a', name: 'Mei' }, { id: 'ou_b', en_name: 'Raj' }]),
    [{ id: 'ou_a', name: 'Mei' }, { id: 'ou_b', name: 'Raj' }]);
  assert.deepEqual(usersOf({ type: 11, value: [{ id: 'ou_a', name: 'Mei' }] }), [{ id: 'ou_a', name: 'Mei' }]);
  assert.deepEqual(usersOf({ users: [{ id: 'ou_c' }] }), [{ id: 'ou_c', name: 'ou_c' }]);
  assert.deepEqual(usersOf([{ id: 'oc_group', name: 'A chat' }]), []); // not a user
  assert.deepEqual(usersOf(null), []);
});

test('numberOf: numbers, numeric text, and blanks', () => {
  assert.equal(numberOf(1.5), 1.5);
  assert.equal(numberOf('12'), 12);
  assert.equal(numberOf({ type: 2, value: [3] }), 3);
  assert.equal(numberOf(''), null);
  assert.equal(numberOf('abc'), null);
  assert.equal(numberOf(null), null);
});

test('dateOf: millisecond dates in the time zone, serial days from formulas', () => {
  const sgMidnight = Date.parse('2027-03-25T00:00:00+08:00'); // 24 Mar in UTC
  assert.equal(dateOf(sgMidnight, 'Asia/Singapore'), '2027-03-25');
  assert.equal(dateOf(sgMidnight, 'UTC'), '2027-03-24');
  assert.equal(dateOf(46471, 'Asia/Singapore'), '2027-03-25'); // spreadsheet serial day
  assert.equal(dateOf({ type: 5, value: [sgMidnight] }, 'Asia/Singapore'), '2027-03-25');
  assert.equal(dateOf(null, 'Asia/Singapore'), '');
});
