/* Kalysta Pulse — static market-data viewer. Data: data/*.json, built by build_viewer.py. */
'use strict';

// ── State ─────────────────────────────────────────────────────────────────────
const S = {
  snap: null, rows: [], bySym: {}, built: null,
  fund: null, news: null, ipos: null,
  mkt: localStorage.getItem('mkt') || 'IN',
  watch: JSON.parse(localStorage.getItem('watch') || '[]'),
  charts: [],
};
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SLOTS = ['--s1', '--s2', '--s3', '--s4', '--s5', '--s6', '--s7', '--s8'].map(v => getComputedStyle(document.documentElement).getPropertyValue(v).trim());

// ── Formatting ────────────────────────────────────────────────────────────────
const isIN = r => r && (r.mkt === 'IN' || r.currency === 'INR');
function num(v, d = 2, loc = 'en-US') { return v == null || isNaN(v) ? '—' : Number(v).toLocaleString(loc, { minimumFractionDigits: d, maximumFractionDigits: d }); }
function price(r, v = r?.last) {
  if (v == null) return '—';
  const loc = isIN(r) ? 'en-IN' : 'en-US';
  const sym = r.kind === 'index' ? '' : isIN(r) ? '₹' : r.currency === 'USD' ? '$' : '';
  return sym + num(v, v >= 1000 && r.kind === 'index' ? 2 : 2, loc);
}
function pctTxt(v, d = 2) { if (v == null || isNaN(v)) return '<span class="muted">—</span>'; return `<span class="${v >= 0 ? 'up' : 'down'}">${v >= 0 ? '+' : ''}${num(v, d)}%</span>`; }
function compact(v, inr) {
  if (v == null) return '—';
  if (inr) { // Indian convention: crore / lakh
    if (Math.abs(v) >= 1e7) return '₹' + num(v / 1e7, v >= 1e11 ? 0 : 1, 'en-IN') + ' Cr';
    if (Math.abs(v) >= 1e5) return '₹' + num(v / 1e5, 1, 'en-IN') + ' L';
    return '₹' + num(v, 0, 'en-IN');
  }
  for (const [n, s] of [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) if (Math.abs(v) >= n) return '$' + num(v / n, 1) + s;
  return '$' + num(v, 0);
}
function vol(v) { if (v == null) return '—'; for (const [n, s] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) if (v >= n) return num(v / n, 1) + s; return String(v); }
function ago(iso) {
  if (!iso) return '—';
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 90) return 'just now';
  if (s < 3600) return Math.round(s / 60) + ' min ago';
  if (s < 86400) return Math.round(s / 3600) + ' h ago';
  return Math.round(s / 86400) + ' d ago';
}
const fileFor = sym => 'data/h/' + sym.replace(/\^/g, '_').replace(/=/g, '_') + '.json';
const toast = m => { const t = $('#toast'); t.textContent = m; t.classList.add('show'); clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('show'), 2600); };

// ── Market hours, holidays & announcements ───────────────────────────────────
const MARKETS = [
  { id: 'NSE', name: 'Indian market (NSE/BSE)', tz: 'Asia/Kolkata', tzl: 'IST', open: [9, 15], close: [15, 30], pre: [9, 0] },
  { id: 'US', name: 'US market (NASDAQ/NYSE)', tz: 'America/New_York', tzl: 'ET', open: [9, 30], close: [16, 0], pre: [4, 0] },
];
let HOL = { NSE: {}, US: {} };
function zparts(tz, d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour12: false, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(d).map(x => [x.type, x.value]));
  return { day: p.weekday, date: `${p.year}-${p.month}-${p.day}`, mins: (+p.hour % 24) * 60 + +p.minute };
}
const isTradingDay = (m, date, wd) => !['Sat', 'Sun'].includes(wd) && !HOL[m.id][date];
function marketState(m, now = new Date()) {
  const z = zparts(m.tz, now), o = m.open[0] * 60 + m.open[1], c = m.close[0] * 60 + m.close[1], pre = m.pre[0] * 60 + m.pre[1];
  const today = isTradingDay(m, z.date, z.day);
  if (today && z.mins >= o && z.mins < c) return { open: true, mins: c - z.mins, label: 'open' };
  if (today && z.mins < o) return { open: false, mins: o - z.mins, label: z.mins >= pre ? 'pre-open' : 'closed', nextDay: 0 };
  // find the next trading day (skips weekends and holidays)
  for (let k = 1; k < 15; k++) {
    const d = new Date(now.getTime() + k * 864e5), zz = zparts(m.tz, d);
    if (isTradingDay(m, zz.date, zz.day)) return { open: false, mins: Math.round((localTime(m, zz.date, m.open) - now) / 60e3), label: 'closed', nextDay: k, nextDate: zz.date, holidayToday: HOL[m.id][z.date] };
  }
  return { open: false, mins: null, label: 'closed' };
}
function fmtDur(m) { if (m == null) return '—'; const d = Math.floor(m / 1440), h = Math.floor(m % 1440 / 60), mm = Math.round(m % 60); return d ? `${d}d ${h}h` : h ? `${h}h ${mm}m` : `${mm}m`; }
function localTime(m, dateStr, hm) { // exchange-local time -> viewer's local clock text
  const guess = new Date(`${dateStr}T${String(hm[0]).padStart(2, '0')}:${String(hm[1]).padStart(2, '0')}:00Z`);
  const z = zparts(m.tz, guess), off = (z.mins - (hm[0] * 60 + hm[1])) + (z.date > dateStr ? 1440 : z.date < dateStr ? -1440 : 0);
  return new Date(guess.getTime() - off * 60e3);
}
function announcements() {
  const out = [];
  for (const m of MARKETS) {
    const st = marketState(m), z = zparts(m.tz);
    const at = (hm, date = z.date) => `${String(hm[0] % 12 || 12)}:${String(hm[1]).padStart(2, '0')} ${hm[0] < 12 ? 'AM' : 'PM'} ${m.tzl}`;
    if (st.open) out.push(['open', `<b>${m.name} is open</b> · closes at ${at(m.close)} (in ${fmtDur(st.mins)})`]);
    else if (st.label === 'pre-open') out.push(['soon', `<b>${m.name} opens in ${fmtDur(st.mins)}</b> · ${m.id === 'NSE' ? 'pre-open session running' : 'pre-market trading'}, opening bell at ${at(m.open)}`]);
    else if (st.nextDay === 0) out.push([st.mins <= 120 ? 'soon' : '', `<b>${m.name} is closed</b> · opens in ${fmtDur(st.mins)} at ${at(m.open)}`]);
    else {
      const wd = st.nextDay === 1 ? 'tomorrow' : new Date(st.nextDate + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
      out.push(['', `<b>${m.name} is closed${st.holidayToday ? ' today for ' + esc(st.holidayToday) : ''}</b> · opens ${wd} at ${at(m.open)} (in ${fmtDur(st.mins)})`]);
    }
    // holiday in the next 7 days
    for (let k = 1; k <= 7; k++) {
      const zz = zparts(m.tz, new Date(Date.now() + k * 864e5));
      if (HOL[m.id][zz.date] && !['Sat', 'Sun'].includes(zz.day)) {
        out.push(['hol', `${m.id === 'NSE' ? 'NSE' : 'US'} holiday on ${new Date(zz.date + 'T12:00:00Z').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })}: ${esc(HOL[m.id][zz.date])}`]);
        break;
      }
    }
  }
  out.push(['open', 'Crypto trades 24×7']);
  if (S.ipos?.current?.length) {
    const closing = S.ipos.current.filter(x => x.close && new Date(x.close + ' 23:59') - Date.now() < 864e5);
    out.push(['', `<a href="#/ipos">${S.ipos.current.length} IPO${S.ipos.current.length > 1 ? 's' : ''} open now</a>${closing.length ? ` · ${closing.map(x => esc(x.name.replace(/ Limited$| Ltd\.?$/i, ''))).slice(0, 2).join(', ')} close${closing.length === 1 ? 's' : ''} today` : ''}`]);
  }
  return out;
}
function renderStatus() {
  $('#marketStatus').innerHTML = MARKETS.map(m => {
    const s = marketState(m);
    return `<span class="chip ${s.open ? 'open' : ''}"><span class="dot"></span>${m.id === 'US' ? 'NASDAQ' : 'NSE'} ${s.open ? 'open' : s.label}</span>`;
  }).join('');
  $('#announce').innerHTML = announcements().map(([c, t]) => `<span class="a ${c}"><span class="dot"></span><span>${t}</span></span>`).join('');
  const f = $('#fresh');
  f.textContent = S.built ? 'Data ' + ago(S.built) : '—';
  f.title = S.built ? 'Published ' + new Date(S.built).toLocaleString() : '';
  const anyOpen = MARKETS.some(m => marketState(m).open);
  f.classList.toggle('stale', !!S.built && anyOpen && Date.now() - new Date(S.built) > 25 * 60e3);
}

// ── Data ──────────────────────────────────────────────────────────────────────
async function getJSON(path, bust = true) {
  const r = await fetch(path + (bust ? `?t=${Date.now()}` : ''), { cache: 'no-store' });
  if (!r.ok) throw new Error(path + ' ' + r.status);
  return r.json();
}
async function loadSnapshot(first) {
  try {
    const snap = await getJSON('data/snapshot.json');
    if (!first && snap.built === S.built) return false;
    S.snap = snap; S.rows = snap.rows; S.built = snap.built;
    S.bySym = Object.fromEntries(S.rows.map(r => [r.sym, r]));
    renderTape(); renderStatus();
    return true;
  } catch (e) { if (first) $('#view').innerHTML = `<div class="empty">Market data is not available right now. Please try again shortly.</div>`; return false; }
}
const lazy = async key => S[key] ?? (S[key] = await getJSON(`data/${key === 'fund' ? 'fundamentals' : key}.json`).catch(() => ({})));
const stocks = (mkt = S.mkt) => S.rows.filter(r => r.kind === 'stock' && (mkt === 'ALL' || r.mkt === mkt));
const usdinr = () => S.bySym['USDINR=X']?.last || 85;
const mcapUSD = r => r.mcap == null ? null : isIN(r) ? r.mcap / usdinr() : r.mcap;

// ── Small charts ──────────────────────────────────────────────────────────────
function spark(vals, w = 190, h = 38, ref) {
  vals = (vals || []).filter(v => v != null);
  if (vals.length < 2) return '';
  const lo = Math.min(...vals, ref ?? Infinity), hi = Math.max(...vals, ref ?? -Infinity), sp = hi - lo || 1;
  const x = i => (i / (vals.length - 1) * (w - 2) + 1).toFixed(1), y = v => (h - 2 - (v - lo) / sp * (h - 4)).toFixed(1);
  const up = vals[vals.length - 1] >= (ref ?? vals[0]);
  const col = up ? 'var(--up)' : 'var(--down)';
  const refLine = ref != null ? `<line x1="0" x2="${w}" y1="${y(ref)}" y2="${y(ref)}" stroke="var(--muted)" stroke-dasharray="2 3" stroke-width="1" opacity=".6"/>` : '';
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" preserveAspectRatio="none" aria-hidden="true">${refLine}
    <polyline points="${vals.map((v, i) => x(i) + ',' + y(v)).join(' ')}" fill="none" stroke="${col}" stroke-width="1.5" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>`;
}

// ── Tooltip ───────────────────────────────────────────────────────────────────
const tip = $('#tip');
function showTip(html, e) {
  tip.innerHTML = html; tip.style.display = 'block';
  const pad = 14, r = tip.getBoundingClientRect();
  let x = e.clientX + pad, y = e.clientY + pad;
  if (x + r.width > innerWidth - 8) x = e.clientX - r.width - pad;
  if (y + r.height > innerHeight - 8) y = e.clientY - r.height - pad;
  tip.style.left = x + 'px'; tip.style.top = y + 'px';
}
const hideTip = () => { tip.style.display = 'none'; };
function rowTip(r, extra = '') {
  return `<div style="font-weight:500">${esc(r.code)} <span class="muted">· ${esc(r.name)}</span></div>
    <div class="muted" style="font-size:11px;margin-bottom:4px">${esc(r.sector || '')}</div>
    <div>${price(r)} ${pctTxt(r.chg1d)} <span class="muted">today</span></div>${extra}`;
}

// ── Ticker tape ───────────────────────────────────────────────────────────────
function renderTape() {
  const order = ['^NSEI', '^BSESN', '^NSEBANK', '^INDIAVIX', '^IXIC', '^NDX', '^GSPC', '^DJI', '^VIX', 'USDINR=X', 'GC=F', 'CL=F', 'BTC-USD', 'ETH-USD', '^N225', '^HSI', '^FTSE', '^GDAXI'];
  const html = order.map(s => S.bySym[s]).filter(Boolean)
    .map(r => `<a href="#/stock/${encodeURIComponent(r.sym)}"><b>${esc(r.name)}</b>${num(r.last, 2)} ${pctTxt(r.chg1d)}</a>`).join('');
  $('#tapeInner').innerHTML = html + html;
}

// ── Router ────────────────────────────────────────────────────────────────────
const VIEWS = {};
function disposeCharts() { S.charts.forEach(c => { try { c.remove(); } catch { } }); S.charts = []; }
async function route(soft) {
  const [, view = 'overview', arg] = location.hash.match(/^#\/([^/]+)\/?(.*)$/) || [];
  $$('#tabs a').forEach(a => a.classList.toggle('on', a.getAttribute('href') === '#/' + view));
  $$('#mktSeg button').forEach(b => b.classList.toggle('on', b.dataset.mkt === S.mkt));
  const fn = VIEWS[view] || VIEWS.overview;
  if (!soft) { disposeCharts(); window.scrollTo(0, 0); }
  hideTip();
  try { await fn(decodeURIComponent(arg || ''), soft); }
  catch (e) { console.error(e); $('#view').innerHTML = `<div class="empty">Something went wrong loading this view.</div>`; }
}
addEventListener('hashchange', () => route(false));
$('#mktSeg').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  S.mkt = b.dataset.mkt; localStorage.setItem('mkt', S.mkt); route(false);
});

// ── Sortable table helper ─────────────────────────────────────────────────────
function table(el, cols, rows, opt = {}) {
  let sort = opt.sort || null, asc = opt.asc ?? false;
  function draw() {
    const data = [...rows];
    if (sort) {
      const c = cols.find(c => c.k === sort);
      const v = c.sv || (r => r[c.k]);
      data.sort((a, b) => { const x = v(a), y = v(b); if (x == null) return 1; if (y == null) return -1; return (x > y ? 1 : x < y ? -1 : 0) * (asc ? 1 : -1); });
    }
    const shown = opt.limit ? data.slice(0, opt.limit) : data;
    el.innerHTML = `<table class="t ${opt.compact ? 'compact' : ''}"><thead><tr>${cols.map(c =>
      `<th data-k="${c.k}" class="${c.l ? 'l' : ''} ${sort === c.k ? 'sorted' + (asc ? ' asc' : '') : ''}" title="${esc(c.title || '')}">${c.h}</th>`).join('')}</tr></thead>
      <tbody>${shown.map((r, i) => `<tr data-i="${data.indexOf(r)}" ${r.sym ? `data-sym="${esc(r.sym)}"` : ''}>${cols.map(c => `<td class="${c.l ? 'l' : ''}">${c.f ? c.f(r) : esc(r[c.k] ?? '—')}</td>`).join('')}</tr>`).join('')}</tbody></table>
      ${shown.length ? '' : '<div class="empty">No matches</div>'}`;
    $$('th', el).forEach(th => th.onclick = () => { const k = th.dataset.k; if (sort === k) asc = !asc; else { sort = k; asc = !!cols.find(c => c.k === k).l; } draw(); opt.onSort?.(sort, asc); });
    $$('tbody tr', el).forEach(tr => {
      tr.onclick = () => { if (opt.onRow) opt.onRow(data[+tr.dataset.i]); else if (tr.dataset.sym) location.hash = '#/stock/' + encodeURIComponent(tr.dataset.sym); };
    });
  }
  draw();
  return { redraw: draw, setRows(r) { rows = r; draw(); } };
}
const symCell = r => `<span class="sym">${esc(r.code)}</span><span class="sub">${esc(r.name)}</span>`;

// ════════════════════════════════════════════════════════════════════════════
// Overview
// ════════════════════════════════════════════════════════════════════════════
const GROUPS = {
  IN: ['^NSEI', '^BSESN', '^NSEBANK', 'NIFTY_FIN_SERVICE.NS', '^NSEMDCP50', '^CNXIT', '^CNXAUTO', '^CNXPHARMA', '^CNXFMCG', '^CNXMETAL', '^CNXREALTY', '^CNXENERGY', '^INDIAVIX'],
  US: ['^IXIC', '^NDX', '^GSPC', '^DJI', '^RUT', '^SOX', '^VIX', '^TNX'],
  GLOBAL: ['USDINR=X', 'DX-Y.NYB', 'GC=F', 'SI=F', 'CL=F', 'BTC-USD', 'ETH-USD', '^N225', '^HSI', '^FTSE', '^GDAXI'],
};
function idxCard(r) {
  if (!r) return '';
  return `<a class="card" href="#/stock/${encodeURIComponent(r.sym)}">
    <div class="name"><span>${esc(r.name)}</span><span>${r.chg1w != null ? '1W ' + (r.chg1w >= 0 ? '+' : '') + num(r.chg1w, 1) + '%' : ''}</span></div>
    <div class="px">${num(r.last, 2, r.mkt === 'IN' ? 'en-IN' : 'en-US')}</div>
    <div class="chg">${r.chg != null ? `<span class="${r.chg >= 0 ? 'up' : 'down'}">${r.chg >= 0 ? '+' : ''}${num(r.chg, 2)}</span>` : ''} ${pctTxt(r.chg1d)}</div>
    ${spark(r.spark, 190, 38, r.prev)}</a>`;
}
function breadth(list) {
  const adv = list.filter(r => r.chg1d > 0).length, dec = list.filter(r => r.chg1d < 0).length, unch = list.length - adv - dec;
  const p = f => list.length ? Math.round(list.filter(f).length / list.length * 100) : 0;
  return { n: list.length, adv, dec, unch, a50: p(r => r.vs50 > 0), a200: p(r => r.vs200 > 0),
    hi: list.filter(r => r.fromHi != null && r.fromHi >= -1).length, lo: list.filter(r => r.fromLo != null && r.fromLo <= 1).length,
    avg: list.length ? list.reduce((s, r) => s + (r.chg1d || 0), 0) / list.length : 0 };
}
function breadthPanel(title, list) {
  const b = breadth(list);
  if (!b.n) return '';
  const w = v => (v / b.n * 100).toFixed(1) + '%';
  return `<div class="panel"><div class="panel-head"><h3>${title}</h3><span class="muted" style="font-size:11px">${b.n} stocks</span></div>
    <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:6px"><span class="up">▲ ${b.adv} advancing</span><span class="muted">${b.unch} unch</span><span class="down">▼ ${b.dec} declining</span></div>
    <div class="bar2" role="img" aria-label="${b.adv} advancing, ${b.dec} declining"><span style="width:${w(b.adv)};background:var(--up)"></span><span style="width:${w(b.unch)};background:var(--neutral)"></span><span style="width:${w(b.dec)};background:var(--down)"></span></div>
    <dl class="kv" style="margin-top:12px">
      <dt>Average move today</dt><dd>${pctTxt(b.avg)}</dd>
      <dt>Above 50-day average</dt><dd>${b.a50}%</dd>
      <dt>Above 200-day average</dt><dd>${b.a200}%</dd>
      <dt>Within 1% of 52-week high</dt><dd>${b.hi}</dd>
      <dt>Within 1% of 52-week low</dt><dd>${b.lo}</dd>
    </dl></div>`;
}
function moverList(title, list, key = 'chg1d', n = 6) {
  return `<div class="panel"><div class="panel-head"><h3>${title}</h3></div><div class="tbl-wrap" style="border:0">
    <table class="t compact"><tbody>${list.slice(0, n).map(r => `<tr data-sym="${esc(r.sym)}"><td class="l">${symCell(r)}</td><td>${price(r)}</td><td>${pctTxt(r[key])}</td></tr>`).join('')}</tbody></table></div></div>`;
}
function newsList(items, n = 8) {
  if (!items?.length) return '<div class="muted" style="padding:10px 0">No recent headlines.</div>';
  return `<div class="news">${items.slice(0, n).map(x => `<a href="${esc(x.link)}" target="_blank" rel="noopener nofollow">${esc(x.title)}
    <div class="src">${esc(x.source)}${x.time ? ' · ' + ago(new Date(x.time).toISOString()) : ''}</div></a>`).join('')}</div>`;
}
function wireRows(root) { $$('tr[data-sym]', root).forEach(tr => tr.onclick = () => location.hash = '#/stock/' + encodeURIComponent(tr.dataset.sym)); }

VIEWS.overview = async () => {
  const v = $('#view');
  const order = S.mkt === 'US' ? ['US', 'IN', 'GLOBAL'] : ['IN', 'US', 'GLOBAL'];
  const label = { IN: 'India', US: 'United States', GLOBAL: 'Global, currencies, commodities & crypto' };
  const groups = order.filter(g => S.mkt === 'ALL' || g === S.mkt || g === 'GLOBAL');
  const list = stocks();
  const byChg = [...list].filter(r => r.chg1d != null).sort((a, b) => b.chg1d - a.chg1d);
  const news = await lazy('news');
  const mk = S.mkt === 'ALL' ? ['IN', 'US'] : [S.mkt];
  v.innerHTML = `
    ${groups.map(g => `<div class="section"><h2>${label[g]}</h2><div class="grid g-cards">${GROUPS[g].map(s => idxCard(S.bySym[s])).join('')}</div></div>`).join('')}
    <div class="section"><h2>Crypto <a href="#/crypto" style="font-size:11px;font-weight:400;margin-left:8px">all coins →</a></h2><div class="grid g-cards" id="ovCrypto"><div class="muted">Loading…</div></div></div>
    <div class="section"><h2>Market breadth</h2><div class="grid g-2">
      ${mk.map(m => breadthPanel(m === 'IN' ? 'NIFTY 100' : 'NASDAQ-100', stocks(m))).join('')}
    </div></div>
    <div class="section"><h2>Today's movers</h2><div class="grid g-3">
      ${moverList('Top gainers', byChg)}${moverList('Top losers', [...byChg].reverse())}
      ${moverList('Most traded (value)', [...list].sort((a, b) => (mcapTurn(b)) - (mcapTurn(a))), 'chg1d')}
    </div></div>
    <div class="section"><h2>Headlines</h2><div class="grid g-2">
      ${mk.map(m => `<div class="panel"><div class="panel-head"><h3>${m === 'IN' ? 'Indian markets' : 'US markets'}</h3></div>${newsList(news?.['_' + m])}</div>`).join('')}
    </div></div>`;
  wireRows(v);
  loadCrypto().then(d => { const el = $('#ovCrypto'); if (!el) return; el.innerHTML = (d.coins || []).slice(0, 6).map(c => `<a class="card" href="#/coin/${encodeURIComponent(c.id)}"><div class="name"><span><img class="coin-img" src="${esc(c.image)}" alt="" loading="lazy">${esc(c.name)}</span><span>${esc(c.sym)}</span></div>
    <div class="px">${cpx(c.price)}</div><div class="chg">${pctTxt(c.chg1d)} <span class="muted">24h</span></div>${spark(c.spark, 190, 34)}</a>`).join('') || '<div class="muted">Unavailable</div>'; });
};
const mcapTurn = r => r.turnover == null ? 0 : isIN(r) ? r.turnover / usdinr() : r.turnover;

// ════════════════════════════════════════════════════════════════════════════
// Heatmap (squarified treemap: sector → stock, area = market cap, colour = % change)
// ════════════════════════════════════════════════════════════════════════════
const PERIODS = [['chg1d', '1D'], ['chg1w', '1W'], ['chg1m', '1M'], ['chg3m', '3M'], ['chgytd', 'YTD'], ['chg1y', '1Y']];
const CLAMP = { chg1d: 3, chg1w: 6, chg1m: 10, chg3m: 18, chgytd: 30, chg1y: 40 };
function squarify(items, x, y, w, h) {
  // items: [{v, ...}] sorted desc; returns [{...item, x, y, w, h}]
  const out = [], total = items.reduce((s, i) => s + i.v, 0);
  if (!total || w <= 0 || h <= 0) return out;
  const scale = w * h / total;
  let rest = items.map(i => ({ ...i, a: i.v * scale }));
  while (rest.length) {
    const short = Math.min(w, h);
    let row = [rest[0]], best = worst(row, short), i = 1;
    while (i < rest.length) { const t = [...row, rest[i]], wv = worst(t, short); if (wv > best) break; row = t; best = wv; i++; }
    const sum = row.reduce((s, r) => s + r.a, 0), thick = sum / short;
    let off = 0;
    for (const r of row) {
      const len = r.a / thick;
      if (w >= h) out.push({ ...r, x, y: y + off, w: thick, h: len }); else out.push({ ...r, x: x + off, y, w: len, h: thick });
      off += len;
    }
    if (w >= h) { x += thick; w -= thick; } else { y += thick; h -= thick; }
    rest = rest.slice(row.length);
  }
  return out;
  function worst(row, s) { const sum = row.reduce((a, r) => a + r.a, 0), mx = Math.max(...row.map(r => r.a)), mn = Math.min(...row.map(r => r.a)); return Math.max(s * s * mx / (sum * sum), sum * sum / (s * s * mn)); }
}
function mix(a, b, t) {
  const p = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
  const [x, y] = [p(a), p(b)];
  return '#' + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, '0')).join('');
}
function heatColor(v, clamp, cvd) {
  if (v == null) return '#2a2f36';
  const t = Math.min(1, Math.abs(v) / clamp), mid = '#353b44';
  const pos = cvd ? '#2f7fd8' : '#1f9d4c', neg = cvd ? '#d8553a' : '#d63b3b';
  return mix(mid, v >= 0 ? pos : neg, Math.pow(t, .8));
}
VIEWS.heatmap = async () => {
  const st = { k: sessionStorage.getItem('hm-k') || 'chg1d', cvd: localStorage.getItem('cvd') === '1', size: sessionStorage.getItem('hm-size') || 'mcap' };
  const v = $('#view');
  v.innerHTML = `<div class="toolbar">
      <div class="seg" id="hmP">${PERIODS.map(([k, l]) => `<button data-k="${k}">${l}</button>`).join('')}</div>
      <div class="seg" id="hmS"><button data-s="mcap">Size: market cap</button><button data-s="eq">Equal</button><button data-s="turn">Traded value</button></div>
      <button class="btn" id="hmCvd" title="Switch to a colour-blind friendly blue/orange scale">Colour-blind palette</button>
      <div class="legend-scale" id="hmLegend" style="margin-left:auto"></div>
    </div><div class="tm" id="tm"></div>
    <p class="muted" style="font-size:11px;margin-top:8px">Area: ${S.mkt === 'ALL' ? 'market cap in USD (INR converted at the live USD/INR rate)' : 'market cap'}. Click a tile to open the stock. Hover for details.</p>`;
  const draw = () => {
    $$('#hmP button').forEach(b => b.classList.toggle('on', b.dataset.k === st.k));
    $$('#hmS button').forEach(b => b.classList.toggle('on', b.dataset.s === st.size));
    $('#hmCvd').classList.toggle('on', st.cvd);
    const c = CLAMP[st.k];
    $('#hmLegend').innerHTML = [-1, -.5, 0, .5, 1].map(t => `<span style="background:${heatColor(t * c, c, st.cvd)}"></span>`).join('') .replace(/^/, `−${c}%`) + `+${c}%`;
    const box = $('#tm'), W = box.clientWidth, H = box.clientHeight;
    const sz = r => st.size === 'eq' ? 1 : st.size === 'turn' ? mcapTurn(r) || 0 : mcapUSD(r) || 0;
    const list = stocks().filter(r => sz(r) > 0);
    const secs = {};
    list.forEach(r => (secs[r.sector || 'Other'] ||= []).push(r));
    const secItems = Object.entries(secs).map(([name, rs]) => ({ name, rs, v: rs.reduce((s, r) => s + sz(r), 0) })).sort((a, b) => b.v - a.v);
    let html = '';
    for (const s of squarify(secItems, 0, 0, W, H)) {
      const lh = s.h > 40 && s.w > 50 ? 16 : 0;
      const avg = s.rs.reduce((a, r) => a + (r[st.k] || 0), 0) / s.rs.length;
      html += `<div class="sec" style="left:${s.x}px;top:${s.y}px;width:${s.w}px;height:${s.h}px">${lh ? `<div class="sec-l" title="${esc(s.name)}">${esc(s.name)} · ${avg >= 0 ? '+' : ''}${num(avg, 1)}%</div>` : ''}`;
      const tiles = squarify(s.rs.map(r => ({ r, v: sz(r) })).sort((a, b) => b.v - a.v), 0, lh, s.w, s.h - lh);
      for (const t of tiles) {
        const r = t.r, val = r[st.k], big = Math.min(t.w, t.h);
        const fs = Math.max(8, Math.min(22, Math.sqrt(t.w * t.h) / 5.5, (t.w - 6) / (r.code.length * 0.64)));
        const label = big > 26 && t.w > 34 && fs >= 8.5 ? `<b style="font-size:${fs}px">${esc(r.code)}</b>${t.h > fs * 2.4 ? `<span style="font-size:${Math.max(9, fs * .72)}px">${val == null ? '—' : (val >= 0 ? '+' : '') + num(val, 2) + '%'}</span>` : ''}` : '';
        html += `<div class="tile" data-sym="${esc(r.sym)}" style="left:${t.x}px;top:${t.y}px;width:${t.w}px;height:${t.h}px;background:${heatColor(val, c, st.cvd)}">${label}</div>`;
      }
      html += '</div>';
    }
    box.innerHTML = html || '<div class="empty">No data</div>';
    $$('.tile', box).forEach(el => {
      const r = S.bySym[el.dataset.sym];
      el.onmousemove = e => showTip(rowTip(r, `<div style="margin-top:4px">${PERIODS.map(([k, l]) => `${l} ${pctTxt(r[k], 1)}`).join(' · ')}</div>
        <div class="muted" style="margin-top:4px">Mkt cap ${compact(r.mcap, isIN(r))}</div>`), e);
      el.onmouseleave = hideTip;
      el.onclick = () => location.hash = '#/stock/' + encodeURIComponent(r.sym);
    });
  };
  $('#hmP').onclick = e => { const b = e.target.closest('button'); if (b) { st.k = b.dataset.k; sessionStorage.setItem('hm-k', st.k); draw(); } };
  $('#hmS').onclick = e => { const b = e.target.closest('button'); if (b) { st.size = b.dataset.s; sessionStorage.setItem('hm-size', st.size); draw(); } };
  $('#hmCvd').onclick = () => { st.cvd = !st.cvd; localStorage.setItem('cvd', st.cvd ? '1' : '0'); draw(); };
  draw();
  VIEWS.heatmap.resize = draw;
};
let rsz; addEventListener('resize', () => { clearTimeout(rsz); rsz = setTimeout(() => { if (location.hash.startsWith('#/heatmap')) VIEWS.heatmap.resize?.(); }, 150); });

// ════════════════════════════════════════════════════════════════════════════
// Screener
// ════════════════════════════════════════════════════════════════════════════
const COLS = [
  { k: 'code', h: 'Symbol', l: 1, f: symCell, always: 1 },
  { k: 'sector', h: 'Sector', l: 1, f: r => `<span class="muted">${esc(r.sector || '—')}</span>` },
  { k: 'last', h: 'Price', f: r => price(r) },
  { k: 'chg1d', h: '1D %', f: r => pctTxt(r.chg1d) },
  { k: 'chg1w', h: '1W %', f: r => pctTxt(r.chg1w) },
  { k: 'chg1m', h: '1M %', f: r => pctTxt(r.chg1m) },
  { k: 'chg3m', h: '3M %', f: r => pctTxt(r.chg3m) },
  { k: 'chg6m', h: '6M %', f: r => pctTxt(r.chg6m), off: 1 },
  { k: 'chgytd', h: 'YTD %', f: r => pctTxt(r.chgytd) },
  { k: 'chg1y', h: '1Y %', f: r => pctTxt(r.chg1y) },
  { k: 'mcap', h: 'Mkt cap', f: r => compact(r.mcap, isIN(r)), sv: mcapUSD },
  { k: 'pe', h: 'P/E', f: r => num(r.pe, 1) },
  { k: 'pb', h: 'P/B', f: r => num(r.pb, 1), off: 1 },
  { k: 'div', h: 'Div yld %', f: r => num(r.div, 2), off: 1 },
  { k: 'beta', h: 'Beta', f: r => num(r.beta, 2), off: 1 },
  { k: 'vol', h: 'Volume', f: r => vol(r.vol) },
  { k: 'relVol', h: 'Rel vol', title: "Today's volume ÷ 20-day average", f: r => r.relVol == null ? '—' : `<span style="${r.relVol >= 2 ? 'color:var(--text);font-weight:500' : ''}">${num(r.relVol, 2)}×</span>` },
  { k: 'turnover', h: 'Traded value', f: r => compact(r.turnover, isIN(r)), sv: mcapTurn, off: 1 },
  { k: 'gap', h: 'Gap %', title: "Today's open vs previous close", f: r => pctTxt(r.gap), off: 1 },
  { k: 'fromHi', h: 'From 52W high', f: r => pctTxt(r.fromHi, 1) },
  { k: 'fromLo', h: 'From 52W low', f: r => pctTxt(r.fromLo, 1), off: 1 },
  { k: 'rangePos', h: '52W range', title: 'Position in 52-week range (0 = low, 100 = high)', f: r => r.rangePos == null ? '—' : `<span style="display:inline-block;width:60px;height:5px;background:var(--surface3);border-radius:3px;position:relative;vertical-align:middle"><i style="position:absolute;left:calc(${r.rangePos}% - 1px);top:-3px;width:3px;height:11px;background:var(--text);border-radius:2px"></i></span>` },
  { k: 'rsi', h: 'RSI 14', f: r => num(r.rsi, 1) },
  { k: 'vs50', h: 'vs 50D', title: 'Price vs 50-day moving average', f: r => pctTxt(r.vs50, 1), off: 1 },
  { k: 'vs200', h: 'vs 200D', title: 'Price vs 200-day moving average', f: r => pctTxt(r.vs200, 1) },
  { k: 'atrPct', h: 'ATR %', title: '14-day average true range as % of price (volatility)', f: r => num(r.atrPct, 2), off: 1 },
  { k: 'spark', h: 'Today', f: r => `<span style="display:inline-block;width:90px">${spark(r.spark, 90, 22, r.prev)}</span>`, sv: r => r.chg1d },
];
const PRESETS = [
  ['All', () => true],
  ['Gainers today', r => r.chg1d > 0],
  ['Losers today', r => r.chg1d < 0],
  ['Volume spike (≥2×)', r => r.relVol >= 2],
  ['Near 52W high (≤3%)', r => r.fromHi >= -3],
  ['Near 52W low (≤5%)', r => r.fromLo <= 5],
  ['Gap up ≥1%', r => r.gap >= 1],
  ['Gap down ≤−1%', r => r.gap <= -1],
  ['RSI ≥ 70', r => r.rsi >= 70],
  ['RSI ≤ 30', r => r.rsi <= 30],
  ['Above 200D', r => r.vs200 > 0],
  ['Below 200D', r => r.vs200 < 0],
  ['P/E < 20', r => r.pe > 0 && r.pe < 20],
  ['Dividend ≥ 2%', r => r.div >= 2],
];
VIEWS.screener = async (arg) => {
  const saved = JSON.parse(localStorage.getItem('scr') || '{}');
  const st = { preset: 0, sector: arg?.startsWith('sector=') ? decodeURIComponent(arg.slice(7)) : '', q: '', field: 'chg1d', min: '', max: '',
    cols: saved.cols || COLS.filter(c => !c.off).map(c => c.k), sort: saved.sort || 'mcap', asc: saved.asc ?? false };
  const v = $('#view');
  const sectors = [...new Set(stocks().map(r => r.sector).filter(Boolean))].sort();
  v.innerHTML = `<div class="toolbar">
      <input class="btn" id="scQ" placeholder="Filter by name or symbol" style="width:220px">
      <select id="scSec"><option value="">All sectors</option>${sectors.map(s => `<option ${s === st.sector ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select>
      <span class="muted">Range</span>
      <select id="scF">${COLS.filter(c => !['code', 'sector', 'spark', 'rangePos'].includes(c.k)).map(c => `<option value="${c.k}">${c.h}</option>`).join('')}</select>
      <input class="inp" id="scMin" placeholder="min" inputmode="decimal"><input class="inp" id="scMax" placeholder="max" inputmode="decimal">
      <details class="cols" style="margin-left:auto"><summary class="btn">Columns</summary><div class="menu">${COLS.filter(c => !c.always).map(c =>
        `<label><input type="checkbox" value="${c.k}" ${st.cols.includes(c.k) ? 'checked' : ''}> ${c.h}</label>`).join('')}</div></details>
      <button class="btn" id="scCsv">Download CSV</button>
    </div>
    <div class="chips" id="scP" style="margin-bottom:12px">${PRESETS.map(([l], i) => `<button class="btn" data-i="${i}">${l}</button>`).join('')}</div>
    <div class="muted" id="scN" style="font-size:11px;margin-bottom:6px"></div>
    <div class="tbl-wrap" id="scT" style="max-height:72vh"></div>`;
  $('#scF').value = st.field;
  let tb;
  const filtered = () => {
    const q = st.q.toLowerCase(), mn = parseFloat(st.min), mx = parseFloat(st.max), fc = COLS.find(c => c.k === st.field), fv = fc.sv || (r => r[st.field]);
    return stocks().filter(r => PRESETS[st.preset][1](r) && (!st.sector || r.sector === st.sector)
      && (!q || r.code.toLowerCase().includes(q) || (r.name || '').toLowerCase().includes(q))
      && (isNaN(mn) || fv(r) >= mn) && (isNaN(mx) || fv(r) <= mx));
  };
  const draw = () => {
    $$('#scP button').forEach(b => b.classList.toggle('on', +b.dataset.i === st.preset));
    const rows = filtered();
    $('#scN').textContent = `${rows.length} of ${stocks().length} stocks`;
    const cols = COLS.filter(c => c.always || st.cols.includes(c.k));
    tb = table($('#scT'), cols, rows, { sort: cols.some(c => c.k === st.sort) ? st.sort : 'code', asc: st.asc,
      onSort: (s, a) => { st.sort = s; st.asc = a; persist(); } });
  };
  const persist = () => localStorage.setItem('scr', JSON.stringify({ cols: st.cols, sort: st.sort, asc: st.asc }));
  $('#scQ').oninput = e => { st.q = e.target.value; draw(); };
  $('#scSec').onchange = e => { st.sector = e.target.value; draw(); };
  $('#scF').onchange = e => { st.field = e.target.value; draw(); };
  $('#scMin').oninput = e => { st.min = e.target.value; draw(); };
  $('#scMax').oninput = e => { st.max = e.target.value; draw(); };
  $('#scP').onclick = e => { const b = e.target.closest('button'); if (b) { st.preset = +b.dataset.i; draw(); } };
  $$('.cols input').forEach(cb => cb.onchange = () => { st.cols = $$('.cols input:checked').map(x => x.value); persist(); draw(); });
  $('#scCsv').onclick = () => {
    const cols = COLS.filter(c => c.k !== 'spark' && (c.always || st.cols.includes(c.k)));
    const lines = [['Symbol', 'Name', ...cols.slice(1).map(c => c.h)].join(',')]
      .concat(filtered().map(r => [r.code, r.name, ...cols.slice(1).map(c => r[c.k])].map(x => `"${String(x ?? '').replace(/"/g, '""')}"`).join(',')));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
    a.download = `kalysta-pulse-${S.mkt}-${new Date().toISOString().slice(0, 10)}.csv`; a.click();
  };
  draw();
  VIEWS.screener.refresh = draw;
};

// ════════════════════════════════════════════════════════════════════════════
// Movers
// ════════════════════════════════════════════════════════════════════════════
VIEWS.movers = async (arg) => {
  const k = sessionStorage.getItem('mv-k') || 'chg1d';
  const v = $('#view'), list = stocks().filter(r => r[k] != null);
  const by = (f, d = -1) => [...list].filter(r => f(r) != null).sort((a, b) => (f(a) - f(b)) * d);
  const card = (title, rows, valFn, note) => `<div class="panel"><div class="panel-head"><h3>${title}</h3>${note ? `<span class="muted" style="font-size:11px">${note}</span>` : ''}</div>
    <table class="t compact"><tbody>${rows.slice(0, 10).map(r => `<tr data-sym="${esc(r.sym)}"><td class="l">${symCell(r)}</td><td>${price(r)}</td><td>${valFn(r)}</td></tr>`).join('') || '<tr><td class="muted">None right now</td></tr>'}</tbody></table></div>`;
  const pl = PERIODS.find(p => p[0] === k)[1];
  v.innerHTML = `<div class="panel section" id="cr"></div>
    <div class="toolbar"><span class="muted">Period</span><div class="seg" id="mvP">${PERIODS.map(([kk, l]) => `<button data-k="${kk}" class="${kk === k ? 'on' : ''}">${l}</button>`).join('')}</div></div>
    <div class="grid g-3">
      ${card(`Top gainers · ${pl}`, by(r => r[k]), r => pctTxt(r[k]))}
      ${card(`Top losers · ${pl}`, by(r => r[k], 1), r => pctTxt(r[k]))}
      ${card('Unusual volume', by(r => r.relVol).filter(r => r.relVol >= 1.5), r => `${num(r.relVol, 1)}× <span class="muted">avg</span> ${pctTxt(r.chg1d, 1)}`, 'today vs 20-day avg')}
      ${card('Most traded by value', by(mcapTurn), r => compact(r.turnover, isIN(r)))}
      ${card('At / near 52-week high', by(r => r.fromHi).filter(r => r.fromHi >= -2), r => pctTxt(r.fromHi, 1) + ' <span class="muted">from high</span>')}
      ${card('At / near 52-week low', by(r => r.fromLo, 1).filter(r => r.fromLo <= 3), r => pctTxt(r.fromLo, 1) + ' <span class="muted">from low</span>')}
      ${card('Gap up today', by(r => r.gap).filter(r => r.gap > 0.5), r => pctTxt(r.gap) + ' <span class="muted">gap</span>')}
      ${card('Gap down today', by(r => r.gap, 1).filter(r => r.gap < -0.5), r => pctTxt(r.gap) + ' <span class="muted">gap</span>')}
      ${card('Most volatile (ATR %)', by(r => r.atrPct), r => num(r.atrPct, 2) + '%')}
    </div>`;
  $('#mvP').onclick = e => { const b = e.target.closest('button'); if (b) { sessionStorage.setItem('mv-k', b.dataset.k); VIEWS.movers(arg); } };
  wireRows(v);
  customRange($('#cr'), arg);
};

// ── Custom-range gainers & losers (any two dates in the last 2 years) ─────────
async function customRange(box, arg) {
  box.innerHTML = '<div class="muted">Loading price history…</div>';
  const H = S.closes || (S.closes = await getJSON('data/closes.json').catch(() => null));
  if (!H?.dates?.length) { box.innerHTML = '<div class="muted">Custom range is unavailable right now.</div>'; return; }
  const D = H.dates, first = D[0], last = D[D.length - 1];
  const iso = d => d.toISOString().slice(0, 10);
  const minus = days => iso(new Date(Date.parse(last) - days * 864e5));
  const PRE = [['1W', () => minus(7)], ['2W', () => minus(14)], ['1M', () => minus(30)], ['3M', () => minus(91)], ['6M', () => minus(182)],
    ['YTD', () => last.slice(0, 4) + '-01-01'], ['1Y', () => minus(365)], ['2Y', () => first]];
  const m = (arg || '').match(/^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/);
  const saved = JSON.parse(sessionStorage.getItem('cr') || 'null');
  let from = m ? m[1] : saved?.from || minus(30), to = m ? m[2] : saved?.to || last, n = +(saved?.n || 15);
  box.innerHTML = `<div class="panel-head"><h3>Top gainers &amp; losers · custom range</h3>
      <span class="muted" style="font-size:11px">Closing price on (or before) the start date vs closing price on (or before) the end date. Data from ${first}.</span></div>
    <div class="toolbar">
      <label class="muted">From <input type="date" class="btn" id="crF" min="${first}" max="${last}"></label>
      <label class="muted">To <input type="date" class="btn" id="crT" min="${first}" max="${last}"></label>
      <div class="chips" id="crP">${PRE.map(([l]) => `<button class="btn" data-p="${l}">${l}</button>`).join('')}</div>
      <select id="crN">${[10, 15, 25, 50, 100].map(x => `<option value="${x}">Top ${x}</option>`).join('')}</select>
      <button class="btn" id="crShare" title="Copy a link to this range">Copy link</button>
      <button class="btn" id="crCsv">Download CSV</button>
    </div>
    <div class="muted" id="crInfo" style="font-size:11px;margin-bottom:8px"></div>
    <div class="grid g-2"><div><h3 style="margin-bottom:6px">Top gainers</h3><div class="tbl-wrap" id="crG"></div></div>
      <div><h3 style="margin-bottom:6px">Top losers</h3><div class="tbl-wrap" id="crL"></div></div></div>`;
  const at = (arr, date) => { // index and value of the last close on or before `date`
    let i = D.length - 1; while (i >= 0 && D[i] > date) i--;
    while (i >= 0 && arr[i] == null) i--;
    return i >= 0 ? [i, arr[i]] : [-1, null];
  };
  let results = [];
  const run = () => {
    if (from > to) [from, to] = [to, from];
    $('#crF').value = from; $('#crT').value = to; $('#crN').value = n;
    sessionStorage.setItem('cr', JSON.stringify({ from, to, n }));
    history.replaceState(null, '', `#/movers/${from}..${to}`);
    $$('#crP button').forEach(b => b.classList.toggle('on', PRE.find(p => p[0] === b.dataset.p)[1]() === from && to === last));
    results = [];
    for (const r of stocks()) {
      const arr = H.c[r.sym]; if (!arr) continue;
      const [i0, p0] = at(arr, from), [i1, p1] = at(arr, to);
      if (p0 == null || p1 == null || i1 <= i0) continue;
      let hi = -Infinity, lo = Infinity;
      for (let j = i0; j <= i1; j++) if (arr[j] != null) { hi = Math.max(hi, arr[j]); lo = Math.min(lo, arr[j]); }
      results.push({ ...r, d0: D[i0], d1: D[i1], p0, p1, rchg: (p1 / p0 - 1) * 100, rhi: hi, rlo: lo, rdd: (p1 / hi - 1) * 100 });
    }
    const up = results.filter(x => x.rchg > 0).length;
    const avg = results.length ? results.reduce((a, x) => a + x.rchg, 0) / results.length : 0;
    $('#crInfo').innerHTML = `${results.length} stocks · ${up} up, ${results.length - up} down · average ${pctTxt(avg)} · ${from} → ${to}`;
    const cols = [
      { k: 'code', h: 'Stock', l: 1, f: symCell },
      { k: 'rchg', h: 'Change', f: x => pctTxt(x.rchg) },
      { k: 'p0', h: 'Start', title: 'Close on the start date (or the trading day before)', f: x => `${price(x, x.p0)}<span class="sub">${x.d0}</span>` },
      { k: 'p1', h: 'End', f: x => `${price(x, x.p1)}<span class="sub">${x.d1}</span>` },
      { k: 'rdd', h: 'From high', title: 'End close vs the highest close in the range', f: x => `${pctTxt(x.rdd, 1)}<span class="sub">high ${price(x, x.rhi)}</span>` },
    ];
    table($('#crG'), cols, [...results].sort((a, b) => b.rchg - a.rchg).slice(0, n), { sort: 'rchg' });
    table($('#crL'), cols, [...results].sort((a, b) => a.rchg - b.rchg).slice(0, n), { sort: 'rchg', asc: true });
  };
  $('#crF').onchange = e => { from = e.target.value || from; run(); };
  $('#crT').onchange = e => { to = e.target.value || to; run(); };
  $('#crN').onchange = e => { n = +e.target.value; run(); };
  $('#crP').onclick = e => { const b = e.target.closest('button'); if (b) { from = PRE.find(p => p[0] === b.dataset.p)[1](); to = last; run(); } };
  $('#crShare').onclick = () => navigator.clipboard?.writeText(location.href).then(() => toast('Link copied'), () => toast(location.href));
  $('#crCsv').onclick = () => {
    const lines = ['Symbol,Name,Sector,Start date,Start close,End date,End close,Change %']
      .concat([...results].sort((a, b) => b.rchg - a.rchg).map(x => [x.code, x.name, x.sector, x.d0, x.p0, x.d1, x.p1, x.rchg.toFixed(2)].map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')));
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
    a.download = `kalysta-pulse-movers-${S.mkt}-${from}-to-${to}.csv`; a.click();
  };
  run();
}

// ════════════════════════════════════════════════════════════════════════════
// Sectors (rotation table: equal-weight average return per sector and period)
// ════════════════════════════════════════════════════════════════════════════
VIEWS.sectors = async () => {
  const v = $('#view'), mk = S.mkt === 'ALL' ? ['IN', 'US'] : [S.mkt];
  v.innerHTML = mk.map(m => `<div class="section"><div class="panel-head"><h2>${m === 'IN' ? 'India · NIFTY 100 sectors' : 'US · NASDAQ-100 sectors'}</h2>
    <span class="muted" style="font-size:11px">Equal-weight average return of constituents. Click a sector to screen it.</span></div><div class="tbl-wrap" id="sec-${m}"></div></div>`).join('');
  for (const m of mk) {
    const g = {};
    stocks(m).forEach(r => (g[r.sector || 'Other'] ||= []).push(r));
    const rows = Object.entries(g).map(([sector, rs]) => {
      const o = { sector, n: rs.length, mcap: rs.reduce((s, r) => s + (r.mcap || 0), 0), inr: m === 'IN' };
      PERIODS.forEach(([k]) => { const xs = rs.map(r => r[k]).filter(x => x != null); o[k] = xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null; });
      o.adv = rs.filter(r => r.chg1d > 0).length; o.a200 = Math.round(rs.filter(r => r.vs200 > 0).length / rs.length * 100);
      o.best = [...rs].sort((a, b) => (b.chg1d ?? -1e9) - (a.chg1d ?? -1e9))[0];
      return o;
    });
    const cell = k => r => { const val = r[k]; return `<span style="display:block;margin:-7px -10px;padding:7px 10px;background:${heatColor(val, CLAMP[k], localStorage.getItem('cvd') === '1')};color:#fff">${val == null ? '—' : (val >= 0 ? '+' : '') + num(val, 2) + '%'}</span>`; };
    table($(`#sec-${m}`), [
      { k: 'sector', h: 'Sector', l: 1, f: r => `<span class="sym">${esc(r.sector)}</span>` },
      { k: 'n', h: 'Stocks' },
      { k: 'mcap', h: 'Mkt cap', f: r => compact(r.mcap, r.inr) },
      ...PERIODS.map(([k, l]) => ({ k, h: l, f: cell(k) })),
      { k: 'adv', h: 'Advancing', f: r => `${r.adv}/${r.n}` },
      { k: 'a200', h: '> 200D', f: r => r.a200 + '%' },
      { k: 'best', h: 'Leader today', sv: r => r.best?.chg1d, f: r => r.best ? `${esc(r.best.code)} ${pctTxt(r.best.chg1d, 1)}` : '—' },
    ], rows, { sort: 'chg1d', onRow: r => location.hash = '#/screener/sector=' + encodeURIComponent(r.sector) });
  }
};

// ════════════════════════════════════════════════════════════════════════════
// IPOs (NSE)
// ════════════════════════════════════════════════════════════════════════════
VIEWS.ipos = async () => {
  const v = $('#view');
  v.innerHTML = '<div class="loading">Loading IPOs…</div>';
  const d = S.ipos = await getJSON('data/ipos.json').catch(() => null);
  if (!d) { v.innerHTML = '<div class="empty">IPO data is not available right now.</div>'; return; }
  const series = r => (r.series || '').toUpperCase() === 'SME' ? '<span class="pill sme">SME</span>' : '<span class="pill">Mainboard</span>';
  const shares = n => n == null ? '—' : num(n / 1e5, 2, 'en-IN') + ' L';
  const sz = r => { const hi = parseFloat(String(r.band || '').match(/(\d+(?:\.\d+)?)\D*$/)?.[1]); return hi && r.shares ? compact(hi * r.shares, true) : '—'; };
  v.innerHTML = `<p class="muted" style="font-size:11px;margin-bottom:14px">Source: NSE. Updated ${ago(d.asOf)}. Subscription is the number of times the shares on offer have been bid for (all categories). Issue size is estimated at the top of the price band.</p>
    <div class="section"><h2>Open now</h2><div class="tbl-wrap" id="ipoC"></div></div>
    <div class="section"><h2>Upcoming</h2><div class="tbl-wrap" id="ipoU"></div></div>
    <div class="section"><h2>Recently listed <span class="muted" style="font-size:11px;font-weight:400">· last 60 days</span></h2><div class="tbl-wrap" id="ipoL"></div></div>`;
  const base = [
    { k: 'name', h: 'Company', l: 1, f: r => `<span class="sym">${esc(r.name)}</span><span class="sub">${esc(r.symbol)}</span>` },
    { k: 'series', h: 'Board', l: 1, f: series },
    { k: 'band', h: 'Price band', f: r => esc(r.band || '—') },
  ];
  const dt = s => { const t = Date.parse(s); return isNaN(t) ? 0 : t; };
  table($('#ipoC'), [...base,
    { k: 'subs', h: 'Subscribed', sv: r => r.subs?.Total, f: r => r.subs?.Total == null ? '—' : `<b style="font-weight:500;color:${r.subs.Total >= 1 ? 'var(--up)' : 'var(--text)'}">${num(r.subs.Total, 2)}×</b>` },
    { k: 'shares', h: 'Shares offered', f: r => shares(r.shares) }, { k: 'size', h: 'Issue size', f: sz, sv: r => r.shares },
    { k: 'open', h: 'Opened', sv: r => dt(r.open) }, { k: 'close', h: 'Closes', sv: r => dt(r.close), f: r => `<span class="pill open">${esc(r.close)}</span>` },
  ], d.current || [], { sort: 'close', asc: true, onRow: () => { } });
  table($('#ipoU'), [...base,
    { k: 'open', h: 'Opens', sv: r => dt(r.open) }, { k: 'close', h: 'Closes', sv: r => dt(r.close) },
    { k: 'shares', h: 'Shares offered', f: r => shares(r.shares) }, { k: 'size', h: 'Issue size', f: sz, sv: r => r.shares },
    { k: 'type', h: 'Issue type', l: 1, f: r => `<span class="muted">${esc(r.type || '—')}</span>` },
  ], d.upcoming || [], { sort: 'open', asc: true, onRow: () => { } });
  table($('#ipoL'), [...base.slice(0, 2),
    { k: 'listed', h: 'Listed', sv: r => r.listed },
    { k: 'issuePrice', h: 'Issue ₹', f: r => num(r.issuePrice, 2, 'en-IN') },
    { k: 'listOpen', h: 'Listing open ₹', f: r => num(r.listOpen, 2, 'en-IN') },
    { k: 'listGain', h: 'Listing gain', f: r => pctTxt(r.listGain, 1) },
    { k: 'last', h: 'Last ₹', f: r => num(r.last, 2, 'en-IN') },
    { k: 'sinceIssue', h: 'vs issue', f: r => pctTxt(r.sinceIssue, 1) },
  ], d.listed || [], { sort: 'listed', onRow: r => r.last != null && (location.hash = '#/stock/' + encodeURIComponent(r.symbol + '.NS')) });
};

// ════════════════════════════════════════════════════════════════════════════
// Stock / index page
// ════════════════════════════════════════════════════════════════════════════
const tzOf = r => r.mkt === 'IN' || r.sym.endsWith('.NS') ? 'Asia/Kolkata' : r.mkt === 'US' ? 'America/New_York' : 'UTC';
function shiftTs(ts, tz) { // lightweight-charts renders UTC; shift so axis shows exchange-local time
  const d = new Date(ts * 1000);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(d).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) / 1000;
}
function chartOpts(el) {
  return { width: el.clientWidth, height: el.clientHeight, layout: { background: { color: 'transparent' }, textColor: '#8b949e', fontFamily: 'DM Mono, monospace', fontSize: 11 },
    grid: { vertLines: { color: 'rgba(48,54,61,.35)' }, horzLines: { color: 'rgba(48,54,61,.35)' } },
    rightPriceScale: { borderColor: '#21262d' }, timeScale: { borderColor: '#21262d', timeVisible: true, secondsVisible: false },
    crosshair: { mode: 0 }, handleScale: true, handleScroll: true };
}
function sma(rows, n) { const out = []; let s = 0; rows.forEach((r, i) => { s += r.close; if (i >= n) s -= rows[i - n].close; if (i >= n - 1) out.push({ time: r.time, value: s / n }); }); return out; }
function autoResize(chart, el) { const ro = new ResizeObserver(() => chart.applyOptions({ width: el.clientWidth, height: el.clientHeight })); ro.observe(el); S.charts.push({ remove: () => ro.disconnect() }); }

VIEWS.stock = async (sym) => {
  const v = $('#view');
  let r = S.bySym[sym];
  if (!r) {
    const ipo = (S.ipos || await getJSON('data/ipos.json').catch(() => ({})))?.listed?.find(x => x.symbol + '.NS' === sym);
    v.innerHTML = `<div class="empty">${ipo ? `${esc(ipo.name)} listed recently and isn't in the tracked indices yet.` : `No data for ${esc(sym)}.`}<br><a href="#/overview">Back to overview</a></div>`;
    return;
  }
  const [fund, news] = await Promise.all([lazy('fund'), lazy('news')]);
  const f = fund?.[sym] || {};
  const inWatch = () => S.watch.includes(sym);
  const RANGES = [['1D', 1], ['5D', 5], ['1M', 30], ['3M', 91], ['6M', 182], ['1Y', 365], ['2Y', 730]];
  let range = sessionStorage.getItem('rng') || '3M';
  const stat = (k, val) => `<dt>${k}</dt><dd>${val}</dd>`;
  v.innerHTML = `
    <div class="stock-head">
      <div><div class="muted" style="font-size:11px">${esc(r.kind === 'index' ? (r.mkt === 'MACRO' ? 'Macro' : 'Index') : (r.mkt === 'IN' ? 'NSE' : 'NASDAQ') + ' · ' + (r.sector || ''))}${f.industry ? ' · ' + esc(f.industry) : ''}</div>
        <h1>${esc(r.name)} <span class="muted" style="font-size:14px">${esc(r.code)}</span>
        <button class="star ${inWatch() ? 'on' : ''}" id="star" title="Add to watchlist" aria-label="Toggle watchlist">★</button></h1></div>
      <div><div class="px">${price(r)}</div><div>${r.chg != null ? `<span class="${r.chg >= 0 ? 'up' : 'down'}">${r.chg >= 0 ? '+' : ''}${num(r.chg, 2)}</span>` : ''} ${pctTxt(r.chg1d)} <span class="muted" style="font-size:11px">· as of ${new Date(r.asOf).toLocaleString([], { timeZone: tzOf(r), dateStyle: 'medium', timeStyle: 'short' })} ${tzOf(r) === 'Asia/Kolkata' ? 'IST' : tzOf(r) === 'America/New_York' ? 'ET' : 'UTC'}</span></div></div>
      <div style="margin-left:auto;display:flex;gap:8px"><a class="btn" href="#/compare/${encodeURIComponent(sym)}">Compare</a></div>
    </div>
    <div class="grid" style="grid-template-columns:minmax(0,1fr) 320px;align-items:start" id="stockGrid">
      <div class="panel">
        <div class="toolbar" style="margin-bottom:8px">
          <div class="seg" id="rng">${RANGES.map(([l]) => `<button data-r="${l}">${l}</button>`).join('')}</div>
          <div class="seg" id="ctype"><button data-t="candle">Candles</button><button data-t="line">Line</button></div>
          <div class="chips" id="ovl"><button class="btn" data-n="20">MA 20</button><button class="btn" data-n="50">MA 50</button><button class="btn" data-n="200">MA 200</button></div>
        </div>
        <div class="chart-box" id="chart"><div class="chart-legend" id="clg"></div></div>
      </div>
      <div class="panel">
        <h3 style="margin-bottom:8px">Key figures</h3>
        <dl class="kv">
          ${stat('Open', price(r, r.open))}${stat('Day high', price(r, r.high))}${stat('Day low', price(r, r.low))}${stat('Prev close', price(r, r.prev))}
          ${r.kind === 'stock' ? stat('Volume', vol(r.vol)) + stat('20D avg volume', vol(r.avgVol)) + stat('Relative volume', r.relVol == null ? '—' : num(r.relVol, 2) + '×') : ''}
          ${r.kind === 'stock' ? stat('Market cap', compact(r.mcap, isIN(r))) + stat('P/E (trailing)', num(r.pe, 1)) + stat('P/E (forward)', num(f.fpe, 1)) + stat('P/B', num(r.pb, 2)) + stat('Dividend yield', r.div == null ? '—' : num(r.div, 2) + '%') + stat('Beta', num(r.beta, 2)) + stat('EPS (ttm)', num(f.eps, 2)) + stat('ROE', f.roe == null ? '—' : num(f.roe * 100, 1) + '%') + stat('Profit margin', f.margin == null ? '—' : num(f.margin * 100, 1) + '%') : ''}
          ${stat('RSI (14)', num(r.rsi, 1))}${stat('ATR (14)', r.atrPct == null ? '—' : num(r.atrPct, 2) + '%')}
          ${stat('vs 50-day avg', pctTxt(r.vs50, 1))}${stat('vs 200-day avg', pctTxt(r.vs200, 1))}
        </dl>
        <h3 style="margin:14px 0 4px">52-week range</h3>
        <div class="range"><i style="left:calc(${r.rangePos ?? 0}% - 1px)"></i></div>
        <div style="display:flex;justify-content:space-between;font-size:11px" class="muted"><span>${price(r, r.lo52)}</span><span>${price(r, r.hi52)}</span></div>
        <h3 style="margin:14px 0 6px">Returns</h3>
        <dl class="kv">${PERIODS.map(([k, l]) => stat(l, pctTxt(r[k]))).join('')}${stat('6M', pctTxt(r.chg6m))}</dl>
      </div>
    </div>
    <div class="grid g-2" style="margin-top:14px">
      <div class="panel"><h3 style="margin-bottom:6px">Latest news</h3>${newsList(news?.[sym], 8)}</div>
      ${f.summary ? `<div class="panel"><h3 style="margin-bottom:6px">About</h3><p style="font-size:12px;line-height:1.6">${esc(f.summary)}${f.summary.length >= 600 ? '…' : ''}</p>
        ${f.website ? `<p style="margin-top:8px;font-size:12px"><a href="${esc(f.website)}" target="_blank" rel="noopener nofollow">${esc(f.website.replace(/^https?:\/\//, ''))}</a></p>` : ''}</div>` : ''}
    </div>`;
  if (innerWidth < 900) $('#stockGrid').style.gridTemplateColumns = '1fr';
  $('#star').onclick = () => {
    S.watch = inWatch() ? S.watch.filter(s => s !== sym) : [...S.watch, sym];
    localStorage.setItem('watch', JSON.stringify(S.watch)); $('#star').classList.toggle('on', inWatch());
    toast(inWatch() ? 'Added to watchlist' : 'Removed from watchlist');
  };
  const h = await getJSON(fileFor(sym)).catch(() => null);
  if (!h) { $('#chart').innerHTML = '<div class="empty">Chart data unavailable.</div>'; return; }
  const tz = tzOf(r);
  const dailyAll = h.d.map(([t, o, hi, lo, c, vv]) => ({ time: t, open: o, high: hi, low: lo, close: c, volume: vv }));
  const intraAll = (h.i || []).map(([t, o, hi, lo, c, vv]) => ({ time: shiftTs(t, tz), open: o, high: hi, low: lo, close: c, volume: vv }));
  let ctype = sessionStorage.getItem('ctype') || 'candle';
  const ma = new Set(JSON.parse(sessionStorage.getItem('ma') || '[50]'));
  const el = $('#chart');
  let chart;
  const draw = () => {
    if (chart) { chart.remove(); S.charts = S.charts.filter(c => c !== chart); }
    $$('#rng button').forEach(b => b.classList.toggle('on', b.dataset.r === range));
    $$('#ctype button').forEach(b => b.classList.toggle('on', b.dataset.t === ctype));
    $$('#ovl button').forEach(b => b.classList.toggle('on', ma.has(+b.dataset.n)));
    chart = LightweightCharts.createChart(el, chartOpts(el));
    S.charts.push(chart);
    const days = RANGES.find(x => x[0] === range)[1];
    let data;
    if (days <= 5 && intraAll.length) {
      const dayKey = t => new Date(t * 1000).toISOString().slice(0, 10);
      const keys = [...new Set(intraAll.map(x => dayKey(x.time)))];
      const keep = new Set(keys.slice(-days));
      data = intraAll.filter(x => keep.has(dayKey(x.time)));
    } else {
      const cut = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
      data = dailyAll.filter(x => x.time >= cut);
    }
    const isDaily = !(days <= 5 && intraAll.length);
    const up = data.length && data[data.length - 1].close >= data[0].open;
    const main = ctype === 'candle'
      ? chart.addCandlestickSeries({ upColor: '#2ea043', downColor: '#e5534b', borderVisible: false, wickUpColor: '#2ea043', wickDownColor: '#e5534b' })
      : chart.addAreaSeries({ lineColor: up ? '#2ea043' : '#e5534b', topColor: up ? 'rgba(46,160,67,.25)' : 'rgba(229,83,75,.25)', bottomColor: 'rgba(0,0,0,0)', lineWidth: 2 });
    main.setData(ctype === 'candle' ? data : data.map(x => ({ time: x.time, value: x.close })));
    if (data.some(x => x.volume)) {
      const vs = chart.addHistogramSeries({ priceFormat: { type: 'volume' }, priceScaleId: 'vol', lastValueVisible: false, priceLineVisible: false });
      chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
      vs.setData(data.map(x => ({ time: x.time, value: x.volume || 0, color: x.close >= x.open ? 'rgba(46,160,67,.35)' : 'rgba(229,83,75,.35)' })));
    }
    const maCols = { 20: SLOTS[3], 50: SLOTS[0], 200: SLOTS[6] };
    if (isDaily) for (const n of ma) {
      const s = sma(dailyAll, n).filter(p => p.time >= (data[0]?.time ?? ''));
      chart.addLineSeries({ color: maCols[n], lineWidth: 2, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false }).setData(s);
    }
    chart.timeScale().fitContent();
    const lg = $('#clg');
    const legendFor = p => p ? `<b>${isDaily ? p.time : new Date(p.time * 1000).toISOString().slice(0, 16).replace('T', ' ')}</b> &nbsp;O ${num(p.open)} H ${num(p.high)} L ${num(p.low)} C <b>${num(p.close)}</b>${p.volume ? ' &nbsp;Vol ' + vol(p.volume) : ''}` : '';
    const byTime = new Map(data.map(x => [x.time, x]));
    lg.innerHTML = legendFor(data[data.length - 1]) + (isDaily && ma.size ? '<br>' + [...ma].map(n => `<span class="swatch" style="background:${maCols[n]}"></span>MA ${n}`).join(' &nbsp;') : '');
    chart.subscribeCrosshairMove(p => { const x = p?.time != null ? byTime.get(p.time) : null; lg.innerHTML = legendFor(x || data[data.length - 1]) + (isDaily && ma.size ? '<br>' + [...ma].map(n => `<span class="swatch" style="background:${maCols[n]}"></span>MA ${n}`).join(' &nbsp;') : ''); });
    el.appendChild(lg);
    autoResize(chart, el);
  };
  $('#rng').onclick = e => { const b = e.target.closest('button'); if (b) { range = b.dataset.r; sessionStorage.setItem('rng', range); draw(); } };
  $('#ctype').onclick = e => { const b = e.target.closest('button'); if (b) { ctype = b.dataset.t; sessionStorage.setItem('ctype', ctype); draw(); } };
  $('#ovl').onclick = e => { const b = e.target.closest('button'); if (!b) return; const n = +b.dataset.n; ma.has(n) ? ma.delete(n) : ma.add(n); sessionStorage.setItem('ma', JSON.stringify([...ma])); draw(); };
  draw();
};

// ════════════════════════════════════════════════════════════════════════════
// Compare (indexed performance, up to 8 instruments)
// ════════════════════════════════════════════════════════════════════════════
VIEWS.compare = async (arg) => {
  const v = $('#view');
  let picks = (arg ? arg.split(',') : JSON.parse(sessionStorage.getItem('cmp') || '[]')).filter(s => S.bySym[s]);
  if (!picks.length) picks = S.mkt === 'US' ? ['^NDX', 'AAPL', 'MSFT', 'NVDA'] : ['^NSEI', 'RELIANCE.NS', 'HDFCBANK.NS', 'TCS.NS'].filter(s => S.bySym[s]);
  let range = sessionStorage.getItem('cmp-r') || '1Y';
  const RANGES = [['1M', 30], ['3M', 91], ['6M', 182], ['YTD', 0], ['1Y', 365], ['2Y', 730]];
  v.innerHTML = `<div class="toolbar">
      <div class="search" style="max-width:300px"><input id="cmpAdd" placeholder="Add a stock or index…" autocomplete="off"><div class="search-results" id="cmpRes"></div></div>
      <div class="seg" id="cmpR">${RANGES.map(([l]) => `<button data-r="${l}">${l}</button>`).join('')}</div>
      <span class="muted" style="font-size:11px">Up to 8. Lines show % change from the start of the period.</span></div>
    <div class="chips" id="cmpChips" style="margin-bottom:10px"></div>
    <div class="panel"><div class="chart-box" id="cmpChart" style="height:440px"></div></div>
    <div class="tbl-wrap" id="cmpT" style="margin-top:14px"></div>`;
  const cache = {};
  let chart;
  const draw = async () => {
    sessionStorage.setItem('cmp', JSON.stringify(picks)); sessionStorage.setItem('cmp-r', range);
    history.replaceState(null, '', '#/compare/' + picks.map(encodeURIComponent).join(','));
    $$('#cmpR button').forEach(b => b.classList.toggle('on', b.dataset.r === range));
    $('#cmpChips').innerHTML = picks.map((s, i) => `<button class="btn" data-s="${esc(s)}" title="Remove"><span class="swatch" style="background:${SLOTS[i]}"></span>${esc(S.bySym[s].code)} ✕</button>`).join('');
    $$('#cmpChips button').forEach(b => b.onclick = () => { picks = picks.filter(s => s !== b.dataset.s); draw(); });
    await Promise.all(picks.filter(s => !cache[s]).map(async s => { cache[s] = (await getJSON(fileFor(s)).catch(() => ({ d: [] }))).d; }));
    if (chart) { chart.remove(); S.charts = S.charts.filter(c => c !== chart); }
    const el = $('#cmpChart');
    chart = LightweightCharts.createChart(el, { ...chartOpts(el), rightPriceScale: { borderColor: '#21262d', mode: 0 }, localization: { priceFormatter: p => (p >= 0 ? '+' : '') + p.toFixed(1) + '%' } });
    S.charts.push(chart);
    const days = RANGES.find(x => x[0] === range)[1];
    const cut = days ? new Date(Date.now() - days * 864e5).toISOString().slice(0, 10) : new Date().getFullYear() + '-01-01';
    const stats = [];
    picks.forEach((s, i) => {
      const d = (cache[s] || []).filter(x => x[0] >= cut && x[4] != null);
      if (!d.length) return;
      const base = d[0][4];
      chart.addLineSeries({ color: SLOTS[i], lineWidth: 2, priceLineVisible: false, title: S.bySym[s].code })
        .setData(d.map(x => ({ time: x[0], value: (x[4] / base - 1) * 100 })));
      const closes = d.map(x => x[4]);
      let peak = -Infinity, mdd = 0; closes.forEach(c => { peak = Math.max(peak, c); mdd = Math.min(mdd, c / peak - 1); });
      const rets = closes.slice(1).map((c, j) => Math.log(c / closes[j]));
      const sd = Math.sqrt(rets.reduce((a, x) => a + x * x, 0) / Math.max(1, rets.length) - Math.pow(rets.reduce((a, x) => a + x, 0) / Math.max(1, rets.length), 2));
      stats.push({ sym: s, code: S.bySym[s].code, name: S.bySym[s].name, i, ret: (closes[closes.length - 1] / base - 1) * 100, mdd: mdd * 100, vol: sd * Math.sqrt(252) * 100, r: S.bySym[s] });
    });
    chart.timeScale().fitContent();
    autoResize(chart, el);
    table($('#cmpT'), [
      { k: 'code', h: 'Instrument', l: 1, f: x => `<span class="swatch" style="background:${SLOTS[x.i]}"></span><span class="sym">${esc(x.code)}</span> <span class="muted">${esc(x.name)}</span>` },
      { k: 'ret', h: `Return (${range})`, f: x => pctTxt(x.ret) },
      { k: 'mdd', h: 'Max drawdown', f: x => pctTxt(x.mdd, 1) },
      { k: 'vol', h: 'Volatility (ann.)', f: x => num(x.vol, 1) + '%' },
      { k: 'last', h: 'Last', sv: x => x.r.last, f: x => price(x.r) },
      { k: 'd1', h: '1D', sv: x => x.r.chg1d, f: x => pctTxt(x.r.chg1d) },
    ], stats, { sort: 'ret' });
  };
  $('#cmpR').onclick = e => { const b = e.target.closest('button'); if (b) { range = b.dataset.r; draw(); } };
  searchBox($('#cmpAdd'), $('#cmpRes'), r => { if (!picks.includes(r.sym) && picks.length < 8) { picks.push(r.sym); draw(); } else if (picks.length >= 8) toast('Compare up to 8 at a time'); });
  draw();
};

// ════════════════════════════════════════════════════════════════════════════
// Watchlist (stored in this browser)
// ════════════════════════════════════════════════════════════════════════════
VIEWS.watchlist = async () => {
  const v = $('#view');
  const rows = S.watch.map(s => S.bySym[s]).filter(Boolean);
  v.innerHTML = `<div class="toolbar"><div class="search" style="max-width:300px"><input id="wAdd" placeholder="Add to watchlist…" autocomplete="off"><div class="search-results" id="wRes"></div></div>
    <span class="muted" style="font-size:11px">Saved in this browser only. Star ★ any stock page to add it.</span>
    ${rows.length > 1 ? `<a class="btn" style="margin-left:auto" href="#/compare/${rows.slice(0, 8).map(r => encodeURIComponent(r.sym)).join(',')}">Compare these</a>` : ''}</div>
    <div class="tbl-wrap" id="wT"></div>`;
  if (!rows.length) $('#wT').innerHTML = '<div class="empty">Your watchlist is empty. Search above or star ★ a stock to add it.</div>';
  else table($('#wT'), [
    COLS[0], { k: 'last', h: 'Price', f: r => price(r) }, { k: 'chg', h: 'Change', f: r => r.chg == null ? '—' : `<span class="${r.chg >= 0 ? 'up' : 'down'}">${r.chg >= 0 ? '+' : ''}${num(r.chg)}</span>` },
    ...COLS.filter(c => ['chg1d', 'chg1w', 'chg1m', 'chgytd', 'relVol', 'fromHi', 'rsi', 'spark'].includes(c.k)),
    { k: 'x', h: '', f: r => `<button class="btn" data-rm="${esc(r.sym)}" style="padding:2px 8px">✕</button>` },
  ], rows, { sort: 'chg1d' });
  $$('[data-rm]', v).forEach(b => b.onclick = e => { e.stopPropagation(); S.watch = S.watch.filter(s => s !== b.dataset.rm); localStorage.setItem('watch', JSON.stringify(S.watch)); VIEWS.watchlist(); });
  searchBox($('#wAdd'), $('#wRes'), r => { if (!S.watch.includes(r.sym)) { S.watch.push(r.sym); localStorage.setItem('watch', JSON.stringify(S.watch)); } VIEWS.watchlist(); });
};

// ════════════════════════════════════════════════════════════════════════════
// Crypto (live in the browser from CoinGecko, falling back to the published copy)
// ════════════════════════════════════════════════════════════════════════════
const CG = 'https://api.coingecko.com/api/v3';
async function loadCrypto(force) {
  if (!force && S.crypto && Date.now() - S.cryptoAt < 25e3) return S.crypto;
  try {
    const r = await fetch(`${CG}/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=100&page=1&sparkline=true&price_change_percentage=1h,24h,7d,30d,1y`, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(r.status);
    const j = await r.json();
    S.crypto = { live: true, asOf: new Date().toISOString(), coins: j.map(c => ({ id: c.id, sym: c.symbol.toUpperCase(), name: c.name, image: c.image, rank: c.market_cap_rank, price: c.current_price, mcap: c.market_cap, vol: c.total_volume,
      chg1h: c.price_change_percentage_1h_in_currency, chg1d: c.price_change_percentage_24h_in_currency, chg1w: c.price_change_percentage_7d_in_currency, chg1m: c.price_change_percentage_30d_in_currency, chg1y: c.price_change_percentage_1y_in_currency,
      ath: c.ath, athChg: c.ath_change_percentage, supply: c.circulating_supply, spark: (c.sparkline_in_7d?.price || []).filter((_, i) => i % 4 === 0) })) };
  } catch {
    if (!S.crypto) S.crypto = { live: false, ...(await getJSON('data/crypto.json').catch(() => ({ coins: [] }))) };
  }
  S.cryptoAt = Date.now();
  return S.crypto;
}
const cur = () => localStorage.getItem('ccy') || 'USD';
function cpx(v) {
  if (v == null) return '—';
  const inr = cur() === 'INR', x = inr ? v * usdinr() : v, d = Math.abs(x) >= 1 ? 2 : Math.abs(x) >= 0.01 ? 4 : 8;
  return (inr ? '₹' : '$') + x.toLocaleString(inr ? 'en-IN' : 'en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
const cbig = v => v == null ? '—' : cur() === 'INR' ? compact(v * usdinr(), true) : compact(v, false);
VIEWS.crypto = async (arg, soft) => {
  const v = $('#view');
  if (!soft) v.innerHTML = '<div class="loading">Loading crypto prices…</div>';
  const d = await loadCrypto(soft);
  if (!d.coins?.length) { v.innerHTML = '<div class="empty">Crypto prices are not available right now.</div>'; return; }
  const total = d.coins.reduce((a, c) => a + (c.mcap || 0), 0), btc = d.coins.find(c => c.id === 'bitcoin');
  const adv = d.coins.filter(c => c.chg1d > 0).length;
  if (!soft || !$('#cT')) {
    v.innerHTML = `<div class="toolbar"><div class="seg" id="ccy"><button data-c="USD">USD</button><button data-c="INR">INR</button></div>
      <span class="muted" style="font-size:11px" id="cAsOf"></span></div>
      <div class="grid g-cards section" id="cCards"></div>
      <div class="tbl-wrap" id="cT" style="max-height:75vh"></div>`;
    $('#ccy').onclick = e => { const b = e.target.closest('button'); if (b) { localStorage.setItem('ccy', b.dataset.c); VIEWS.crypto('', true); } };
  }
  $$('#ccy button').forEach(b => b.classList.toggle('on', b.dataset.c === cur()));
  $('#cAsOf').textContent = d.live ? `Live from CoinGecko · refreshes every 30 s · ${new Date(d.asOf).toLocaleTimeString()}` : `Published copy · ${ago(d.asOf)}`;
  $('#cCards').innerHTML = `
    <div class="card"><div class="name"><span>Total market cap (top 100)</span></div><div class="px">${cbig(total)}</div><div class="chg muted">${adv} of ${d.coins.length} up in 24h</div></div>
    <div class="card"><div class="name"><span>Bitcoin dominance</span></div><div class="px">${btc ? num(btc.mcap / total * 100, 1) + '%' : '—'}</div><div class="chg muted">share of top-100 market cap</div></div>
    ${d.coins.slice(0, 4).map(c => `<a class="card" href="#/coin/${encodeURIComponent(c.id)}"><div class="name"><span><img class="coin-img" src="${esc(c.image)}" alt="" loading="lazy">${esc(c.name)}</span><span>${esc(c.sym)}</span></div>
      <div class="px">${cpx(c.price)}</div><div class="chg">${pctTxt(c.chg1d)} <span class="muted">24h</span></div>${spark(c.spark, 190, 34)}</a>`).join('')}`;
  const prev = $('#cT').dataset.sort ? JSON.parse($('#cT').dataset.sort) : { s: 'rank', a: true };
  table($('#cT'), [
    { k: 'rank', h: '#', f: c => c.rank ?? '—' },
    { k: 'name', h: 'Coin', l: 1, f: c => `<img class="coin-img" src="${esc(c.image)}" alt="" loading="lazy"><span class="sym">${esc(c.name)}</span> <span class="muted">${esc(c.sym)}</span>` },
    { k: 'price', h: 'Price', f: c => cpx(c.price) },
    { k: 'chg1h', h: '1h', f: c => pctTxt(c.chg1h) }, { k: 'chg1d', h: '24h', f: c => pctTxt(c.chg1d) },
    { k: 'chg1w', h: '7d', f: c => pctTxt(c.chg1w) }, { k: 'chg1m', h: '30d', f: c => pctTxt(c.chg1m) }, { k: 'chg1y', h: '1y', f: c => pctTxt(c.chg1y) },
    { k: 'mcap', h: 'Market cap', f: c => cbig(c.mcap) }, { k: 'vol', h: 'Volume 24h', f: c => cbig(c.vol) },
    { k: 'athChg', h: 'From ATH', f: c => pctTxt(c.athChg, 1) },
    { k: 'spark', h: 'Last 7 days', sv: c => c.chg1w, f: c => `<span style="display:inline-block;width:110px">${spark(c.spark, 110, 26)}</span>` },
  ], d.coins, { sort: prev.s, asc: prev.a, onRow: c => location.hash = '#/coin/' + encodeURIComponent(c.id), onSort: (s2, a2) => $('#cT').dataset.sort = JSON.stringify({ s: s2, a: a2 }) });
};
VIEWS.coin = async (id) => {
  const v = $('#view');
  const d = await loadCrypto();
  const c = d.coins.find(x => x.id === id);
  if (!c) { v.innerHTML = '<div class="empty">Coin not found. <a href="#/crypto">Back to crypto</a></div>'; return; }
  const RANGES = [['1D', 1], ['7D', 7], ['1M', 30], ['3M', 90], ['1Y', 365]];
  let range = sessionStorage.getItem('crng') || '7D';
  v.innerHTML = `<div class="stock-head"><div><div class="muted" style="font-size:11px">Crypto · rank #${c.rank ?? '—'}</div>
      <h1><img class="coin-img" src="${esc(c.image)}" alt="" style="width:24px;height:24px">${esc(c.name)} <span class="muted" style="font-size:14px">${esc(c.sym)}</span></h1></div>
      <div><div class="px">${cpx(c.price)}</div><div>${pctTxt(c.chg1d)} <span class="muted" style="font-size:11px">24h</span></div></div></div>
    <div class="grid" style="grid-template-columns:minmax(0,1fr) 300px;align-items:start" id="coinGrid">
      <div class="panel"><div class="toolbar" style="margin-bottom:8px"><div class="seg" id="crng">${RANGES.map(([l]) => `<button data-r="${l}">${l}</button>`).join('')}</div></div><div class="chart-box" id="cchart"></div></div>
      <div class="panel"><h3 style="margin-bottom:8px">Key figures</h3><dl class="kv">
        <dt>Market cap</dt><dd>${cbig(c.mcap)}</dd><dt>24h volume</dt><dd>${cbig(c.vol)}</dd>
        <dt>Circulating supply</dt><dd>${c.supply ? vol(c.supply) : '—'}</dd><dt>All-time high</dt><dd>${cpx(c.ath)}</dd><dt>From all-time high</dt><dd>${pctTxt(c.athChg, 1)}</dd>
        <dt>1h</dt><dd>${pctTxt(c.chg1h)}</dd><dt>7d</dt><dd>${pctTxt(c.chg1w)}</dd><dt>30d</dt><dd>${pctTxt(c.chg1m)}</dd><dt>1y</dt><dd>${pctTxt(c.chg1y)}</dd></dl></div></div>`;
  if (innerWidth < 900) $('#coinGrid').style.gridTemplateColumns = '1fr';
  let chart;
  const draw = async () => {
    $$('#crng button').forEach(b => b.classList.toggle('on', b.dataset.r === range));
    const days = RANGES.find(x => x[0] === range)[1], el = $('#cchart');
    const j = await getJSON(`${CG}/coins/${encodeURIComponent(id)}/market_chart?vs_currency=usd&days=${days}`, false).catch(() => null);
    if (chart) { chart.remove(); S.charts = S.charts.filter(x => x !== chart); }
    if (!j?.prices?.length) { el.innerHTML = '<div class="empty">Chart unavailable (CoinGecko rate limit). Try again in a minute.</div>'; return; }
    el.innerHTML = '';
    chart = LightweightCharts.createChart(el, chartOpts(el)); S.charts.push(chart);
    const k = cur() === 'INR' ? usdinr() : 1, pts = [], seen = new Set();
    for (const [t, p] of j.prices) { const tt = Math.floor(t / 1000); if (!seen.has(tt)) { seen.add(tt); pts.push({ time: tt + 19800 * (cur() === 'INR'), value: p * k }); } }
    const up = pts[pts.length - 1].value >= pts[0].value;
    chart.addAreaSeries({ lineColor: up ? '#2ea043' : '#e5534b', topColor: up ? 'rgba(46,160,67,.25)' : 'rgba(229,83,75,.25)', bottomColor: 'rgba(0,0,0,0)', lineWidth: 2 }).setData(pts);
    chart.timeScale().fitContent(); autoResize(chart, el);
  };
  $('#crng').onclick = e => { const b = e.target.closest('button'); if (b) { range = b.dataset.r; sessionStorage.setItem('crng', range); draw(); } };
  draw();
};

// ════════════════════════════════════════════════════════════════════════════
// Mutual funds (AMFI NAVs; fund history live from mfapi.in)
// ════════════════════════════════════════════════════════════════════════════
VIEWS.funds = async () => {
  const v = $('#view');
  v.innerHTML = '<div class="loading">Loading mutual funds…</div>';
  const d = S.mf || (S.mf = await getJSON('data/mf.json').catch(() => null));
  if (!d?.funds?.length) { v.innerHTML = '<div class="empty">Mutual fund data is not available right now.</div>'; return; }
  const st = JSON.parse(sessionStorage.getItem('mf') || '{"grp":"Equity","plan":"Direct","cat":"","amc":"","q":"","sort":"cagr3y"}');
  const groups = [...new Set(d.funds.map(f => f.grp))].sort();
  v.innerHTML = `<p class="muted" style="font-size:11px;margin-bottom:12px">Source: AMFI. NAV date ${esc(d.asOf)} · ${d.funds.length.toLocaleString()} open-ended growth plans. Returns up to 1 year are absolute; 3Y and 5Y are annualised (CAGR). Click a fund for its NAV chart.</p>
    <div class="toolbar">
      <div class="seg" id="mfG"><button data-g="">All</button>${groups.map(g => `<button data-g="${esc(g)}">${esc(g)}</button>`).join('')}</div>
      <div class="seg" id="mfP"><button data-p="Direct">Direct</button><button data-p="Regular">Regular</button><button data-p="">Both</button></div>
    </div>
    <div class="toolbar"><input class="btn" id="mfQ" placeholder="Search fund name" style="width:240px">
      <select id="mfC"></select><select id="mfA"></select><span class="muted" id="mfN" style="font-size:11px"></span></div>
    <div class="tbl-wrap" id="mfT" style="max-height:72vh"></div>`;
  $('#mfQ').value = st.q;
  const save = () => sessionStorage.setItem('mf', JSON.stringify(st));
  const draw = () => {
    $$('#mfG button').forEach(b => b.classList.toggle('on', b.dataset.g === st.grp));
    $$('#mfP button').forEach(b => b.classList.toggle('on', b.dataset.p === st.plan));
    const base = d.funds.filter(f => (!st.grp || f.grp === st.grp) && (!st.plan || f.plan === st.plan));
    const cats = [...new Set(base.map(f => f.cat))].sort(), amcs = [...new Set(base.map(f => f.amc))].sort();
    if (!cats.includes(st.cat)) st.cat = ''; if (!amcs.includes(st.amc)) st.amc = '';
    $('#mfC').innerHTML = `<option value="">All categories</option>${cats.map(c => `<option ${c === st.cat ? 'selected' : ''}>${esc(c)}</option>`).join('')}`;
    $('#mfA').innerHTML = `<option value="">All fund houses</option>${amcs.map(c => `<option ${c === st.amc ? 'selected' : ''}>${esc(c)}</option>`).join('')}`;
    const q = st.q.toLowerCase();
    const rows = base.filter(f => (!st.cat || f.cat === st.cat) && (!st.amc || f.amc === st.amc) && (!q || f.name.toLowerCase().includes(q)));
    // category averages, so each fund can be read against its peers
    const avg = {}; rows.forEach(f => { const a = avg[f.cat] ||= { n: 0, s: 0 }; if (f.cagr3y != null) { a.n++; a.s += f.cagr3y; } });
    $('#mfN').textContent = `${rows.length.toLocaleString()} funds`;
    table($('#mfT'), [
      { k: 'name', h: 'Fund', l: 1, f: f => `<span class="sym">${esc(f.name.replace(/\s*-\s*(Direct|Regular) Plan.*$/i, ''))}</span><span class="sub">${esc(f.amc)} · ${esc(f.cat)} · ${f.plan}</span>` },
      { k: 'nav', h: 'NAV ₹', f: f => num(f.nav, 2, 'en-IN') },
      { k: 'chg1d', h: '1D', f: f => pctTxt(f.chg1d) }, { k: 'chg1w', h: '1W', f: f => pctTxt(f.chg1w) }, { k: 'chg1m', h: '1M', f: f => pctTxt(f.chg1m) },
      { k: 'chg3m', h: '3M', f: f => pctTxt(f.chg3m) }, { k: 'chg6m', h: '6M', f: f => pctTxt(f.chg6m) }, { k: 'chg1y', h: '1Y', f: f => pctTxt(f.chg1y) },
      { k: 'cagr3y', h: '3Y CAGR', f: f => pctTxt(f.cagr3y) },
      { k: 'vsCat', h: 'vs category (3Y)', title: '3Y CAGR minus the average 3Y CAGR of funds in the same category shown', sv: f => f.cagr3y == null || !avg[f.cat]?.n ? null : f.cagr3y - avg[f.cat].s / avg[f.cat].n,
        f: f => { const a = avg[f.cat]; return f.cagr3y == null || !a?.n ? '<span class="muted">—</span>' : pctTxt(f.cagr3y - a.s / a.n) + '<span class="muted"> pts</span>'; } },
      { k: 'cagr5y', h: '5Y CAGR', f: f => pctTxt(f.cagr5y) },
    ], rows, { sort: st.sort, limit: 500, onRow: f => location.hash = '#/fund/' + f.code, onSort: (s2) => { st.sort = s2; save(); } });
    if (rows.length > 500) $('#mfT').insertAdjacentHTML('beforeend', '<div class="muted" style="padding:10px;font-size:11px">Showing the top 500 for this sort. Narrow with search or filters to see the rest.</div>');
    save();
  };
  $('#mfG').onclick = e => { const b = e.target.closest('button'); if (b) { st.grp = b.dataset.g; st.cat = ''; draw(); } };
  $('#mfP').onclick = e => { const b = e.target.closest('button'); if (b) { st.plan = b.dataset.p; draw(); } };
  $('#mfC').onchange = e => { st.cat = e.target.value; draw(); };
  $('#mfA').onchange = e => { st.amc = e.target.value; draw(); };
  $('#mfQ').oninput = e => { st.q = e.target.value; draw(); };
  draw();
};
VIEWS.fund = async (code) => {
  const v = $('#view');
  const d = S.mf || (S.mf = await getJSON('data/mf.json').catch(() => ({ funds: [] })));
  const f = d.funds.find(x => String(x.code) === code);
  v.innerHTML = '<div class="loading">Loading NAV history…</div>';
  const h = await getJSON(`https://api.mfapi.in/mf/${encodeURIComponent(code)}`, false).catch(() => null);
  if (!f && !h?.meta) { v.innerHTML = '<div class="empty">Fund not found. <a href="#/funds">Back to mutual funds</a></div>'; return; }
  const name = f?.name || h.meta.scheme_name;
  const RANGES = [['1M', 30], ['6M', 182], ['1Y', 365], ['3Y', 1095], ['5Y', 1826], ['Max', 99999]];
  let range = sessionStorage.getItem('frng') || '3Y';
  const pts = (h?.data || []).map(x => { const [dd, mm, yy] = x.date.split('-'); return { time: `${yy}-${mm}-${dd}`, value: +x.nav }; }).reverse();
  v.innerHTML = `<div class="stock-head"><div><div class="muted" style="font-size:11px">${esc(f?.amc || h.meta.fund_house)} · ${esc(f?.cat || h.meta.scheme_category)}</div>
      <h1>${esc(name)}</h1></div>
      <div><div class="px">₹${num(f?.nav ?? pts[pts.length - 1]?.value, 4, 'en-IN')}</div><div>${pctTxt(f?.chg1d)} <span class="muted" style="font-size:11px">NAV ${esc(f?.date || h.data?.[0]?.date || '')}</span></div></div></div>
    <div class="grid" style="grid-template-columns:minmax(0,1fr) 300px;align-items:start" id="fundGrid">
      <div class="panel"><div class="toolbar" style="margin-bottom:8px"><div class="seg" id="frng">${RANGES.map(([l]) => `<button data-r="${l}">${l}</button>`).join('')}</div><span class="muted" id="fret" style="font-size:12px"></span></div><div class="chart-box" id="fchart"></div></div>
      <div class="panel"><h3 style="margin-bottom:8px">Returns</h3><dl class="kv">
        ${[['1 day', 'chg1d'], ['1 week', 'chg1w'], ['1 month', 'chg1m'], ['3 months', 'chg3m'], ['6 months', 'chg6m'], ['1 year', 'chg1y'], ['3 years (CAGR)', 'cagr3y'], ['5 years (CAGR)', 'cagr5y']].map(([l, k]) => `<dt>${l}</dt><dd>${pctTxt(f?.[k])}</dd>`).join('')}
        <dt>Plan</dt><dd>${esc(f?.plan || '—')}</dd><dt>AMFI code</dt><dd>${esc(code)}</dd></dl></div></div>`;
  if (innerWidth < 900) $('#fundGrid').style.gridTemplateColumns = '1fr';
  if (!pts.length) { $('#fchart').innerHTML = '<div class="empty">NAV history unavailable right now.</div>'; return; }
  let chart;
  const draw = () => {
    $$('#frng button').forEach(b => b.classList.toggle('on', b.dataset.r === range));
    const cut = new Date(Date.now() - RANGES.find(x => x[0] === range)[1] * 864e5).toISOString().slice(0, 10);
    const data = pts.filter(p => p.time >= cut), el = $('#fchart');
    if (chart) { chart.remove(); S.charts = S.charts.filter(x => x !== chart); }
    chart = LightweightCharts.createChart(el, chartOpts(el)); S.charts.push(chart);
    const up = data[data.length - 1].value >= data[0].value;
    chart.addAreaSeries({ lineColor: up ? '#2ea043' : '#e5534b', topColor: up ? 'rgba(46,160,67,.25)' : 'rgba(229,83,75,.25)', bottomColor: 'rgba(0,0,0,0)', lineWidth: 2 }).setData(data);
    chart.timeScale().fitContent(); autoResize(chart, el);
    $('#fret').innerHTML = `${range}: ${pctTxt((data[data.length - 1].value / data[0].value - 1) * 100)}`;
  };
  $('#frng').onclick = e => { const b = e.target.closest('button'); if (b) { range = b.dataset.r; sessionStorage.setItem('frng', range); draw(); } };
  draw();
};

// ── Search ────────────────────────────────────────────────────────────────────
// opts.all: also search crypto coins and mutual funds (main search box only)
function searchBox(input, box, onPick, opts = {}) {
  let sel = 0, res = [];
  const score = (code, name, q) => { const c = (code || '').toLowerCase(), n = (name || '').toLowerCase();
    return c === q ? 0 : c.startsWith(q) ? 1 : n.startsWith(q) ? 2 : n.split(/[\s\-&(]+/).some(w => w.startsWith(q)) ? 3 : c.includes(q) || n.includes(q) ? 4 : 9; };
  const top = (list, key, n) => list.map(x => [key(x), x]).filter(x => x[0] < 9).sort((a, b) => a[0] - b[0]).slice(0, n).map(x => x[1]);
  const render = () => {
    const q = input.value.trim().toLowerCase();
    if (!q) { box.classList.remove('open'); return; }
    const mk = (r, sc) => ({ sc, big: mcapUSD(r) || 0, type: r.kind === 'index' ? (r.mkt === 'MACRO' ? 'Market' : 'Index') : r.mkt === 'IN' ? 'NSE' : r.mkt === 'US' ? 'NASDAQ' : 'Market', code: r.code, name: r.name, chg: r.chg1d, r,
      go: () => onPick(r) });
    const stocksRes = S.rows.map(r => [score(r.code, r.name, q), r]).filter(x => x[0] < 9)
      .sort((a, b) => a[0] - b[0] || (mcapUSD(b[1]) || 0) - (mcapUSD(a[1]) || 0)).slice(0, opts.all ? 7 : 10).map(x => mk(x[1], x[0]));
    res = stocksRes;
    if (opts.all) {
      const coins = top(S.crypto?.coins || [], c => score(c.sym, c.name, q), 4).map(c => ({ sc: score(c.sym, c.name, q), big: c.mcap || 0, type: 'Crypto', code: c.sym, name: c.name, chg: c.chg1d,
        go: () => location.hash = '#/coin/' + encodeURIComponent(c.id) }));
      const funds = q.length < 3 ? [] : top(S.mf?.funds || [], f => { const sc = score('', f.name, q); return sc < 9 && f.plan === 'Direct' ? sc : 9; }, 4)
        .map(f => ({ sc: score('', f.name, q) + 0.5, big: 0, type: 'Fund', code: f.amc, name: f.name.replace(/\s*-\s*(Direct|Regular) Plan.*$/i, ''), chg: f.chg1d,
          go: () => location.hash = '#/fund/' + f.code }));
      // one list ranked by match quality (exact symbol first), then size
      res = [...stocksRes, ...coins, ...funds].sort((a, b) => a.sc - b.sc || b.big - a.big).slice(0, 12);
    }
    sel = 0;
    box.innerHTML = res.map((x, i) => `<a href="#" data-i="${i}" class="${i === sel ? 'sel' : ''}"><span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${opts.all ? `<span class="pill" style="margin-right:6px">${x.type}</span>` : ''}<span class="sym">${esc(x.code)}</span> <span class="muted">${esc(x.name)}</span></span><span style="flex:none">${pctTxt(x.chg)}</span></a>`).join('')
      || `<div class="muted" style="padding:8px 12px">No match${opts.all && (!S.crypto || !S.mf) ? ' yet — still loading coins and funds' : ''}</div>`;
    box.classList.add('open');
    $$('a', box).forEach(a => a.onmousedown = e => { e.preventDefault(); pick(res[+a.dataset.i]); });
  };
  const pick = x => { if (!x) return; input.value = ''; box.classList.remove('open'); x.go(); };
  input.oninput = render;
  input.onfocus = () => { // load coins and funds the first time someone searches
    if (!opts.all) return;
    if (!S.crypto) loadCrypto().then(() => input.value && render());
    if (!S.mf) getJSON('data/mf.json').then(d => { S.mf = S.mf || d; if (input.value) render(); }).catch(() => { });
  };
  input.onkeydown = e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); sel = Math.max(0, Math.min(res.length - 1, sel + (e.key === 'ArrowDown' ? 1 : -1))); $$('a', box).forEach((a, i) => a.classList.toggle('sel', i === sel)); }
    else if (e.key === 'Enter') pick(res[sel]);
    else if (e.key === 'Escape') { box.classList.remove('open'); input.blur(); }
  };
  input.onblur = () => setTimeout(() => box.classList.remove('open'), 150);
}
searchBox($('#search'), $('#searchResults'), r => location.hash = '#/stock/' + encodeURIComponent(r.sym), { all: true });
addEventListener('keydown', e => { if (e.key === '/' && document.activeElement.tagName !== 'INPUT') { e.preventDefault(); $('#search').focus(); } });

// ── Boot & live refresh ───────────────────────────────────────────────────────
(async () => {
  const hol = await getJSON('data/holidays.json').catch(() => ({}));
  HOL = { NSE: Object.fromEntries((hol.NSE || []).map(h => [h.date, h.name])), US: Object.fromEntries((hol.US || []).map(h => [h.date, h.name])) };
  getJSON('data/ipos.json').then(d => { S.ipos = d; renderStatus(); }).catch(() => { });
  await loadSnapshot(true);
  if (!S.rows.length) return;
  route(false);
  setInterval(renderStatus, 30e3);
  setInterval(async () => {
    if (document.hidden) return;
    const view = (location.hash.match(/^#\/([^/]+)/) || [])[1];
    if (view === 'crypto') { await loadCrypto(true); VIEWS.crypto('', true); }
  }, 30e3);
  setInterval(async () => {
    if (document.hidden) return;
    if (await loadSnapshot(false)) {
      S.news = null; S.fund = null;
      const view = (location.hash.match(/^#\/([^/]+)/) || [])[1] || 'overview';
      if (view === 'screener') VIEWS.screener.refresh?.();
      else if (['overview', 'heatmap', 'movers', 'sectors', 'watchlist'].includes(view)) route(true);
      toast('Prices updated');
    }
  }, 60e3);
})();
