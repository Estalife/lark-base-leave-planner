// Text and date formatting shared by the pages and the server.
const test = require('node:test');
const assert = require('node:assert/strict');
const I = require('../public/i18n.js');

test('English and Chinese have the same text keys', () => {
  const en = Object.keys(I.STRINGS.en).sort();
  const zh = Object.keys(I.STRINGS.zh).sort();
  assert.deepEqual(en.filter((k) => !zh.includes(k)), [], 'missing in Chinese');
  assert.deepEqual(zh.filter((k) => !en.includes(k)), [], 'missing in English');
});

test('every key the code uses exists', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(__dirname, '..');
  const files = ['server.js', 'entitlements.js', ...fs.readdirSync(path.join(root, 'public'))
    .filter((f) => /\.(js|html)$/.test(f) && f !== 'i18n.js').map((f) => 'public/' + f)];
  const src = files.map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
  // Calls like T('apply.total'), tr(lang, 'srv.x'), translate(lang, 'x'), key: 'val.x'.
  const used = new Set([...src.matchAll(/\b(?:T|t|tr|translate)\(\s*(?:[\w.]+\s*,\s*)?'([a-z]+\.[\w.]+)'/g)].map((m) => m[1]));
  // A key ending in '.' is a prefix joined with a value at run time (e.g. 'appr.done.' + action).
  const missing = [...used].filter((k) => (k.endsWith('.')
    ? !Object.keys(I.STRINGS.en).some((x) => x.startsWith(k)) : !(k in I.STRINGS.en)));
  assert.ok(used.size > 50, `found only ${used.size} keys: the pattern no longer matches the code`);
  assert.deepEqual(missing, []);
});

test('translate: fills values and falls back to English, then the key', () => {
  const key = Object.keys(I.STRINGS.en).find((k) => typeof I.STRINGS.en[k] === 'string' && /\{\w+\}/.test(I.STRINGS.en[k]));
  const name = I.STRINGS.en[key].match(/\{(\w+)\}/)[1];
  assert.ok(I.translate('en', key, { [name]: 'XYZ' }).includes('XYZ'));
  assert.equal(I.translate('fr', 'form.am'), I.STRINGS.en['form.am']);
  assert.equal(I.translate('en', 'no.such.key'), 'no.such.key');
});

test('langOf: Chinese only for zh codes', () => {
  assert.equal(I.langOf('zh-CN'), 'zh');
  assert.equal(I.langOf('zh-TW,zh;q=0.9'), 'zh');
  assert.equal(I.langOf('en-US'), 'en');
  assert.equal(I.langOf('fr-FR'), 'en');
  assert.equal(I.langOf(undefined), 'en');
});

test('date: DD/MM/YYYY for days in every language, names for months', () => {
  assert.equal(I.date('en', '2026-12-28'), '28/12/2026');
  assert.equal(I.date('zh', '2026-12-28'), '28/12/2026');
  assert.equal(I.date('en', '2027-03-05', 'short'), '05/03/2027');
  assert.equal(I.date('zh', '2026-12-01', 'month'), 'Dec 2026');
  assert.equal(I.date('en', '2026-12-01', 'monthLong'), 'December 2026');
  assert.equal(I.date('en', ''), '');
  assert.deepEqual(I.weekdays(), ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
});

test('statusLabel and typeLabel', () => {
  assert.equal(I.statusLabel('zh', 'Approved'), '已批准');
  assert.equal(I.statusLabel('zh', 'pending approval'), I.statusLabel('zh', 'Pending Approval'));
  assert.equal(I.statusLabel('en', 'Something new'), 'Something new');
  assert.equal(I.statusInline('en', 'Approved'), 'approved');
  assert.equal(I.typeLabel('zh', 'Annual leave', { 'Annual leave': '年假' }), '年假');
  assert.equal(I.typeLabel('zh', 'Annual leave', {}), 'Annual leave');
  assert.equal(I.typeLabel('en', 'Annual leave', { 'Annual leave': '年假' }), 'Annual leave');
});
