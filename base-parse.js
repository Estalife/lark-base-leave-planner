// Turn raw Lark Base field values into plain JS values.

// Plain text from strings, text segments, selects, and formula/lookup wrappers.
function textOf(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(textOf).join('');
  if (typeof v === 'object') {
    if ('value' in v) return textOf(v.value);
    if ('text' in v) return textOf(v.text);
    if ('name' in v) return textOf(v.name);
  }
  return '';
}

// Users ({ id: 'ou_...', name }) from a user field or a lookup of one.
function usersOf(v, out = []) {
  if (Array.isArray(v)) v.forEach((x) => usersOf(x, out));
  else if (v && typeof v === 'object') {
    if (typeof v.id === 'string' && v.id.startsWith('ou_')) out.push({ id: v.id, name: v.name || v.en_name || v.enName || v.id });
    else if ('users' in v) usersOf(v.users, out);
    else if ('value' in v) usersOf(v.value, out);
  }
  return out;
}

function numberOf(v) {
  const t = typeof v === 'number' ? v : textOf(v);
  if (t === '' || t === null) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

// Dates: date fields hold millisecond timestamps; date formulas return spreadsheet
// serial day numbers (days since 1899-12-30). Returns 'YYYY-MM-DD' in `tz`.
function dateOf(v, tz) {
  const n = numberOf(v);
  if (n === null) return '';
  if (n < 1e8) { // serial day number: a calendar date, no time zone
    return new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 86400000).toISOString().slice(0, 10);
  }
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(n));
}

module.exports = { textOf, usersOf, numberOf, dateOf };
