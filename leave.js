// Small helpers used by the server: today's date and Base date values in the configured
// time zone (Singapore), and status-name lookup. Pure functions, no I/O.
//
// Dates are 'YYYY-MM-DD' strings.

const parse = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };

function todayIn(tz) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

// Base date fields hold millisecond timestamps. Store dates as local midnight.
function dateToMs(s, tz) {
  // Offset of tz at that date (Singapore has no DST, but stay general).
  const utc = parse(s).getTime();
  const local = new Date(new Date(utc).toLocaleString('en-US', { timeZone: tz }) + ' UTC').getTime();
  return utc - (local - utc);
}

// statusKeys: { pending: 'Pending', ... } limited to options that exist on the Status field.
const keyOf = (statusName, statusKeys) => Object.keys(statusKeys).find((k) => statusKeys[k] === statusName) || null;

module.exports = { todayIn, dateToMs, keyOf };
