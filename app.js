const R = Routing, $ = id => document.getElementById(id);
const VALHALLA = 'https://valhalla1.openstreetmap.de/';
// Full address search. Its rules forbid search-as-you-type, so it only runs when asked for;
// suggestions while typing come from places.js.
const ADDRESSES = 'https://nominatim.openstreetmap.org/search';
const POSTCODES = 'https://api.postcodes.io/postcodes/';
const STYLE = 'https://tiles.openfreemap.org/styles/liberty';

const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('satnav.' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('satnav.' + k, JSON.stringify(v)); } catch {} },
};
const el = (tag, text, cls) => { const e = document.createElement(tag); if (text != null) e.textContent = text; if (cls) e.className = cls; return e; };

const S = {
  vehicle: R.VEHICLES[store.get('vehicle')] ? store.get('vehicle') : '50',
  speeds: store.get('speeds', {}), avoid: store.get('avoidMotorways', {}), noDual: store.get('noDual', false), muted: store.get('muted', false),
  recent: store.get('recent', []), home: store.get('home', null), saved: store.get('saved', []), from: null, to: null, me: null,
  routes: [], pick: 0, driving: false, follow: true, along: null, offCount: 0, lastReroute: 0, spoken: {},
};
const avoiding = () => R.VEHICLES[S.vehicle].locked || (S.avoid[S.vehicle] ?? R.VEHICLES[S.vehicle].avoid);
const mph = () => { const v = R.VEHICLES[S.vehicle]; return !v.fixed && S.speeds[S.vehicle] || v.speed; };

/* ---------- Map ---------- */
const map = new maplibregl.Map({ container: 'map', style: STYLE, center: [-1.8, 53], zoom: 5.3, attributionControl: false });
map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: 'Routing: Valhalla / FOSSGIS · Search: Nominatim, Overture Maps · Cameras: OpenStreetMap' }), 'top-left');
// Show the map credits at first, then fold them into the (i) button.
setTimeout(() => document.querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show'), 6000);
let mapReady = false;
map.on('load', () => {
  mapReady = true;
  map.addSource('routes', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  const layer = (id, main, color, width) => map.addLayer({ id, type: 'line', source: 'routes', filter: ['==', ['get', 'main'], main],
    layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': color, 'line-width': width } });
  layer('alt', false, '#8fa3b5', 7); layer('mainEdge', true, '#ffffff', 14); layer('main', true, '#8b3dff', 9);
  drawCameras();
  drawRoutes();
});
map.on('click', 'alt', e => { if (!S.driving) choose(e.features[0].properties.i); });
map.on('dragstart', () => { S.follow = false; });

// Press and hold on the map to set a destination.
let hold;
const dropPin = ll => { if (!S.driving) setPlace('to', { name: 'Dropped pin', detail: '', lat: ll.lat, lon: ll.lng }); };
map.on('contextmenu', e => dropPin(e.lngLat));
map.on('touchstart', e => { clearTimeout(hold); if (e.points.length === 1) hold = setTimeout(() => dropPin(e.lngLat), 650); });
['touchmove', 'touchend', 'touchcancel', 'movestart'].forEach(t => map.on(t, () => clearTimeout(hold)));

const meEl = el('div', null, 'me');
const meMarker = new maplibregl.Marker({ element: meEl, rotationAlignment: 'map', pitchAlignment: 'map' });
const toMarker = new maplibregl.Marker({ color: '#b3261e' });

function drawRoutes() {
  if (!mapReady) return;
  map.getSource('routes').setData({ type: 'FeatureCollection', features: S.routes
    .map((r, i) => ({ type: 'Feature', properties: { i, main: i === S.pick }, geometry: { type: 'LineString', coordinates: r.line } }))
    .filter(f => !S.driving || f.properties.main) });
}
function fitRoute() {
  const r = S.routes[S.pick]; if (!r) return;
  const b = new maplibregl.LngLatBounds(); r.line.forEach(p => b.extend(p));
  const wide = innerWidth >= 760, sheet = $('plan').offsetHeight;
  map.fitBounds(b, { padding: wide ? { left: 450, top: 60, right: 60, bottom: 60 } : { left: 40, right: 40, top: 50, bottom: Math.min(sheet, innerHeight * .72) + 45 }, bearing: 0, pitch: 0, duration: 600 });
}

/* ---------- Messages and voice ---------- */
let toastTimer;
function toast(msg, ms = 6000) { $('toast').textContent = msg; $('toast').hidden = false; clearTimeout(toastTimer); if (ms) toastTimer = setTimeout(() => $('toast').hidden = true, ms); }
function say(text, urgent) {
  if (S.muted || !('speechSynthesis' in window)) return;
  if (urgent) speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text); u.lang = 'en-GB'; speechSynthesis.speak(u);
}

/* ---------- Location ---------- */
let watchId = null;
function startWatch() {
  if (!navigator.geolocation) { toast('This browser has no location access.'); return; }
  if (watchId != null) return;
  watchId = navigator.geolocation.watchPosition(onFix, e => {
    if (e.code === 1) { toast('Location is off. Allow it in iPhone Settings → Privacy & Security → Location Services → Safari Websites, or type a start point.', 12000); navigator.geolocation.clearWatch(watchId); watchId = null; }
    else if (S.driving) toast('Waiting for GPS signal…');
  }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
}
function onFix(p) {
  const c = p.coords, first = !S.me;
  if ($('toast').textContent.startsWith('Waiting for GPS')) $('toast').hidden = true;
  S.me = { lat: c.latitude, lon: c.longitude, acc: c.accuracy, speed: c.speed, heading: c.speed > 1.5 && c.heading >= 0 ? c.heading : null };
  showSpeed(); checkLimit(); checkCameras();
  if (S.driving) return drive();
  const moving = S.me.heading != null && S.me.speed > 2, at = [S.me.lon, S.me.lat];
  document.body.classList.toggle('moving', moving);
  meMarker.setLngLat(at).setRotation(moving ? S.me.heading : 0).addTo(map);
  if (moving) keepAwake();
  if (first && !S.routes.length) map.jumpTo({ center: at, zoom: 15 });
  else if (S.follow && !document.body.classList.contains('planning')) map.easeTo({ center: at, duration: 900, easing: t => t, ...(moving && { bearing: S.me.heading, pitch: 45, zoom: 16.2 }) });
  if (first && S.to && !S.from && !S.routes.length) getRoutes();
}
$('locate').onclick = () => { S.follow = true; startWatch(); if (S.me) { if (S.driving) drive(); else map.easeTo({ center: [S.me.lon, S.me.lat], zoom: 15, bearing: 0, pitch: 0 }); } };

/* ---------- Speed and speed limit ---------- */
let limit = 0;
function showSpeed() {
  const v = S.me.speed > 0 ? Math.round(S.me.speed * 2.23694) : 0;
  $('mph').textContent = v; $('speedo').classList.toggle('over', limit > 0 && v > limit + 1);
}
function setLimit(n) { limit = n; $('limit').hidden = !n; $('limit').textContent = n || ''; showSpeed(); }
let asked = null, asking = false;
// On a route the limits are already known. Otherwise look up the road you're on, only after moving.
async function checkLimit() {
  const me = S.me, now = Date.now();
  if (S.driving && S.along != null && S.offCount === 0) return setLimit(R.limitAt(S.routes[S.pick], S.along));
  if (asking || me.acc > 50 || document.hidden) return;
  if (asked && (now - asked.t < 5000 || R.dist([asked.lon, asked.lat], [me.lon, me.lat]) < 50)) return;
  asking = true; asked = { t: now, lat: me.lat, lon: me.lon };
  try {
    const q = { locations: [{ lat: me.lat, lon: me.lon }], costing: 'auto', verbose: true };
    const r = await fetch(VALHALLA + 'locate?json=' + encodeURIComponent(JSON.stringify(q)), { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw 0;
    const turn = e => me.heading == null || e.heading == null ? 0 : Math.abs((e.heading - me.heading + 540) % 360 - 180);
    const best = ((await r.json())[0].edges || []).filter(e => e.distance < 30 && turn(e) < 50).sort((a, b) => a.distance + turn(a) / 4 - b.distance - turn(b) / 4)[0];
    const kph = best?.edge_info?.speed_limit;
    if (!S.driving) setLimit(typeof kph === 'number' && kph > 0 && kph < 150 ? Math.round(kph / R.MPH / 5) * 5 : 0);
  } catch { if (!S.driving) setLimit(0); } // better blank than wrong
  finally { asking = false; }
}

/* ---------- Speed cameras (fixed ones, from OpenStreetMap) ---------- */
let cameras = [], warned = {};
fetch('places/cameras.json').then(r => r.json()).then(l => { cameras = l.map(([lat, lon, mph], id) => ({ id, lat, lon, mph })); drawCameras(); S.routes.forEach(findRouteCameras); }).catch(() => {});
function drawCameras() {
  if (!mapReady || !cameras.length || map.getSource('cameras')) return;
  const c = document.createElement('canvas'); c.width = c.height = 72; const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.beginPath(); g.arc(36, 36, 35, 0, 7); g.fill(); g.fillStyle = '#d62828'; g.beginPath(); g.arc(36, 36, 30, 0, 7); g.fill();
  g.fillStyle = '#fff'; g.beginPath(); g.roundRect(17, 27, 26, 18, 4); g.fill(); g.beginPath(); g.moveTo(45, 34); g.lineTo(56, 28); g.lineTo(56, 44); g.lineTo(45, 38); g.fill();
  map.addImage('camera', g.getImageData(0, 0, 72, 72), { pixelRatio: 2 });
  map.addSource('cameras', { type: 'geojson', data: { type: 'FeatureCollection', features: cameras.map(k => ({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [k.lon, k.lat] } })) } });
  map.addLayer({ id: 'cameras', type: 'symbol', source: 'cameras', minzoom: 10, layout: { 'icon-image': 'camera', 'icon-size': ['interpolate', ['linear'], ['zoom'], 10, .45, 15, 1], 'icon-allow-overlap': true } });
}
function findRouteCameras(r) {
  if (!r || r.cameras && r.cameras.from === cameras) return;
  const xs = r.line.map(p => p[0]), ys = r.line.map(p => p[1]), lim = (a, f) => a.reduce((m, v) => f(m, v)), pad = .001;
  const x0 = lim(xs, Math.min) - pad, x1 = lim(xs, Math.max) + pad, y0 = lim(ys, Math.min) - pad, y1 = lim(ys, Math.max) + pad;
  r.cameras = cameras.filter(k => k.lon > x0 && k.lon < x1 && k.lat > y0 && k.lat < y1).map(k => ({ ...k, ...R.snap(r, [k.lon, k.lat]) })).filter(k => k.off < 25);
  r.cameras.from = cameras;
}
function checkCameras() {
  const me = S.me, v = Math.max(me.speed || 0, 0), reach = Math.max(300, v * 20);
  let best = null;
  if (S.driving && S.along != null) {
    for (const k of S.routes[S.pick].cameras || []) { const d = k.along - S.along; if (d > -15 && d < reach && (!best || d < best.d)) best = { ...k, d }; }
  } else if (me.heading != null) {
    for (const k of cameras) {
      if (Math.abs(k.lat - me.lat) > .01 || Math.abs(k.lon - me.lon) > .02) continue;
      const a = [me.lon, me.lat], b = [k.lon, k.lat], d = R.dist(a, b), t = (R.bearing(a, b) - me.heading) * Math.PI / 180;
      if (Math.cos(t) > 0 && d < reach && Math.abs(Math.sin(t) * d) < 35 && (!best || d < best.d)) best = { ...k, d };
    }
  }
  $('alert').hidden = !best; if (!best) return;
  $('alertText').textContent = 'Speed camera ahead'; $('alertDist').textContent = R.fmtDist(Math.max(0, best.d)) + (best.mph ? ` · ${best.mph} mph limit` : '');
  if (!(Date.now() - warned[best.id] < 120000)) { warned[best.id] = Date.now(); say(`Speed camera ahead.${best.mph ? ` ${best.mph} limit.` : ''}`); }
}

/* ---------- Search ---------- */
let searchTimer, searchNo = 0, active = 'to';
const PC = /^\s*([a-z]{1,2}\d[a-z\d]?)\s*(\d[a-z]{2})\s*$/i;
const here = () => S.me || (map.getZoom() > 8 ? { lat: map.getCenter().lat, lon: map.getCenter().lng } : null);
async function postcode(q) {
  const m = q.match(PC); if (!m) return null;
  const r = await fetch(POSTCODES + encodeURIComponent(m[1] + m[2])).catch(() => null);
  if (!r || !r.ok) return null;
  const p = (await r.json()).result;
  return p.latitude == null ? null : [{ name: p.postcode, detail: [p.parish, p.admin_district].filter(Boolean).join(', '), lat: p.latitude, lon: p.longitude }];
}
// Full address search, house numbers included. Only runs when asked for.
async function fullSearch(q) {
  const near = here(), b = new URLSearchParams({ q, format: 'jsonv2', limit: 6, 'accept-language': 'en' });
  // Rounded so the search service gets the rough area, not an exact position.
  if (near) b.set('viewbox', [near.lon - .5, near.lat + .3, near.lon + .5, near.lat - .3].map(n => n.toFixed(2)).join());
  const r = await fetch(ADDRESSES + '?' + b); if (!r.ok) throw 0;
  return (await r.json()).map(p => {
    let [first, ...rest] = p.display_name.split(', ');
    if (/^\d+[a-z]?$/i.test(first)) first += ' ' + rest.shift();
    return { name: p.name || first, detail: rest.join(', '), lat: +p.lat, lon: +p.lon };
  });
}
const miles = p => { const h = here(); return h ? R.fmtDist(R.dist([h.lon, h.lat], [p.lon, p.lat])) : ''; };
function showPlaces(list, empty) {
  const box = $(active === 'home' ? 'homeResults' : 'results');
  box.replaceChildren(...list.map(p => { const li = el('li'), b = el('button', p.name); b.dataset.name = p.name; b.type = 'button'; if (p.saved) b.prepend(el('span', '★', 'star')); b.append(el('span', miles(p), 'far')); if (p.detail) b.append(el('small', p.detail)); b.onclick = () => setPlace(active, p); li.append(b); return li; }));
  if (!list.length && empty) box.append(el('li', empty));
}
const samePlace = (a, b) => Math.abs(a.lat - b.lat) < 2e-4 && Math.abs(a.lon - b.lon) < 3e-4; // about 20 m
const suggestions = () => [...S.home ? [S.home] : [], ...S.saved, ...S.recent.filter(r => !S.saved.some(p => samePlace(p, r)))];
// Home and saved places only appear here, while choosing a place.
const homeMatches = q => S.home && active !== 'home' && ('home'.startsWith(q) || Places.norm(S.home.detail).startsWith(q)) ? [S.home] : [];
const savedMatches = q => active === 'home' ? [] : S.saved.filter(p => (' ' + Places.norm(p.name)).includes(' ' + q) || Places.norm(p.detail).startsWith(q));
async function runSearch(pressed) {
  const q = $(active).value.trim(), no = ++searchNo;
  if (q.length < 2) return showPlaces(q || active === 'home' ? [] : suggestions());
  try {
    let list = await postcode(q);
    if (!list) {
      const key = Places.norm(q), mine = key ? [...homeMatches(key), ...savedMatches(key)] : [];
      list = pressed ? [...mine, ...await fullSearch(q)] : [...mine, ...await Places.suggest(q, here()).catch(() => [])];
    }
    if (no !== searchNo) return;
    showPlaces(list, pressed ? 'Nothing found. Try adding the town.' : '');
    if (!pressed) offerFullSearch(q);
  } catch {
    if (no !== searchNo) return;
    showPlaces([], pressed ? 'Search isn’t available. Check your signal.' : ''); if (!pressed) offerFullSearch(q);
  }
}
function offerFullSearch(q) {
  const li = el('li'), b = el('button', `Search all addresses for “${q}”`, 'more'); b.type = 'button';
  b.onclick = () => runSearch(true); li.append(b); $(active === 'home' ? 'homeResults' : 'results').append(li);
}
for (const id of ['from', 'to']) {
  $(id).onfocus = () => { document.body.classList.add('planning'); active = id; clearRoutes(); $(id).select(); showPlaces(suggestions()); Places.warm(here()); if (!S.me) startWatch(); };
  $(id).oninput = () => { S[id] = null; clearTimeout(searchTimer); searchNo++; searchTimer = setTimeout(() => runSearch(), 120); };
}
$('search').onsubmit = async e => {
  e.preventDefault(); clearTimeout(searchTimer);
  if (!$(active).value.trim() || S[active]) { document.activeElement.blur(); return getRoutes(); }
  await runSearch(true);
};
function setPlace(id, p) {
  if (id === 'home') return saveHome(p);
  document.body.classList.add('planning');
  active = id;
  S[id] = p; $(id).value = p.name; showPlaces([]); searchNo++; clearTimeout(searchTimer); document.activeElement.blur();
  if (p.name !== 'Dropped pin' && p !== S.home && !p.saved) { S.recent = [p, ...S.recent.filter(x => x.name !== p.name || x.detail !== p.detail)].slice(0, 5); store.set('recent', S.recent); }
  stale = false; showTab('route');
  if (id === 'to') toMarker.setLngLat([p.lon, p.lat]).addTo(map);
  getRoutes();
}

function cancelPlan() {
  document.body.classList.remove('planning'); S.from = S.to = null; $('from').value = $('to').value = '';
  searchNo++; clearTimeout(searchTimer); clearRoutes(); showPlaces([]); toMarker.remove(); S.follow = true;
  if (S.me) map.easeTo({ center: [S.me.lon, S.me.lat], zoom: 15, bearing: 0, pitch: 0 });
}
$('cancel').onclick = cancelPlan;

/* ---------- Saved places: kept on this phone only ---------- */
const keepSaved = () => { store.set('saved', S.saved); drawSaved(); };
const fullDetail = p => [p.name !== 'Dropped pin' && p.name, p.detail].filter(Boolean).join(', ');
// The button under From and To. Hidden while a place is still being chosen.
function drawSave(show) {
  $('saveForm').hidden = true; $('save').hidden = !show || !S.to || S.to === S.home; if ($('save').hidden) return;
  const p = S.saved.find(x => samePlace(x, S.to));
  $('save').classList.toggle('on', !!p); $('save').lastElementChild.textContent = p ? `Saved as ${p.name}` : 'Save this place';
}
$('save').onclick = () => {
  if (S.saved.some(x => samePlace(x, S.to))) { showTab('settings'); $('savedBox').open = true; return $('savedBox').scrollIntoView(); }
  $('save').hidden = true; $('saveForm').hidden = false;
  $('saveName').value = S.to.name === 'Dropped pin' ? '' : S.to.name; $('saveName').focus(); $('saveName').select();
};
$('saveForm').onsubmit = e => {
  e.preventDefault(); if (!S.to) return;
  const name = $('saveName').value.trim() || (S.to.name === 'Dropped pin' ? 'Saved place' : S.to.name);
  const detail = name === S.to.name ? S.to.detail : fullDetail(S.to);
  S.saved.push({ name, detail, lat: S.to.lat, lon: S.to.lon, saved: true });
  document.activeElement.blur(); keepSaved(); drawSave(true);
};
function drawSaved() {
  $('savedNone').hidden = !!S.saved.length;
  $('savedList').replaceChildren(...S.saved.map(p => {
    const li = el('li'), i = el('input'), b = el('button', 'Remove'); i.value = p.name; i.maxLength = 40; i.enterKeyHint = 'done';
    i.setAttribute('aria-label', 'Name'); b.type = 'button'; b.setAttribute('aria-label', 'Remove ' + p.name);
    i.onchange = () => { p.name = i.value.trim() || p.name; if (S.to && samePlace(S.to, p)) drawSave(true); keepSaved(); };
    i.onkeydown = e => { if (e.key === 'Enter') i.blur(); };
    b.onclick = () => { S.saved = S.saved.filter(x => x !== p); keepSaved(); if (S.to) drawSave(true); };
    li.append(i, b); if (p.detail) li.append(el('small', p.detail)); return li;
  }));
}
drawSaved();

/* ---------- Home: kept on this phone only ---------- */
function saveHome(p) {
  S.home = p && { name: 'Home', detail: [p.name, p.detail].filter(Boolean).join(', '), lat: p.lat, lon: p.lon };
  store.set('home', S.home);
  active = 'home'; searchNo++; clearTimeout(searchTimer); showPlaces([]); document.activeElement.blur(); drawHome();
}
function drawHome() {
  $('home').value = S.home ? S.home.detail : ''; $('homeRemove').hidden = !S.home;
}
$('home').onfocus = () => { active = 'home'; Places.warm(here()); $('home').select(); };
$('home').oninput = () => { clearTimeout(searchTimer); searchNo++; searchTimer = setTimeout(() => runSearch(), 120); };
$('homeForm').onsubmit = e => { e.preventDefault(); clearTimeout(searchTimer); active = 'home'; if ($('home').value.trim() && $('home').value !== S.home?.detail) runSearch(true); };
$('homeRemove').onclick = () => saveHome(null);
$('homeHere').onclick = () => { if (!S.me) { startWatch(); return toast('Still finding your location. Try again in a moment.'); } saveHome({ name: 'Saved from my location', detail: '', lat: S.me.lat, lon: S.me.lon }); };

/* ---------- Routes ---------- */
const DUAL_OK = 100; // metres: shorter than this counts as none
async function fetchRoutes(from, alternates) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 45000);
  const noDual = S.noDual;
  let best = [], exclude = [];
  try {
    for (let round = 0; round < (noDual ? 6 : 1); round++) {
      let list;
      try { list = await askRoutes(from, round ? 0 : alternates, exclude, ctl.signal); }
      catch (e) { if (best.length) break; throw e; } // no way round: keep the best so far
      if (!noDual) return list;
      const clear = list.filter(x => x.dual <= DUAL_OK);
      if (clear.length) return clear;
      best = [...best, ...list].sort((a, b) => (a.dual ?? Infinity) - (b.dual ?? Infinity)).slice(0, 1);
      const found = list.flatMap(x => R.spread(x.dualPoints || [], Math.ceil(16 / list.length)));
      if (!found.length || exclude.length >= 50) break;
      exclude = [...exclude, ...found].slice(0, 50);
    }
    return best;
  } finally { clearTimeout(t); }
}
async function askRoutes(from, alternates, exclude, signal) {
  const req = R.buildRequest(from, S.to, S.vehicle, { mph: mph(), avoidMotorways: avoiding(), avoidDual: S.noDual, alternates, exclude });
  const ask = () => fetch(VALHALLA + 'route?json=' + encodeURIComponent(JSON.stringify(req)), { signal });
  let r = await ask().catch(e => { if (signal.aborted) throw e; return null; });
  if (!r || r.status >= 500) { await new Promise(ok => setTimeout(ok, 1500)); r = await ask(); } // brief dropouts: try once more
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(), { noRoute: r.status === 400, busy: r.status === 429 });
  let list = R.parseResponse(j);
  // Safety check on top of moped mode, which should already rule motorways out.
  if (req.costing === 'motor_scooter') list = list.filter(x => !x.motorway);
  if (!list.length) throw Object.assign(new Error(), { noRoute: true });
  await Promise.all(list.map(x => addTimes(x, req, signal)));
  return list.sort((a, b) => a.time - b.time);
}
async function addTimes(route, req, signal) {
  const top = mph();
  try {
    const edges = [];
    for (const piece of R.pieces(route)) {
      const body = JSON.stringify(R.traceRequest(piece, req.costing, req.costing_options));
      const ask = () => fetch(VALHALLA + 'trace_attributes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal });
      let r = null;
      for (let n = 0; n < 3 && !r?.ok; n++) { // busy or dropped: wait a little and try again
        if (n) await new Promise(ok => setTimeout(ok, 1200 * n));
        r = await ask().catch(e => { if (signal.aborted) throw e; return null; });
      }
      if (!r?.ok) throw 0;
      edges.push(...R.joinEdges(route, piece, (await r.json()).edges));
    }
    R.findDual(route, edges); R.setLimits(route, edges);
    R.setTimes(route, edges, top);
  } catch { route.rough = true; }
}
const errorText = e => e.noRoute ? 'No route found for this vehicle between those places.' : e.busy ? 'The free route service is busy. Try again in a minute.' : 'Couldn’t reach the route service. Check your signal.';
function clearRoutes() { drawSave(false); S.routes = []; routeNo++; $('routes').replaceChildren(); $('start').hidden = $('stepsBox').hidden = true; drawRoutes(); }
let routeNo = 0;
async function getRoutes() {
  clearRoutes();
  if (!S.to) return;
  drawSave(true);
  const typed = $('from').value.trim();
  if (typed && !S.from) return toast('Pick your start point from the list.');
  const from = S.from || S.me;
  if (!from) { startWatch(); return $('routes').replaceChildren(el('p', 'Waiting for your location…')); }
  const no = routeNo;
  $('routes').replaceChildren(el('p', 'Finding routes…'));
  try {
    const list = await fetchRoutes({ lat: from.lat, lon: from.lon }, 2);
    if (no !== routeNo) return;
    S.routes = list; choose(0); fitRoute();
  } catch (e) { if (no === routeNo) $('routes').replaceChildren(el('p', errorText(e))); }
}
const clock = s => new Date(Date.now() + s * 1000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
function choose(i) {
  S.pick = +i; findRouteCameras(S.routes[S.pick]);
  $('routes').replaceChildren(...S.routes.map((r, n) => {
    const b = el('button', null, 'route'), a = el('span'), c = el('span'); b.setAttribute('aria-pressed', n === S.pick);
    a.append(el('strong', R.fmtTime(r.time)), el('small', r.via ? 'via ' + r.via : ''));
    const w = [r.motorway && 'Uses a motorway', r.dual > DUAL_OK && R.fmtDist(r.dual) + ' of dual carriageway', S.noDual && r.dual == null && 'Couldn’t check for dual carriageways', r.ferry && 'Includes a ferry', r.toll && 'Has tolls', r.rough && 'Time is a rough guess'].filter(Boolean).join(' · ');
    if (w) a.append(el('small', w, 'warn'));
    c.append(document.createTextNode(R.fmtDist(r.length)), el('small', 'arrive ' + clock(r.time)));
    b.append(a, c); b.onclick = () => { choose(n); fitRoute(); }; return b;
  }));
  $('start').hidden = $('stepsBox').hidden = false;
  $('steps').replaceChildren(...S.routes[S.pick].steps.map(s => { const li = el('li', s.text); if (s.end > s.start) li.append(el('small', R.fmtDist(s.end - s.start))); return li; }));
  drawRoutes();
}

/* ---------- Tabs and settings ---------- */
let stale = false;
function showTab(name) {
  document.body.classList.toggle('settings', name === 'settings');
  for (const t of ['route', 'settings']) { $('tab-' + t).setAttribute('aria-selected', t === name); $('panel-' + t).hidden = t !== name; }
  $('plan').scrollTop = 0;
  if (active === 'home') { showPlaces([]); searchNo++; clearTimeout(searchTimer); active = 'to'; }
  drawHome(); // drops anything half-typed
  if (name === 'route' && stale) { stale = false; getRoutes(); } // one lookup, however many settings changed
}
for (const t of ['route', 'settings']) $('tab-' + t).onclick = () => showTab(t);
$('summary').onclick = () => showTab('settings');
function changed() { stale = true; clearRoutes(); drawSettings(); }
function drawSettings() {
  $('vehicles').replaceChildren(...Object.entries(R.VEHICLES).map(([id, v]) => {
    const b = el('button', v.name); b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', id === S.vehicle);
    b.onclick = () => { S.vehicle = id; store.set('vehicle', id); changed(); $('vehicles').querySelector('[aria-checked=true]').focus(); }; return b;
  }));
  const v = R.VEHICLES[S.vehicle];
  $('speedRow').hidden = !!v.fixed;
  if (!v.fixed) { $('speed').min = v.min; $('speed').max = v.max; $('speed').value = mph(); $('speedOut').textContent = mph() + ' mph'; }
  $('mway').checked = avoiding(); $('mway').disabled = !!v.locked; $('dual').checked = S.noDual;
  $('mwayNote').textContent = v.locked ? 'Always on, because 50cc mopeds aren’t allowed on motorways.' : S.vehicle === '125' ? 'Keep this on if you’re riding on L-plates.' : '';
  $('summary').textContent = [v.name, !v.fixed && mph() + ' mph', avoiding() && 'no motorways', S.noDual && 'no dual carriageways'].filter(Boolean).join(' · ');
}
$('speed').oninput = () => { S.speeds[S.vehicle] = +$('speed').value; $('speedOut').textContent = mph() + ' mph'; };
$('speed').onchange = () => { store.set('speeds', S.speeds); changed(); };
$('mway').onchange = () => { S.avoid[S.vehicle] = $('mway').checked; store.set('avoidMotorways', S.avoid); changed(); };
$('dual').onchange = () => { S.noDual = $('dual').checked; store.set('noDual', S.noDual); changed(); };

/* ---------- Driving ---------- */
let wake = null;
async function keepAwake() {
  if (document.hidden || wake && !wake.released || !S.driving && !document.body.classList.contains('moving')) return;
  try { wake = await navigator.wakeLock.request('screen'); }
  catch { if (S.driving) toast('Your phone may lock itself. Set Auto-Lock to Never while you ride.', 9000); }
}
document.addEventListener('visibilitychange', keepAwake);

$('start').onclick = () => {
  if (S.from && S.me && R.dist([S.from.lon, S.from.lat], [S.me.lon, S.me.lat]) > 300) toast('You’re not at the start point, so this will route from where you are.');
  S.driving = true; S.follow = true; S.along = null; S.offCount = 0; S.lastReroute = 0; S.spoken = {};
  document.body.classList.add('driving'); $('plan').hidden = true; $('banner').hidden = $('drive').hidden = false;
  $('turn').replaceChildren(); $('turnDist').textContent = ''; $('turnText').textContent = 'Waiting for GPS…';
  say(S.routes[S.pick].steps[0].text); // also unlocks speech on iPhone, which needs a tap first
  startWatch(); keepAwake(); drawRoutes(); if (S.me) drive();
};
function stop() {
  S.driving = false; document.body.classList.remove('driving'); $('alert').hidden = true; $('plan').hidden = false; $('banner').hidden = $('drive').hidden = true;
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  wake?.release().catch(() => {}); wake = null; meMarker.setRotation(0); drawRoutes(); fitRoute();
}
$('stop').onclick = stop;
$('mute').onclick = () => { S.muted = !S.muted; store.set('muted', S.muted); if (S.muted && 'speechSynthesis' in window) speechSynthesis.cancel(); $('mute').textContent = S.muted ? 'Unmute' : 'Mute'; };
$('mute').textContent = S.muted ? 'Unmute' : 'Mute';

const ANGLE = { 9: 45, 10: 90, 11: 135, 12: 180, 13: 180, 14: -135, 15: -90, 16: -45, 18: 45, 19: -45, 20: 45, 21: -45, 23: 25, 24: -25, 37: 25, 38: -25 };
function turnIcon(s) {
  const box = $('turn');
  if (s.type >= 4 && s.type <= 6) box.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 22V3h12l-3 4 3 4H6"/></svg>';
  else if (s.type === 26 || s.type === 27) { box.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 4a8 8 0 1 0 8 8M12 4l4-3M12 4l4 3"/></svg>'; if (s.type === 26 && s.exit) box.append(el('b', s.exit)); }
  else {
    const a = ANGLE[s.type] || 0, t = a * Math.PI / 180, x = 12 + 8 * Math.sin(t), y = 12 - 8 * Math.cos(t);
    box.innerHTML = Math.abs(a) === 180 ? '<svg viewBox="0 0 24 24"><path d="M17 22V9a5 5 0 0 0-10 0v8m-4-4 4 4 4-4"/></svg>'
      : `<svg viewBox="0 0 24 24"><path d="M12 22V12L${x} ${y}"/><path d="M-4 4 0 0 4 4" transform="translate(${x} ${y}) rotate(${a})"/></svg>`;
  }
}

function drive() {
  const route = S.routes[S.pick], me = S.me, pos = [me.lon, me.lat];
  const sn = R.snap(route, pos, S.along), off = sn.off > Math.max(45, Math.min(me.acc || 0, 100) * 1.5);
  const at = off ? pos : sn.point, dir = off ? (me.heading ?? map.getBearing()) : sn.bearing;
  meMarker.setLngLat(at).setRotation(dir).addTo(map);
  if (S.follow) map.easeTo({ center: at, zoom: 16.8, pitch: 55, bearing: dir, offset: [0, innerHeight * .18], duration: 900, easing: t => t });

  if (off) { if (++S.offCount >= 3) reroute(); return; }
  S.offCount = 0; S.along = sn.along;
  const p = R.progress(route, sn.along), next = route.steps[p.next];
  $('eta').textContent = clock(p.time); $('left').textContent = R.fmtTime(p.time); $('leftDist').textContent = R.fmtDist(p.left);
  if (p.left < 30) { say('You have arrived.', true); stop(); cancelPlan(); toast('You have arrived.'); return; }
  $('turnDist').textContent = R.fmtDist(p.toNext); $('turnText').textContent = next.text; turnIcon(next);

  // Prompts are timed in seconds, so they come at the right moment at any speed.
  const v = Math.max(me.speed || 0, 6), said = S.spoken[p.next] || 0;
  if (p.toNext < Math.max(v * 8, 50)) { if (said < 2) { S.spoken[p.next] = 2; say(next.say, true); } }
  else if (p.toNext < v * 28 && said < 1) { S.spoken[p.next] = 1; say(`In ${R.sayDist(p.toNext)}, ${next.alert}`); }
}
async function reroute() {
  if (Date.now() - S.lastReroute < 10000) return;
  S.lastReroute = Date.now(); $('turnDist').textContent = ''; $('turnText').textContent = 'Finding a new route…';
  try {
    const list = await fetchRoutes(S.me, 0); if (!S.driving) return;
    S.routes = list; S.pick = 0; S.along = null; S.offCount = 0; S.spoken = {}; choose(0); say('New route.', true); drive();
  } catch (e) { if (S.driving) toast(errorText(e)); }
}

// Keeps the speed and location buttons sitting just above whatever is at the bottom.
const sheetSize = new ResizeObserver(() => document.documentElement.style.setProperty('--sheet', Math.max($('plan').offsetHeight, $('drive').offsetHeight) + 'px'));
sheetSize.observe($('plan')); sheetSize.observe($('drive'));

drawSettings(); drawHome(); startWatch();
