# RevNav

A static web app: upload this folder to any HTTPS web host (GPS needs HTTPS). No build step or keys.
On iPhone, open the address in Safari, then Share > Add to Home Screen.

- `routing.js`: vehicles, route requests, and the journey time estimate (tune `PACE` and `DELAY` against real rides)
- `app.js`: map, search, turn-by-turn; `style.css`: looks

Uses free public services with no uptime guarantee: Valhalla by FOSSGIS (routes), Nominatim (full address search),
postcodes.io (postcodes), OpenFreeMap (map). They receive your searches and your start and end points. Fine for personal use, not for a busy public app.

Dual carriageways aren't labelled in the route data, so `findDual` in `routing.js` detects them: one-way main roads
with a limit of 40 mph or more, lasting over 300 m. Slower or shorter stretches aren't counted.

Search suggestions come from `places/` (built by `tools/build_places.py`) and are matched on the phone by `places.js`.
Data: Overture Maps Foundation (overturemaps.org) and © OpenStreetMap contributors. Streets, towns and stations are under
the ODbL; shops and other places under CDLA Permissive 2.0. It is a snapshot from December 2026, so new places won't be in it.

Speed limits come from the route data (blank where the map has none). Fixed speed cameras are read from `places/cameras.json`
(OpenStreetMap, ODbL): `[lat, lon, mph]` rows, mph 0 if unknown.
Built by `tools/build_cameras.py` from the December 2026 map. Mobile van sites and red-light-only cameras are left out, some
cameras will be missing or out of date, and the app doesn't know which direction a camera faces.

Home and saved places are kept in the phone's own storage (`localStorage`, keys starting `satnav.`; keep that prefix or people lose them).
