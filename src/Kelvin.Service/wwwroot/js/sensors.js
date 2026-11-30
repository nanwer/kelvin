// Sensors: every temperature Kelvin can read, grouped by the part it belongs to. Live values come
// with the app's regular updates; the low, high and small chart for the last hour come from the
// service's history.
import { api } from './app.js';
import { esc, thermal, fmtTemp } from './util.js';

const GROUPS = [
  { role: 'cpu', title: 'Processor' },
  { role: 'gpu', title: 'Graphics card' },
  { role: 'board', title: 'Motherboard' },
  { role: 'other', title: 'Other' },
];

// A reading outside this range isn't a temperature: it's a header with nothing attached.
const plausible = (v) => v != null && isFinite(v) && v > 0 && v < 125;

// Motherboards report through more than one chip, and the chips reuse names ("CPU", "Motherboard").
// The id says which chip a reading came from, e.g. /lpc/nct6798d/0/temperature/1 or /lpc/ec/temperature/0.
function source(sensor) {
  const m = /^\/lpc\/([^/]+)\//.exec(sensor.id);
  if (!m) return '';
  return m[1] === 'ec' ? 'Embedded controller' : `Sensor chip (${m[1].toUpperCase()})`;
}

function spark(values) {
  const pts = values.filter(plausible);
  if (pts.length < 2) return '';
  const w = 160, h = 28;
  // At most one point per pixel or so: an hour is 720 readings.
  const step = Math.max(1, Math.floor(values.length / w));
  const picked = [];
  for (let i = 0; i < values.length; i += step) if (plausible(values[i])) picked.push([i, values[i]]);
  const min = Math.min(...pts), max = Math.max(...pts);
  const lo = Math.min(min, (min + max) / 2 - 3), hi = Math.max(max, (min + max) / 2 + 3);
  const n = Math.max(values.length - 1, 1);
  const d = picked.map(([i, v], k) => `${k ? 'L' : 'M'}${((i / n) * w).toFixed(1)},${(h - 2 - ((v - lo) / (hi - lo)) * (h - 4)).toFixed(1)}`).join('');
  return `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" preserveAspectRatio="none" aria-hidden="true"><path d="${d}" fill="none" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke" stroke-linejoin="round"/></svg>`;
}

export function sensorsView(root) {
  root.innerHTML = `<div class="page">
    <header class="page-head"><div><h1>Sensors</h1><p>Every temperature Kelvin can read, grouped by the part it belongs to. Low and high are for the last hour.</p></div>
      <div class="actions"><a class="btn" href="#/history">Charts over time</a></div></header>
    <div class="stack" id="sx-groups"></div>
  </div>`;

  const host = root.querySelector('#sx-groups');
  let structure = '';
  let hour = {};   // sensor id -> the last hour's readings
  let lastState = null;
  let destroyed = false;

  async function loadHour() {
    try {
      const data = await api('GET', '/history?range=hour');
      if (destroyed) return;
      hour = Object.fromEntries(data.series.filter((s) => s.kind === 'temperature').map((s) => [s.id, s.values]));
      if (lastState) fillHour();
    } catch { /* the service is restarting; the next round picks it up */ }
  }
  const timer = setInterval(loadHour, 15000);
  loadHour();

  function fillHour() {
    for (const row of host.querySelectorAll('tr[data-id]')) {
      const values = (hour[row.dataset.id] ?? []).filter(plausible);
      row.querySelector('.sx-spark').innerHTML = spark(hour[row.dataset.id] ?? []);
      row.querySelector('.sx-lo').textContent = values.length ? `${fmtTemp(Math.min(...values))}°` : '–';
      row.querySelector('.sx-hi').textContent = values.length ? `${fmtTemp(Math.max(...values))}°` : '–';
    }
  }

  return {
    update(state) {
      lastState = state;
      const temps = state.sensors.filter((s) => s.kind === 'temperature' && s.role !== 'virtual');
      const key = temps.map((s) => s.id).join('|');
      if (key !== structure) {
        structure = key;
        if (!temps.length) {
          host.innerHTML = '<section class="panel"><div class="empty"><strong>No temperature sensors found</strong><span>Kelvin couldn\'t read any temperatures on this PC.</span></div></section>';
          return;
        }
        host.innerHTML = GROUPS.map((g) => {
          const mine = temps.filter((s) => (GROUPS.some((x) => x.role === s.role) ? s.role : 'other') === g.role);
          if (!mine.length) return '';
          // The main reading first, then by where it comes from, in the order the hardware lists them.
          const sections = new Map();
          for (const s of [...mine].sort((a, b) => b.primary - a.primary)) {
            const where = source(s);
            if (!sections.has(where)) sections.set(where, []);
            sections.get(where).push(s);
          }
          const hardware = [...new Set(mine.map((s) => s.hardware))].join(', ');
          return `<section class="panel" data-role="${g.role}">
            <div class="panel-head"><h2>${g.title}</h2><span class="meta"><span class="sx-load"></span>${esc(hardware)}</span></div>
            <table class="sx-table"><thead><tr><th>Sensor</th><th class="num">Now</th><th>Last hour</th><th class="num">Low</th><th class="num">High</th></tr></thead>
            <tbody>${[...sections].map(([where, list]) => `
              ${where && sections.size > 1 ? `<tr class="sx-sub"><th colspan="5" scope="rowgroup">${esc(where)}</th></tr>` : ''}
              ${list.map((s) => `<tr data-id="${esc(s.id)}">
                <td>${esc(s.name)}${s.primary ? ' <span class="tag" title="The reading Kelvin uses for this part on the Overview, in safety limits and in Health">Main</span>' : ''}</td>
                <td class="num sx-now"></td>
                <td class="sx-spark"></td>
                <td class="num sx-lo">–</td><td class="num sx-hi">–</td></tr>`).join('')}`).join('')}
            </tbody></table></section>`;
        }).join('');
        fillHour();
      }

      for (const s of temps) {
        const row = host.querySelector(`tr[data-id="${CSS.escape(s.id)}"]`);
        if (!row) continue;
        const ok = plausible(s.value);
        row.classList.toggle('sx-none', !ok);
        row.querySelector('.sx-now').innerHTML = ok
          ? `<i class="sx-dot" style="background:${thermal(s.value)}"></i><strong>${s.value.toFixed(1)}</strong><small>°C</small>`
          : '<span class="faint" title="This sensor isn\'t reporting a real temperature. Usually nothing is attached to it.">No reading</span>';
      }
      for (const g of GROUPS) {
        const el = host.querySelector(`[data-role="${g.role}"] .sx-load`);
        const load = state.sensors.find((s) => s.kind === 'load' && s.role === g.role);
        if (el) el.textContent = load ? `${Math.round(load.value)}% load · ` : '';
      }
    },
    destroy() { destroyed = true; clearInterval(timer); },
  };
}
