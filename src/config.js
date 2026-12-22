// Geographic extent of the map (Würzburg Altstadt, Festung Marienberg, Residenz, Käppele, Hauptbahnhof)
export const MAP_BBOX = {
  south: 49.778,
  west: 9.898,
  north: 49.807,
  east: 9.957,
};

export const ORIGIN = {
  lat: (MAP_BBOX.south + MAP_BBOX.north) / 2,
  lon: (MAP_BBOX.west + MAP_BBOX.east) / 2,
};

// Elevation subtracted from all heights so the scene sits near y=0 (Main valley ≈ 166 m)
export const BASE_ELEVATION = 166;

// Extra terrain rendered beyond the data bbox so the map doesn't end abruptly
export const TERRAIN_MARGIN = 650; // meters

// Version string for the IndexedDB cache of OSM data — bump to force a refetch
export const OSM_CACHE_KEY = 'wuerzburg-osm-v5';

export const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

// Notable places: camera targets, floodlighting and labels (centres of the
// OSM footprints)
export const LANDMARKS = [
  { id: 'festung', wiki: 'Festung Marienberg', name: 'Festung Marienberg', lon: 9.91970, lat: 49.78980, labelHeight: 42, floodRadius: 150, viewDistance: 520, desc: 'Wahrzeichen über dem Main, ab 1201 erbaut' },
  { id: 'residenz', wiki: 'Würzburger Residenz', name: 'Würzburger Residenz', lon: 9.93876, lat: 49.79280, labelHeight: 32, floodRadius: 110, viewDistance: 420, desc: 'UNESCO-Welterbe, Balthasar Neumann 1720–1744' },
  { id: 'dom', wiki: 'Würzburger Dom', name: 'Dom St. Kilian', lon: 9.93231, lat: 49.79341, labelHeight: 48, floodRadius: 60, viewDistance: 340, desc: 'Romanischer Dom, geweiht 1188' },
  { id: 'bruecke', wiki: 'Alte Mainbrücke', name: 'Alte Mainbrücke', lon: 9.92589, lat: 49.79300, labelHeight: 16, floodRadius: 45, viewDistance: 300, desc: 'Brückenheilige & Brückenschoppen seit 1543' },
  { id: 'kaeppele', wiki: 'Käppele', name: 'Käppele', lon: 9.92198, lat: 49.78433, labelHeight: 30, floodRadius: 55, viewDistance: 380, desc: 'Wallfahrtskirche von Balthasar Neumann' },
  { id: 'marienkapelle', wiki: 'Marienkapelle (Würzburg)', name: 'Marienkapelle', lon: 9.92959, lat: 49.79485, labelHeight: 42, floodRadius: 45, viewDistance: 280, desc: 'Gotische Kirche am Marktplatz' },
  { id: 'rathaus', wiki: 'Grafeneckart', name: 'Rathaus · Grafeneckart', lon: 9.92846, lat: 49.79351, labelHeight: 30, floodRadius: 40, viewDistance: 260, desc: 'Ältester Teil um 1200' },
  { id: 'neumuenster', wiki: 'Neumünster (Würzburg)', name: 'Neumünster', lon: 9.93163, lat: 49.79392, labelHeight: 36, floodRadius: 40, viewDistance: 260, desc: 'Barockfassade über dem Kiliansgrab' },
  { id: 'haug', wiki: 'Stift Haug', name: 'Stift Haug', lon: 9.93587, lat: 49.79801, labelHeight: 40, floodRadius: 50, viewDistance: 300, desc: 'Erste Barockkirche Frankens' },
  { id: 'kranen', wiki: 'Alter Kranen', name: 'Alter Kranen', lon: 9.92596, lat: 49.79608, labelHeight: 14, floodRadius: 30, viewDistance: 240, desc: 'Hafenkran von 1773 am Mainufer' },
  { id: 'hbf', wiki: 'Würzburg Hauptbahnhof', name: 'Hauptbahnhof', lon: 9.93577, lat: 49.80154, labelHeight: 18, floodRadius: 70, viewDistance: 360, desc: 'Tor zur Stadt seit 1854' },
];
