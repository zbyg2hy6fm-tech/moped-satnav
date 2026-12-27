# Moped satnav

A static web app: upload this folder to any HTTPS web host (GPS needs HTTPS). No build step or keys.
On iPhone, open the address in Safari, then Share > Add to Home Screen.

- `routing.js`: vehicles, route requests, and the journey time estimate (tune `PACE` and `DELAY` against real rides)
- `app.js`: map, search, turn-by-turn; `style.css`: looks

Uses free public services with no uptime guarantee: Valhalla by FOSSGIS (routes), Photon and Nominatim (search),
postcodes.io (postcodes), OpenFreeMap (map). They receive your searches and your start and end points. Fine for personal use, not for a busy public app.

Dual carriageways aren't labelled in the route data, so `findDual` in `routing.js` detects them: one-way main roads
with a limit of 40 mph or more, lasting over 300 m. Slower or shorter stretches aren't counted.
