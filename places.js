// Search suggestions from the app's own list of UK towns, streets and places (see places/).
// Everything typed is matched on the phone; nothing is sent anywhere.
(function (root) {
  const BASE = 'places/', MILE = 1609.344;
  const cache = {};
  const load = f => cache[f] ||= fetch(BASE + f).then(r => { if (!r.ok) throw new Error(f); return r.json(); }).catch(e => { delete cache[f]; throw e; });
  const norm = s => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f'’.]/g, '').replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim();
  const far = (a, lat, lon) => Math.hypot((lon - a.lon) * Math.cos(a.lat * Math.PI / 180), lat - a.lat) * 111195;

  let towns;
  const loadTowns = () => towns ||= load('towns.json').then(l => l.map(([name, parent, lat, lon, rank]) => ({ name, parent, lat, lon, rank, key: norm(name) }))).catch(e => { towns = null; throw e; });
  const parsed = {};
  async function loadCell(id, idx) {
    return parsed[id] ||= load(id + '.json').then(c => {
      const [cy, cx] = id.split('_').map(Number);
      return c.p.map(([name, t, la, lo, k]) => ({ name, town: c.t[t], kind: idx.kinds[k], street: k === 0, lat: cy * idx.dlat + la / 1e4, lon: cx * idx.dlon + lo / 1e4, key: norm(name) }));
    }).catch(e => { delete parsed[id]; throw e; });
  }
  // Everything in the squares touching a point: roughly 6 to 12 miles each way.
  async function around(pt) {
    const idx = await load('index.json'), have = idx.set ||= new Set(idx.cells);
    const cy = Math.floor(pt.lat / idx.dlat), cx = Math.floor(pt.lon / idx.dlon), ids = [];
    for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) { const id = `${cy + y}_${cx + x}`; if (have.has(id)) ids.push(id); }
    return (await Promise.all(ids.map(id => loadCell(id, idx).catch(() => [])))).flat();
  }
  const place = x => ({ name: x.name, lat: x.lat, lon: x.lon, detail: x.street ? x.town : `${x.kind} · ${x.town}` });
  const town = t => ({ name: t.name, lat: t.lat, lon: t.lon, detail: t.parent });

  /* Order: up to 4 nearby names that start with what was typed, nearest first (towns, then
     streets and stations, get a head start over shops); then towns
     anywhere in the UK; then more nearby names, including ones where a later word matches. */
  async function suggest(typed, near) {
    const q = norm(typed.replace(/^\s*\d+[a-z]?[\s,]+(?=\S{2})/i, '')); // "12 High St" -> "High St"
    if (q.length < 2) return [];
    const [all, local] = await Promise.all([loadTowns(), near ? around(near).catch(() => []) : []]);

    // "high street derby": look for the first part around the town named at the end.
    const words = q.split(' '), inTown = [];
    for (let n = Math.min(3, words.length - 1); n > 0 && !inTown.length; n--) {
      const tail = words.slice(-n).join(' '), head = words.slice(0, -n).join(' ');
      if (head.length < 2) continue;
      const hits = all.filter(t => t.key === tail).sort((a, b) => near ? far(near, a.lat, a.lon) / (a.rank * a.rank) - far(near, b.lat, b.lon) / (b.rank * b.rank) : b.rank - a.rank).slice(0, 1);
      for (const t of hits) inTown.push(...(await around(t).catch(() => [])).filter(x => starts(x.key, head) && far(t, x.lat, x.lon) < 6 * MILE).map(x => ({ ...x, d: far(t, x.lat, x.lon) })));
    }
    inTown.sort((a, b) => a.d - b.d);

    const dist = x => near ? far(near, x.lat, x.lon) : 0;
    const localTowns = near ? all.filter(t => t.rank > 1 && dist(t) < 12 * MILE) : [];
    const pool = [...local.map(x => ({ ...place(x), key: x.key, d: dist(x) * (x.street || x.kind === 'Station' ? .5 : 1) })), ...localTowns.map(t => ({ ...town(t), key: t.key, d: dist(t) * .2 }))];
    const first = pool.filter(x => starts(x.key, q)).sort((a, b) => a.d - b.d);
    const later = pool.filter(x => !x.key.startsWith(q) && (' ' + x.key).includes(' ' + q)).sort((a, b) => a.d - b.d);
    const wide = all.filter(t => t.key.startsWith(q)).sort((a, b) => (b.key === q) * b.rank - (a.key === q) * a.rank || b.rank - a.rank || dist(a) - dist(b)).map(town);

    const seen = new Set(), out = [];
    const add = (list, max) => { for (const x of list) { if (max <= 0 || out.length >= 8) return; const id = x.name + '|' + x.detail; if (!seen.has(id)) { seen.add(id); max--; out.push({ name: x.name, detail: x.detail, lat: x.lat, lon: x.lon }); } } };
    add(inTown.map(place), 4); add(first, 4); add(wide, 3); add(first, 8); add(later, 8); add(wide, 8);
    return out;
  }
  const SHORT = { st: 'street', rd: 'road', ave: 'avenue', ln: 'lane', dr: 'drive', cl: 'close' };
  function starts(key, q) {
    if (key.startsWith(q)) return true;
    const w = q.split(' '), full = SHORT[w[w.length - 1]];
    return !!full && w.length > 1 && key.startsWith([...w.slice(0, -1), full].join(' '));
  }
  root.Places = { suggest, norm, warm: near => { loadTowns().catch(() => {}); if (near) around(near).catch(() => {}); } };
})(typeof window === 'undefined' ? globalThis : window);
