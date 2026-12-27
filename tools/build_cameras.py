"""Builds places/cameras.json (fixed UK speed cameras) from OpenStreetMap.

Usage: build_cameras.py CAMERAS.json division.parquet OUT.json
CAMERAS.json: {any key: [[lat, lon, {tags}], ...]}, every highway=speed_camera node around the UK.
division.parquet: Overture places with their country, used to drop cameras in Ireland and France.
"""
import collections, json, re, sys
import numpy as np, pandas as pd
from scipy.spatial import cKDTree

raw, divisions, out = sys.argv[1:4]
xy = lambda lat, lon: np.column_stack([np.asarray(lon) * 65200, np.asarray(lat) * 111300])   # rough metres
cams = [c for group in json.load(open(raw)).values() for c in group]
d = pd.read_parquet(divisions)
near = cKDTree(xy((d.y + d.Y) / 2, (d.x + d.X) / 2)).query(xy(*zip(*[c[:2] for c in cams])))[1]
countries = d.country.values[near]

def skip(tags):
    text = ' '.join(str(tags.get(k, '')) for k in ('name', 'note', 'description', 'fixme')).lower()
    if re.search(r'mobile (speed )?(camera|speed trap)|mobile van|camera van|no where for a mobile|speed watch', text): return 'mobile site'
    if re.search(r'decommissioned|not currently operational', text): return 'not working'
    if 'bus lane' in text or 'level crossing' in text: return 'not for speed'
    red = re.search(r'red.light|traffic light camera', text) or tags.get('enforcement') in ('traffic_signals', 'red_light_camera')
    if red and 'maxspeed' not in tags and not re.search(r'speed|mph', text): return 'red light only'

def mph(tags):
    m = re.fullmatch(r'(\d+)\s*(mph)?', tags.get('maxspeed', ''))
    return int(m[1]) if m and int(m[1]) in (20, 30, 40, 50, 60, 70) else 0

why, rows = collections.Counter(), []
for (lat, lon, tags), country in zip(cams, countries):
    reason = 'abroad' if country not in ('GB', 'IM') else skip(tags)
    if reason: why[reason] += 1
    else: rows.append([round(lat, 5), round(lon, 5), mph(tags)])
rows.sort(key=lambda r: -r[2])   # known limits first, so they win over a blank copy
pts, gone = xy(*zip(*[r[:2] for r in rows])), set()
for a, b in sorted(cKDTree(pts).query_pairs(15)):
    if a not in gone and rows[b][2] in (0, rows[a][2]): gone.add(b)
rows = sorted(r for i, r in enumerate(rows) if i not in gone)
json.dump(rows, open(out, 'w'), separators=(',', ':'))
print(len(cams), 'found;', dict(why), len(gone), 'duplicates;', len(rows), 'kept;', sum(r[2] > 0 for r in rows), 'with a limit')
