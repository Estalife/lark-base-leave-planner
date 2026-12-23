// Month calendar with leave bars, shared by Apply leave and Approvals.
//
//   const cal = new LeaveCalendar(rootElement, {
//     legend: [{ label, style }],        // swatches shown beside the month title
//     selectable: true,                  // false: days aren't clickable
//     barLabel(e), barClass(e),          // text and extra classes for an event's bar
//     barId(e),                          // events with an id get a clickable bar (data-id)
//     dayClass(date),                    // extra classes for a day cell (selection, highlight)
//     onDay(date), onBar(id, barEl),     // click handlers
//     onMonth(month, { from, to }),      // the visible month changed: load its events (paging)
//   });
//   cal.setData({ today, holidays: { 'YYYY-MM-DD': [titles] }, events: [{ start, end, dayList: [{ date, part }], ... }] });
//   An event's bars cover its days only: one bar per run of back-to-back days (dayRuns, app.js).
//   cal.show(date);  // jump to the month containing date and redraw
//   cal.render();    // redraw the current month
//   cal.rangeOf(month) -> { from, to }: the dates the month's grid shows (6 weeks at most)
//   cal.setLoading(true|false): show "Loading…" beside the month title
//
// Dates are 'YYYY-MM-DD' strings, handled in UTC so time zones can't shift them.
(function () {
  const P = (s) => new Date(s + 'T00:00:00Z');
  const F = (d) => d.toISOString().slice(0, 10);
  const plusDays = (s, n) => { const d = P(s); d.setUTCDate(d.getUTCDate() + n); return F(d); };
  const plusMonths = (s, n) => { const d = P(s); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + n); return F(d); };
  const dow = (s) => P(s).getUTCDay();
  const monthOf = (s) => s.slice(0, 8) + '01';
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // " · PM", " · from PM" etc. for half days at the ends of the visible segment (e: one run of days).
  // Text comes from T() in app.js (loaded first).
  function halfNote(e, s, t) {
    if (e.start === e.end) return e.startHalf === 'PM' ? T('cal.halfPm') : e.endHalf === 'AM' ? T('cal.halfAm') : '';
    return (s === e.start && e.startHalf === 'PM' ? T('cal.fromPm') : '') + (t === e.end && e.endHalf === 'AM' ? T('cal.untilAm') : '');
  }

  class LeaveCalendar {
    constructor(root, opts = {}) {
      this.root = root;
      this.opts = { selectable: true, legend: [], barLabel: () => '', barClass: () => '', barId: () => null, dayClass: () => '', ...opts };
      this.data = { today: F(new Date()), holidays: {}, events: [] };
      this.month = null;
      root.innerHTML = `
        <div class="cal-head">
          <button type="button" data-cal="today">${esc(T('cal.today'))}</button>
          <button type="button" class="round" data-cal="prev" aria-label="${esc(T('cal.prev'))}">‹</button>
          <button type="button" class="round" data-cal="next" aria-label="${esc(T('cal.next'))}">›</button>
          <h2 data-cal="title"></h2>
          <span class="cal-loading" data-cal="loading" hidden>${esc(T('cal.loading'))}</span>
          <div class="legend">${this.opts.legend.map((l) => `<span><i style="${l.style}"></i>${esc(l.label)}</span>`).join('')}</div>
        </div>
        <div class="cal${this.opts.selectable ? '' : ' static'}">
          <div class="dow">${I18N.weekdays(LANG).map((d) => `<div>${esc(d)}</div>`).join('')}</div>
          <div data-cal="weeks"></div>
        </div>`;
      this.weeks = root.querySelector('[data-cal="weeks"]');
      root.querySelector('[data-cal="today"]').onclick = () => this.show(this.data.today);
      root.querySelector('[data-cal="prev"]').onclick = () => { this.month = plusMonths(this.month, -1); this.render(); };
      root.querySelector('[data-cal="next"]').onclick = () => { this.month = plusMonths(this.month, 1); this.render(); };
      this.weeks.addEventListener('click', (e) => {
        const bar = e.target.closest('.bar[data-id]');
        if (bar) return this.opts.onBar?.(bar.dataset.id, bar);
        const cell = e.target.closest('.cell');
        if (cell && this.opts.selectable) this.opts.onDay?.(cell.dataset.date);
      });
      this.weeks.addEventListener('keydown', (e) => {
        const bar = e.target.closest('.bar[data-id]');
        if (bar && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); this.opts.onBar?.(bar.dataset.id, bar); }
      });
    }

    rangeOf(month) {
      const last = plusDays(plusMonths(month, 1), -1);
      return { from: plusDays(month, -dow(month)), to: plusDays(last, 6 - dow(last)) };
    }
    setLoading(on) { this.root.querySelector('[data-cal="loading"]').hidden = !on; }

    setData(data) { this.data = { ...this.data, ...data }; if (!this.month) this.month = monthOf(this.data.today); }
    show(date) { this.month = monthOf(date); this.render(); }
    inMonth(date) { return date.slice(0, 7) === this.month.slice(0, 7); }
    barFor(id) { return this.weeks.querySelector(`.bar[data-id="${CSS.escape(id)}"]`); }

    render() {
      const o = this.opts;
      // Tell the page first: it may add this month's saved events (and redraw) right away, so the
      // events must be read after this, or that redraw would be overwritten with older data.
      if (this.month !== this.shownMonth) { this.shownMonth = this.month; o.onMonth?.(this.month, this.rangeOf(this.month)); }
      const { today, holidays, events } = this.data;
      // Each event as its runs of days: { e, start, end, startHalf, endHalf }.
      const pieces = events.flatMap((e) => dayRuns(e.dayList || []).map((r) => ({ e, ...r })));
      const month = this.month;
      this.root.querySelector('[data-cal="title"]').textContent =
        I18N.date(LANG, month, 'monthLong');
      const { from: first, to: end } = this.rangeOf(month);
      let html = '';
      for (let w = first; w <= end; w = plusDays(w, 7)) {
        const wEnd = plusDays(w, 6);
        // Bars for this week, clipped to it, stacked in lanes (clickable ones first).
        const segs = pieces
          .filter((p) => p.start <= wEnd && p.end >= w)
          .map((p) => ({ e: p.e, p, id: o.barId(p.e), s: p.start < w ? w : p.start, t: p.end > wEnd ? wEnd : p.end }))
          .sort((a, b) => (!!b.id - !!a.id) || a.s.localeCompare(b.s) || b.t.localeCompare(a.t));
        const lanes = [];
        for (const g of segs) {
          let i = lanes.findIndex((laneEnd) => laneEnd < g.s);
          if (i < 0) { i = lanes.length; lanes.push(''); }
          lanes[i] = g.t;
          g.lane = i;
        }
        // Days with several public holidays list them in a box under the date: the week's
        // top row grows to fit the most on any one day.
        const holsOf = (d) => [].concat(holidays[d] || []);
        const most = Math.max(...Array.from({ length: 7 }, (_, i) => holsOf(plusDays(w, i)).length));
        const rows = `${most > 1 ? 30 + most * 15 : 28}px repeat(${lanes.length}, 22px) minmax(12px, 1fr)`;
        let cells = '';
        for (let i = 0; i < 7; i++) {
          const d = plusDays(w, i);
          const hols = holsOf(d);
          const hol = hols.join('\n');
          const cls = ['cell',
            this.inMonth(d) ? '' : 'other',
            dow(d) === 0 || dow(d) === 6 ? 'weekend' : '',
            hol ? 'holiday' : '',
            d === today ? 'today' : '',
            o.dayClass(d),
          ].filter(Boolean).join(' ');
          const who = [...new Set(segs.filter((g) => g.s <= d && g.t >= d).map((g) => o.barLabel(g.e)))];
          const title = [hol, ...who].filter(Boolean).join('\n');
          cells += `<div class="${cls}" data-date="${d}" style="grid-column:${i + 1};grid-row:1 / ${lanes.length + 3}" title="${esc(title)}">
            <div class="top"><span class="num">${Number(d.slice(8))}</span>${hols.length === 1 ? `<span class="hol">${esc(hols[0])}</span>` : ''}</div>
            ${hols.length > 1 ? `<div class="hols">${hols.map((h) => `<div>${esc(h)}</div>`).join('')}</div>` : ''}
          </div>`;
        }
        const bars = segs.map((g) => {
          const c1 = dow(g.s) + 1, c2 = dow(g.t) + 2;
          const cls = ['bar', o.barClass(g.e), g.id ? 'click' : '', g.s > g.p.start ? 'cont-l' : '', g.t < g.p.end ? 'cont-r' : ''].filter(Boolean).join(' ');
          const attrs = g.id ? ` data-id="${esc(g.id)}" role="button" tabindex="0" title="${esc(T('cal.clickForDetails'))}"` : '';
          return `<div class="${cls}"${attrs} style="grid-column:${c1} / ${c2};grid-row:${g.lane + 2}">${esc(o.barLabel(g.e) + halfNote(g.p, g.s, g.t))}</div>`;
        }).join('');
        html += `<div class="week" style="grid-template-rows:${rows}">${cells}${bars}</div>`;
      }
      this.weeks.innerHTML = html;
    }
  }
  // Month paging for a calendar. Showing a month fetches it together with the months either side
  // in ONE request, and keeps each month in sessionStorage, so Apply leave and Approvals (which
  // show the same team leave) reuse it when you switch pages. Saved months are drawn at once
  // and checked again (unless just fetched); when the server answers from an old copy
  // ({ stale: true }) the pager asks again for current data and redraws.
  //   const pager = LeaveCalendar.pager(cal, (range, { fresh }) => fetch { events, stale }, onLoaded, onError);
  //   pager.show(month)    -> call from the calendar's onMonth
  //   pager.events(month)  -> events for that month ([] until loaded)
  //   pager.clear()        -> forget everything (after a change)
  const STORE = 'teamLeave:';
  function pager(cal, fetchRange, onLoaded, onError) {
    const RECHECK = 3 * 1000, KEEP = 5 * 60 * 1000; // recheck on every visit (the server answers recent copies from memory)
    const read = (m) => { try { const c = JSON.parse(sessionStorage.getItem(STORE + m)); return c && Date.now() - c.at < KEEP ? c : null; } catch { return null; } };
    const write = (m, events) => { try { sessionStorage.setItem(STORE + m, JSON.stringify({ at: Date.now(), events })); } catch {} };
    const recent = (m) => { const c = read(m); return c && Date.now() - c.at < RECHECK; };
    const inflight = new Map(); // month -> promise of the window request covering it
    function loadWindow(month) {
      const months = [plusMonths(month, -1), month, plusMonths(month, 1)];
      const range = { from: cal.rangeOf(months[0]).from, to: cal.rangeOf(months[2]).to };
      const save = (events) => months.forEach((m) => {
        const r = cal.rangeOf(m);
        write(m, events.filter((e) => e.start <= r.to && (e.end || e.start) >= r.from));
      });
      const p = fetchRange(range, { fresh: false }).then(async (out) => {
        save(out.events);
        if (out.stale) {
          // First answer was an old copy: draw it, then get current data and draw again.
          if (months.includes(cal.month)) onLoaded();
          save((await fetchRange(range, { fresh: true })).events);
        }
      }).finally(() => months.forEach((m) => { if (inflight.get(m) === p) inflight.delete(m); }));
      months.forEach((m) => inflight.set(m, p));
      return p;
    }
    return {
      events: (month) => read(month)?.events || [],
      clear: () => { for (const k of Object.keys(sessionStorage)) if (k.startsWith(STORE)) sessionStorage.removeItem(k); },
      show(month) {
        const near = [plusMonths(month, -1), month, plusMonths(month, 1)];
        const have = read(month);
        if (have) onLoaded(); // draw what we have straight away
        if (near.every(recent)) return;
        if (!have) cal.setLoading(true);
        const p = inflight.get(month) || loadWindow(month);
        p.then(() => { if (cal.month === month) { cal.setLoading(false); onLoaded(); } },
          (err) => { if (cal.month === month) { cal.setLoading(false); if (!have) onError?.(err); } });
      },
    };
  }

  LeaveCalendar.pager = pager;
  window.LeaveCalendar = LeaveCalendar;
})();
