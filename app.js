const R = Routing, $ = id => document.getElementById(id);
const VALHALLA = 'https://valhalla1.openstreetmap.de/';
const SEARCH = 'https://photon.komoot.io/api';
// Backup search. Its rules forbid search-as-you-type, so it only runs when Search is pressed.
const BACKUP = 'https://nominatim.openstreetmap.org/search';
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
  recent: store.get('recent', []), home: store.get('home', null), from: null, to: null, me: null,
  routes: [], pick: 0, driving: false, follow: true, along: null, offCount: 0, lastReroute: 0, spoken: {},
};
const avoiding = () => R.VEHICLES[S.vehicle].locked || (S.avoid[S.vehicle] ?? R.VEHICLES[S.vehicle].avoid);
const mph = () => { const v = R.VEHICLES[S.vehicle]; return !v.fixed && S.speeds[S.vehicle] || v.speed; };

/* ---------- Map ---------- */
const map = new maplibregl.Map({ container: 'map', style: STYLE, center: [-1.8, 53], zoom: 5.3, attributionControl: false });
map.addControl(new maplibregl.AttributionControl({ compact: true, customAttribution: 'Routing: Valhalla / FOSSGIS · Search: Photon, Nominatim' }), 'top-left');
let mapReady = false;
map.on('load', () => {
  mapReady = true;
  map.addSource('routes', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  const layer = (id, main, color, width) => map.addLayer({ id, type: 'line', source: 'routes', filter: ['==', ['get', 'main'], main],
    layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': color, 'line-width': width } });
  layer('alt', false, '#8a9aa8', 6); layer('mainEdge', true, '#0b3f8c', 11); layer('main', true, '#2f7df6', 7);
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
  map.fitBounds(b, { padding: wide ? { left: 450, top: 60, right: 60, bottom: 60 } : { left: 40, right: 40, top: 80, bottom: Math.min(sheet, innerHeight * .68) + 30 }, bearing: 0, pitch: 0, duration: 600 });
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
  if (S.driving) return drive();
  meMarker.setLngLat([S.me.lon, S.me.lat]).setRotation(0).addTo(map);
  if (first) { if (!S.routes.length) map.jumpTo({ center: [S.me.lon, S.me.lat], zoom: 14 }); if (S.to && !S.from && !S.routes.length) getRoutes(); }
}
$('locate').onclick = () => { S.follow = true; startWatch(); if (S.me) { if (S.driving) drive(); else map.easeTo({ center: [S.me.lon, S.me.lat], zoom: 15, bearing: 0, pitch: 0 }); } };

/* ---------- Search ---------- */
let searchTimer, searchNo = 0, active = 'to';
function photonPlace(f) {
  const p = f.properties, [lon, lat] = f.geometry.coordinates;
  const road = [p.housenumber, p.street].filter(Boolean).join(' ');
  const name = p.name || road || p.city || 'Unnamed place';
  const detail = [...new Set([p.name ? road : '', p.district, p.city, p.county, p.postcode])].filter(x => x && x !== name).join(', ');
  return { name, detail, lat, lon };
}
const PC = /^\s*([a-z]{1,2}\d[a-z\d]?)\s*(\d[a-z]{2})\s*$/i;
async function find(q, pressed) {
  const m = q.match(PC);
  if (m) {
    const r = await fetch(POSTCODES + encodeURIComponent(m[1] + m[2])).catch(() => null);
    if (r && r.ok) { const p = (await r.json()).result; if (p.latitude != null) return [{ name: p.postcode, detail: [p.parish, p.admin_district].filter(Boolean).join(', '), lat: p.latitude, lon: p.longitude }]; }
  }
  const near = S.me || (map.getZoom() > 8 ? { lat: map.getCenter().lat, lon: map.getCenter().lng } : null);
  const u = new URLSearchParams({ q, limit: 6, lang: 'en' });
  // Rounded so the search service gets the rough area, not an exact position.
  if (near) { u.set('lat', near.lat.toFixed(2)); u.set('lon', near.lon.toFixed(2)); }
  try {
    const r = await fetch(SEARCH + '?' + u, { signal: AbortSignal.timeout(6000) }); if (!r.ok) throw 0;
    return (await r.json()).features.map(photonPlace);
  } catch (e) { if (!pressed) throw e; }
  const b = new URLSearchParams({ q, format: 'jsonv2', limit: 6, 'accept-language': 'en' });
  if (near) b.set('viewbox', [near.lon - .5, near.lat + .3, near.lon + .5, near.lat - .3].map(n => n.toFixed(2)).join());
  const r = await fetch(BACKUP + '?' + b); if (!r.ok) throw 0;
  return (await r.json()).map(p => { const [first, ...rest] = p.display_name.split(', '); return { name: p.name || first, detail: rest.join(', '), lat: +p.lat, lon: +p.lon }; });
}
function showPlaces(list, empty) {
  const box = $(active === 'home' ? 'homeResults' : 'results');
  box.replaceChildren(...list.map(p => { const li = el('li'), b = el('button', p.name); b.type = 'button'; if (p.detail) b.append(el('small', p.detail)); b.onclick = () => setPlace(active, p); li.append(b); return li; }));
  if (!list.length && empty) box.append(el('li', empty));
}
const suggestions = () => S.home ? [S.home, ...S.recent] : S.recent;
async function runSearch(pressed) {
  const q = $(active).value.trim(), no = ++searchNo;
  if (q.length < 3) return showPlaces(q || active === 'home' ? [] : suggestions());
  try { const list = await find(q, pressed); if (no === searchNo) showPlaces(list, 'Nothing found. Try adding the town.'); }
  catch { if (no === searchNo) showPlaces([], pressed ? 'Search isn’t available. Check your signal.' : 'Press Search on the keyboard to look this up.'); }
}
for (const id of ['from', 'to']) {
  $(id).onfocus = () => { active = id; clearRoutes(); $(id).select(); showPlaces(suggestions()); if (!S.me) startWatch(); };
  $(id).oninput = () => { S[id] = null; clearTimeout(searchTimer); searchNo++; searchTimer = setTimeout(() => runSearch(), 350); };
}
$('search').onsubmit = async e => {
  e.preventDefault(); clearTimeout(searchTimer);
  if (!$(active).value.trim() || S[active]) { document.activeElement.blur(); return getRoutes(); }
  await runSearch(true);
};
function setPlace(id, p) {
  if (id === 'home') return saveHome(p);
  active = id;
  S[id] = p; $(id).value = p.name; showPlaces([]); searchNo++; clearTimeout(searchTimer); document.activeElement.blur();
  if (p.name !== 'Dropped pin' && p.name !== 'Home') { S.recent = [p, ...S.recent.filter(x => x.name !== p.name || x.detail !== p.detail)].slice(0, 5); store.set('recent', S.recent); }
  stale = false; showTab('route');
  if (id === 'to') toMarker.setLngLat([p.lon, p.lat]).addTo(map);
  getRoutes();
}

/* ---------- Home: kept on this phone only ---------- */
function saveHome(p) {
  S.home = p && { name: 'Home', detail: [p.name, p.detail].filter(Boolean).join(', '), lat: p.lat, lon: p.lon };
  store.set('home', S.home);
  active = 'home'; searchNo++; clearTimeout(searchTimer); showPlaces([]); document.activeElement.blur(); drawHome();
}
function drawHome() {
  $('home').value = S.home ? S.home.detail : ''; $('homeRemove').hidden = !S.home;
  $('goHome').textContent = S.home ? 'Go home' : 'Add home address';
}
$('home').onfocus = () => { active = 'home'; $('home').select(); };
$('home').oninput = () => { clearTimeout(searchTimer); searchNo++; searchTimer = setTimeout(() => runSearch(), 350); };
$('homeForm').onsubmit = e => { e.preventDefault(); clearTimeout(searchTimer); active = 'home'; if ($('home').value.trim() && $('home').value !== S.home?.detail) runSearch(true); };
$('homeRemove').onclick = () => saveHome(null);
$('homeHere').onclick = () => { if (!S.me) { startWatch(); return toast('Still finding your location. Try again in a moment.'); } saveHome({ name: 'Saved from my location', detail: '', lat: S.me.lat, lon: S.me.lon }); };
$('goHome').onclick = () => { if (S.home) setPlace('to', S.home); else { showTab('settings'); $('home').focus(); } };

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
      let r = await ask();
      if (r.status === 429) { await new Promise(ok => setTimeout(ok, 1500)); r = await ask(); }
      if (!r.ok) throw 0;
      for (const e of (await r.json()).edges) edges.push({ ...e, begin: e.begin_shape_index + piece.from, end: e.end_shape_index + piece.from });
    }
    R.findDual(route, edges);
    R.setTimes(route, edges, top);
  } catch { route.rough = true; }
}
const errorText = e => e.noRoute ? 'No route found for this vehicle between those places.' : e.busy ? 'The free route service is busy. Try again in a minute.' : 'Couldn’t reach the route service. Check your signal.';
function clearRoutes() { S.routes = []; routeNo++; $('routes').replaceChildren(); $('start').hidden = $('stepsBox').hidden = true; drawRoutes(); }
let routeNo = 0;
async function getRoutes() {
  clearRoutes();
  if (!S.to) return;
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
  S.pick = +i;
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
  if (!S.driving || document.hidden) return;
  try { wake = await navigator.wakeLock.request('screen'); }
  catch { toast('Your phone may lock itself. Set Auto-Lock to Never while you ride.', 9000); }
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
  S.driving = false; document.body.classList.remove('driving'); $('plan').hidden = false; $('banner').hidden = $('drive').hidden = true;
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
  if (S.follow) map.easeTo({ center: at, zoom: 16.5, pitch: 50, bearing: dir, offset: [0, innerHeight * .16], duration: 900, easing: t => t });
  $('mph').textContent = me.speed == null || me.speed < 0 ? '–' : Math.round(me.speed * 2.23694);

  if (off) { if (++S.offCount >= 3) reroute(); return; }
  S.offCount = 0; S.along = sn.along;
  const p = R.progress(route, sn.along), next = route.steps[p.next];
  $('eta').textContent = clock(p.time); $('left').textContent = R.fmtTime(p.time); $('leftDist').textContent = R.fmtDist(p.left);
  if (p.left < 30) { say('You have arrived.', true); stop(); clearRoutes(); toast('You have arrived.'); return; }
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

drawSettings(); drawHome(); showPlaces(S.recent); startWatch();
