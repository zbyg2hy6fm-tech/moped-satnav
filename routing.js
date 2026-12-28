// Pure routing logic: vehicle profiles, route requests, and progress along a route.
(function (root) {
  const MPH = 1.609344;
  // motor_scooter is Valhalla's moped mode: roads closed to mopeds (motorways) are
  // never used, and both the route and the time respect top_speed.
  const VEHICLES = {
    '50':  { name: '50cc', costing: 'motor_scooter', speed: 28, min: 15, max: 45, avoid: true, locked: true }, // illegal on motorways
    '125': { name: '125cc', costing: 'motorcycle', speed: 55, min: 30, max: 70, avoid: true },
    'big': { name: 'Above 125cc', costing: 'motorcycle', speed: 70, fixed: true, avoid: false },
    'car': { name: 'Car', costing: 'auto', speed: 70, fixed: true, avoid: false },
  };
  // A 125cc avoiding motorways uses moped mode too, because that rules them out completely.
  const costingFor = (id, avoid) => id === '125' && avoid ? 'motor_scooter' : VEHICLES[id].costing;

  function buildRequest(from, to, vehicleId, opts) {
    const costing = costingFor(vehicleId, opts.avoidMotorways), o = { top_speed: Math.round((opts.mph || VEHICLES[vehicleId].speed) * MPH) };
    if (costing !== 'motor_scooter') o.use_highways = opts.avoidMotorways ? 0 : 1;
    else if (opts.avoidDual) o.use_primary = 0; // lean towards smaller roads
    const start = { lat: from.lat, lon: from.lon };
    if (from.heading != null) { start.heading = Math.round(from.heading) % 360; start.heading_tolerance = 60; }
    const skip = (opts.exclude || []).slice(0, 50); // the service accepts at most 50
    return {
      ...(skip.length && { exclude_locations: skip.map(p => ({ lat: p[1], lon: p[0] })) }),
      locations: [start, { lat: to.lat, lon: to.lon }],
      costing, costing_options: { [costing]: o },
      units: 'miles', language: 'en-GB', alternates: opts.alternates || 0,
    };
  }

  function decode(str) { // polyline, 6 decimal places -> [lon, lat]
    const out = []; let i = 0, lat = 0, lon = 0;
    const next = () => { let b, s = 0, r = 0; do { b = str.charCodeAt(i++) - 63; r |= (b & 31) << s; s += 5; } while (b >= 32); return r & 1 ? ~(r >> 1) : r >> 1; };
    while (i < str.length) { lat += next(); lon += next(); out.push([lon / 1e6, lat / 1e6]); }
    return out;
  }

  const R = 6371008.8, rad = Math.PI / 180;
  function dist(a, b) {
    const x = (b[0] - a[0]) * rad * Math.cos((a[1] + b[1]) / 2 * rad), y = (b[1] - a[1]) * rad;
    return Math.hypot(x, y) * R;
  }
  function bearing(a, b) {
    return (Math.atan2((b[0] - a[0]) * Math.cos(a[1] * rad), b[1] - a[1]) / rad + 360) % 360;
  }

  function parseTrip(trip) {
    const leg = trip.legs[0], line = decode(leg.shape), cum = [0];
    for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + dist(line[i - 1], line[i]));
    const steps = leg.maneuvers.map(m => ({
      type: m.type, text: m.instruction, time: m.time, exit: m.roundabout_exit_count,
      alert: m.verbal_transition_alert_instruction || m.instruction,
      say: m.verbal_pre_transition_instruction || m.instruction,
      streets: m.street_names || [], highway: !!m.highway,
      beginIdx: m.begin_shape_index, start: cum[m.begin_shape_index], end: cum[m.end_shape_index],
    }));
    const roads = {};
    steps.forEach(s => s.streets.slice(0, 1).forEach(n => roads[n] = (roads[n] || 0) + s.end - s.start));
    return {
      line, cum, steps, begins: steps.map(s => s.beginIdx), clock: null, length: cum[cum.length - 1], time: trip.summary.time,
      via: Object.keys(roads).sort((a, b) => roads[b] - roads[a])[0] || '',
      motorway: steps.some(s => s.highway),
      ferry: steps.some(s => s.type === 28), toll: !!trip.summary.has_toll,
    };
  }
  /* ---------- Journey time ----------
     Valhalla's own times assume very slow roads (about 19 mph on a 60-limit A-road), which
     hides the difference between vehicles. So the time is worked out here, road by road:
     the slower of the vehicle's top speed and a normal pace for that road, plus delays.
     These numbers are estimates for free-flowing traffic; adjust them to match real rides. */
  const PACE = { motorway: 67, trunk: 62, primary: 50, secondary: 45, tertiary: 38, unclassified: 30, residential: 22, service_other: 10 };
  const LIMIT = { motorway: 70, trunk: 60, primary: 40, secondary: 40, tertiary: 30, unclassified: 30, residential: 30, service_other: 10 };
  const DELAY = { signal: 14, roundabout: 5, turn: 4 }; // seconds

  // Pieces short enough for the road-detail service, cut at junctions.
  function pieces(route, max = 150000) {
    const cuts = [0]; let last = 0;
    route.begins.forEach((idx, n) => {
      const nextIdx = route.begins[n + 1] ?? route.line.length - 1;
      if (route.cum[nextIdx] - route.cum[last] > max && idx > last) { cuts.push(idx); last = idx; }
    });
    cuts.push(route.line.length - 1);
    return cuts.slice(1).map((end, i) => ({ from: cuts[i], shape: route.line.slice(cuts[i], end + 1).map(p => ({ lon: p[0], lat: p[1] })) }));
  }
  function traceRequest(piece, c, routeOpts) {
    return { shape: piece.shape, shape_match: 'edge_walk', costing: c, costing_options: routeOpts, units: 'miles',
      filters: { action: 'include', attributes: ['edge.length', 'edge.speed', 'edge.speed_limit', 'edge.road_class', 'edge.density', 'edge.traffic_signal', 'edge.roundabout', 'edge.use', 'edge.traversability', 'edge.begin_shape_index', 'edge.end_shape_index'] } };
  }
  /* Places a piece's roads on the whole route. The service sometimes ends the last road one point
     too late (past the end of the route, which made the time NaN) or one too early (a gap). */
  function joinEdges(route, piece, edges) {
    const last = piece.from + piece.shape.length - 1;
    const out = edges.map(e => ({ ...e, begin: e.begin_shape_index + piece.from, end: Math.min(e.end_shape_index + piece.from, last) })).filter(e => e.end > e.begin);
    const z = out[out.length - 1];
    if (z && z.end < last && last < route.line.length - 1 && route.cum[last] - route.cum[z.end] < 100) z.end = last;
    return out;
  }
  function edgeSpeed(e, top) {
    if (e.use === 'ferry' || e.use === 'rail_ferry') return e.speed;
    const limit = e.speed_limit > 0 ? e.speed_limit : LIMIT[e.road_class] || 30;
    const pace = Math.min(limit * 0.92, PACE[e.road_class] || 30, top);
    return pace / (1 + Math.max(0, (e.density || 0) - 8) * 0.04);
  }
  /* The map data doesn't label dual carriageways directly. Each side is drawn as its own
     one-way road, so look for a one-way main road with a 40+ limit that lasts over 300 m.
     Sets route.dual (metres) and route.dualPoints (a point on each piece, for avoiding). */
  function findDual(route, edges) {
    let run = [], gap = 0; route.dual = 0; route.dualPoints = [];
    const len = e => route.cum[e.end] - route.cum[e.begin];
    const flush = () => {
      const total = run.reduce((n, e) => n + len(e), 0);
      if (total > 300) {
        route.dual += total;
        for (const e of run) {
          const mid = (route.cum[e.begin] + route.cum[e.end]) / 2;
          // Roads right at the start or end can't be avoided.
          if (len(e) < 40 || mid < 150 || route.length - mid < 150) continue;
          let i = e.begin + 1; while (i < e.end && route.cum[i] < mid) i++;
          const a = route.line[i - 1], b = route.line[i], f = (mid - route.cum[i - 1]) / (route.cum[i] - route.cum[i - 1] || 1);
          route.dualPoints.push([a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1])]);
        }
      }
      run = []; gap = 0;
    };
    for (const e of edges) {
      const main = ['trunk', 'primary', 'secondary'].includes(e.road_class) && e.use === 'road' && !e.roundabout;
      const fast = e.speed_limit > 0 ? e.speed_limit >= 40 : e.road_class === 'trunk';
      if (main && fast && e.traversability && e.traversability !== 'both') { run.push(e); gap = 0; }
      else if (run.length && (gap += len(e)) > 120) flush(); // roundabouts and junctions don't end it
    }
    flush();
  }
  // Speed limits along the route, in mph; 0 where the map doesn't know.
  function setLimits(route, edges) {
    route.limits = edges.map(e => ({ to: route.cum[e.end], mph: typeof e.speed_limit === 'number' && e.speed_limit < 100 ? Math.round(e.speed_limit / 5) * 5 : 0 }));
  }
  const limitAt = (route, along) => (route.limits || []).find(l => along < l.to)?.mph || 0;
  // Up to n points spread evenly through the list.
  const spread = (a, n) => a.length <= n ? a : Array.from({ length: n }, (_, i) => a[Math.floor(i * a.length / n)]);

  // Sets route.clock: seconds from the start at every point of the line.
  function setTimes(route, edges, top) {
    const t = new Array(route.line.length).fill(null); t[0] = 0;
    let now = 0, lastSignal = -Infinity, onRoundabout = false;
    for (const e of edges) {
      const a = e.begin, b = e.end, mps = edgeSpeed(e, top) * 0.44704;
      for (let i = a + 1; i <= b; i++) t[i] = now + (route.cum[i] - route.cum[a]) / mps;
      now += (route.cum[b] - route.cum[a]) / mps;
      if (e.traffic_signal && route.cum[b] - lastSignal > 60) { now += DELAY.signal; lastSignal = route.cum[b]; }
      if (e.roundabout && !onRoundabout) now += DELAY.roundabout;
      onRoundabout = !!e.roundabout;
      t[b] = now;
    }
    // The last few metres to the destination can be missing from the road details.
    let end = t.length - 1; while (t[end] == null) end--;
    if (route.length - route.cum[end] < 100) for (let i = end + 1; i < t.length; i++) t[i] = now + (route.cum[i] - route.cum[end]) / 4;
    if (t.length !== route.line.length || !Array.from(t).every(x => Number.isFinite(x))) throw new Error('road details incomplete');
    let extra = 0; const turns = new Set(route.steps.filter(s => [10, 11, 12, 13, 14, 15].includes(s.type)).map(s => s.beginIdx));
    route.clock = t.map((x, i) => x + (extra += turns.has(i) ? DELAY.turn : 0));
    route.time = route.clock[t.length - 1];
  }

  const parseResponse = j => [j.trip, ...(j.alternates || []).map(a => a.trip)].map(parseTrip);

  // Nearest point on the route. Looks near the last known position first, so a route
  // that crosses or doubles back on itself doesn't make progress jump.
  function snap(route, pos, last) {
    const k = Math.cos(pos[1] * rad);
    const scan = (lo, hi) => {
      let best = { off: Infinity, along: 0, seg: 0 };
      for (let i = 0; i < route.line.length - 1; i++) {
        if (route.cum[i + 1] < lo || route.cum[i] > hi) continue;
        const a = route.line[i], b = route.line[i + 1];
        const bx = (b[0] - a[0]) * k, by = b[1] - a[1], px = (pos[0] - a[0]) * k, py = pos[1] - a[1];
        const len = bx * bx + by * by, t = len ? Math.max(0, Math.min(1, (px * bx + py * by) / len)) : 0;
        const off = Math.hypot(px - t * bx, py - t * by) * rad * R;
        if (off < best.off) best = { off, seg: i, along: route.cum[i] + t * (route.cum[i + 1] - route.cum[i]),
          point: [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])], bearing: bearing(a, b) };
      }
      return best;
    };
    if (last != null) { const near = scan(last - 60, last + 800); if (near.off < 45) return near; }
    return scan(-Infinity, Infinity);
  }

  function progress(route, along) {
    let i = route.steps.findIndex(s => along < s.end);
    if (i < 0) i = route.steps.length - 1;
    const s = route.steps[i], len = s.end - s.start;
    let time = len ? s.time * Math.min(1, (s.end - along) / len) : 0;
    for (let j = i + 1; j < route.steps.length; j++) time += route.steps[j].time;
    if (route.clock) {
      let n = route.cum.findIndex(c => c >= along); if (n < 1) n = n < 0 ? route.cum.length - 1 : 1;
      const f = Math.min(1, (along - route.cum[n - 1]) / (route.cum[n] - route.cum[n - 1] || 1));
      time = route.time - (route.clock[n - 1] + f * (route.clock[n] - route.clock[n - 1]));
    }
    const next = Math.min(i + 1, route.steps.length - 1);
    return { step: i, next, toNext: Math.max(0, route.steps[next].start - along), left: Math.max(0, route.length - along), time };
  }

  function fmtDist(m) {
    const yd = m * 1.09361, mi = m / 1609.344;
    if (mi < 0.2) return Math.max(0, yd < 100 ? Math.round(yd / 10) * 10 : Math.round(yd / 50) * 50) + ' yd';
    return (mi < 10 ? mi.toFixed(1) : Math.round(mi)) + ' mi';
  }
  function sayDist(m) {
    const mi = m / 1609.344;
    if (mi < 0.2) return fmtDist(m).replace('yd', 'yards');
    if (mi < 0.375) return 'a quarter of a mile';
    if (mi < 0.7) return 'half a mile';
    return fmtDist(m).replace(/^1\.0 mi/, '1 mile').replace(/ mi$/, ' miles');
  }
  function fmtTime(s) {
    const m = Math.max(1, Math.round(s / 60));
    return m < 60 ? m + ' min' : Math.floor(m / 60) + ' hr' + (m % 60 ? ' ' + m % 60 + ' min' : '');
  }

  const api = { MPH, VEHICLES, buildRequest, pieces, traceRequest, joinEdges, findDual, setLimits, limitAt, spread, setTimes, decode, dist, bearing, parseTrip, parseResponse, snap, progress, fmtDist, sayDist, fmtTime };
  if (typeof module !== 'undefined') module.exports = api; else root.Routing = api;
})(this);
