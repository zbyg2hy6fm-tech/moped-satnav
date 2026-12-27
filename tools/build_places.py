"""Builds places/ (search suggestions) from Overture Maps extracts of the UK.

Usage: build_places.py EXTRACT_DIR OUT_DIR
EXTRACT_DIR holds place, division, segment and infrastructure .parquet: named features in the UK's
bounding box with columns name, x/X/y/Y (bbox), cls/cat/conf/status/addr/country/pop/hier/sub.

Output: towns.json for the whole UK, and one file per 0.1 x 0.15 degree square with that area's
streets and places, so the phone only downloads what is nearby.
"""
import json, math, os, shutil, sys
import numpy as np, pandas as pd
from scipy.spatial import cKDTree

src, out = sys.argv[1:3]
DLAT, DLON = 0.1, 0.15
KINDS = {
    'Food and drink': 'restaurant bar casual_eatery cafe coffee_shop fast_food_restaurant non_alcoholic_beverage_venue brewery',
    'Shop': 'hardware_home_and_garden_store fashion_and_apparel_store food_and_beverage_store convenience_store flowers_and_gifts_store electronics_store shopping second_hand_store sporting_goods_store pharmacy_and_drug_store arts_crafts_and_hobby_store specialty_store books_music_and_video_store animal_and_pet_store discount_store personal_care_and_beauty_store department_store shopping_mall warehouse_club_store toys_and_games_store musical_instrument_and_pro_audio_store office_supply_store farmers_market grocery_store supermarket',
    'Garage or dealer': 'automotive_service auto_dealer vehicle_dealer vehicle_parts_store vehicle_service',
    'Petrol station': 'gas_station',
    'Station': '',  # from the map data below, which is more accurate
    'Airport': '',
    'Place to stay': 'hotel bed_and_breakfast lodging campground resort rv_park hostel',
    'School or college': 'elementary_school middle_school high_school college_university place_of_learning preschool specialty_school',
    'Health': 'hospital dental_clinic medical_service primary_care_or_general_clinic outpatient_care_facility vision_or_eye_care_clinic emergency_room',
    'Sport and leisure': 'sport_or_fitness_facility gym sport_or_recreation_club fitness_studio gaming_venue golf_course stadium_arena swimming_pool sport_court amusement_park movie_theater dance_club casino theatre_venue performing_arts_venue music_venue event_venue zoo aquarium',
    'Outdoors': 'park beach nature_reserve lake playground garden cemetery',
    'Public place': 'christian_place_of_worship muslim_place_of_worship jewish_place_of_worship hindu_place_of_worship sikh_place_of_worship buddhist_place_of_worship community_center library museum historic_site art_gallery bank_or_credit_union government_office fire_station police_station post_office parking parking_garage',
}
NAMES = ['Street'] + list(KINDS)
KIND = {c: i + 1 for i, cats in enumerate(KINDS.values()) for c in cats.split()}
ROADS = 'residential tertiary unclassified primary secondary trunk living_street pedestrian'.split()

def xy(lat, lon):  # rough kilometres, good enough for "nearest town" in the UK
    return np.column_stack([np.asarray(lon) * 111.32 * np.cos(np.radians(54)), np.asarray(lat) * 111.32])

d = pd.read_parquet(f'{src}/division.parquet')
d = d[d.country.isin(['GB', 'IM']) & (((d['sub'] == 'locality') & d.cls.notna()) | d['sub'].isin(['macrohood', 'neighborhood']))].reset_index(drop=True)
def parent(r):
    ups = [h for h in r.hier[0] if h['subtype'] in ('county', 'locality')][::-1]
    return next((h['name'] for h in ups if h['name'] != r['name']), '')
d['parent'] = [parent(r) for _, r in d.iterrows()]
d['lat'], d['lon'] = (d.y + d.Y) / 2, (d.x + d.X) / 2
d['rank'] = [{'city': 5, 'town': 4, 'village': 2, 'hamlet': 1}.get(c, 2) for c in d.cls]
d['score'] = d['rank'] * 1e8 + d['pop'].fillna(0)
d = d.sort_values('score', ascending=False).drop_duplicates(['name', 'parent']).reset_index(drop=True)

lab = d[d['rank'] >= 2].reset_index(drop=True)   # hamlets make confusing street labels
label = [n + (', ' + p if p else '') for n, p in zip(lab['name'], lab['parent'])]
tree = cKDTree(xy(lab.lat, lab.lon))
def near_town(f):
    dist, i = tree.query(xy(f.lat, f.lon), workers=-1)
    f = f.assign(town=i)
    return f[dist < 12]

s = pd.read_parquet(f'{src}/segment.parquet'); s = s[s.cls.isin(ROADS)]
s = s.assign(lat=(s.y + s.Y) / 2, lon=(s.x + s.X) / 2, kind=0)
s = near_town(s)
mid = s.groupby(['name', 'town'])[['lat', 'lon']].transform('mean')   # one entry per street per town:
s['off'] = np.hypot(s.lat - mid.lat, (s.lon - mid.lon) * .59)         # the piece nearest its middle
s = s.sort_values('off').drop_duplicates(['name', 'town'])

p = pd.read_parquet(f'{src}/place.parquet')
p['cc'] = [a[0]['country'] if a is not None and len(a) else None for a in p.addr]
p['kind'] = p.cat.map(KIND)
p = p[(p.cc == 'GB') & p.kind.notna() & (p.conf >= .85) & ~p.status.isin(['permanently_closed', 'temporarily_closed'])]
p = p.assign(lat=(p.y + p.Y) / 2, lon=(p.x + p.X) / 2)
p = near_town(p); p['key'] = p.name.str.lower().str.strip()
p = p.sort_values('conf', ascending=False).drop_duplicates(['key', 'town', 'kind'])

t = pd.read_parquet(f'{src}/infrastructure.parquet')
t['kind'] = t.cls.map({c: NAMES.index('Station') for c in ('railway_station', 'bus_station', 'subway_station', 'ferry_terminal')} | {c: NAMES.index('Airport') for c in ('airport', 'international_airport', 'regional_airport')})
t = t[t.kind.notna()].assign(lat=lambda f: (f.y + f.Y) / 2, lon=lambda f: (f.x + f.X) / 2)
rail = (t.kind == NAMES.index('Station')) & ~t.name.str.contains('station|terminal|port|pier', case=False)
t.loc[rail, 'name'] += ' Station'
t = near_town(t).drop_duplicates(['name', 'town'])

a = pd.concat([s, p, t])[['name', 'lat', 'lon', 'kind', 'town']]
a['name'] = a.name.str.replace(r'\s+', ' ', regex=True).str.strip()
a = a[a.name.str.len().between(2, 60)]
a['cy'], a['cx'] = np.floor(a.lat / DLAT).astype(int), np.floor(a.lon / DLON).astype(int)

shutil.rmtree(out, ignore_errors=True); os.makedirs(out)
dump = lambda f, o: open(f'{out}/{f}', 'w', encoding='utf-8').write(json.dumps(o, ensure_ascii=False, separators=(',', ':')))
dump('towns.json', [[n, q, round(la, 4), round(lo, 4), int(r)] for n, q, la, lo, r in zip(d['name'], d.parent, d.lat, d.lon, d['rank'])])
cells = []
for (cy, cx), g in a.sort_values('name').groupby(['cy', 'cx']):
    ids = {t: i for i, t in enumerate(sorted(g.town.unique()))}
    rows = [[n, ids[t], round((la - cy * DLAT) * 1e4), round((lo - cx * DLON) * 1e4), int(k)] for n, la, lo, k, t in zip(g.name, g.lat, g.lon, g.kind, g.town)]
    dump(f'{cy}_{cx}.json', {'t': [label[t] for t in ids], 'p': rows}); cells.append(f'{cy}_{cx}')
dump('index.json', {'dlat': DLAT, 'dlon': DLON, 'kinds': NAMES, 'cells': cells})
print(len(d), 'towns', len(s), 'streets', len(p), 'places', len(cells), 'cells')
