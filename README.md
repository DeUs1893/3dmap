# Würzburg 3D 🏰

Eine interaktive, frei begehbare 3D-Karte von Würzburg im Browser — gebaut aus **echten Geodaten**:

- **Gebäude, Straßen, Brücken, Main, Parks & Weinberge** live von [OpenStreetMap](https://www.openstreetmap.org) (Overpass API), mit echten Gebäudehöhen wo vorhanden
- **Echtes Geländemodell** (Mapzen/AWS Terrain Tiles) — die Festung Marienberg thront wirklich ~85 m über dem Maintal
- **Stimmungsvolles Rendering**: Tageszeit-Regler (Tag → Dämmerung → Nacht), prozedural beleuchtete Fenster, Straßenlaternen, fließender Verkehr, animiertes Wasser mit Sonnen-/Mondglitzern, Bloom, Nebel, Sternenhimmel
- **Wettersystem**: Klar, Regen, Gewitter (mit Blitzen), Schneedecke auf Dächern und Hängen, Bodennebel — inklusive nasser, spiegelnder Straßen und GPU-Partikeln
- **Kino-Tour**: automatische Kamerafahrt über alle 11 Sehenswürdigkeiten mit Letterbox und Untertiteln
- **Miniatur-Modus**: Tilt-Shift-Fokus auf Knopfdruck (Taste `T`) für den Modellbahn-Look
- **Lebendige Stadt**: Autos, Passanten, Straßenbahnen, Vogelschwärme über dem Main, Glockenschlag zur vollen Stunde
- **Klangkulisse** (opt-in): komplett synthetisierter Ambient-Sound — Wind, Stadtrauschen, Vogelgezwitscher, Grillen, Regen und Donner
- **Navigation**: Minimap mit Sichtkegel und Click-to-fly, Kompass, Adresssuche (Nominatim), teilbare Ansichts-Links, Foto-Modus
- **Freie Kamera**: Orbit-Modus (Drehen/Zoomen/Verschieben), Flugmodus (WASD + Maus) und Rundgang zu Fuß, filmische Kamerafahrten
- **Adaptive Auflösung**: hält die Framerate auch auf schwächeren GPUs stabil

## Schnellstart

```bash
npm install
npm run dev        # → http://localhost:5173
```

Beim ersten Start lädt die App die Stadtdaten (~10–30 MB) von der Overpass API und cached sie
danach in IndexedDB — weitere Starts sind sofort da. Es werden keine API-Keys benötigt.

```bash
npm run build      # Produktions-Build nach dist/
npm run preview    # Build lokal testen
```

## Steuerung

| Aktion | Orbit-Modus | Flugmodus (Taste `F`) |
| --- | --- | --- |
| Umsehen | Linke Maus ziehen | Maus (Pointer Lock) |
| Bewegen | Rechte Maus ziehen | `W A S D` |
| Hoch / Runter | — | `E` / `Q` (oder Space / `C`) |
| Zoom / Tempo | Scrollen | Scrollen |
| Boost | — | `Shift` |

Klick auf ein Label oder einen Eintrag in der Seitenleiste fliegt die Kamera zur Sehenswürdigkeit.
Der Regler oben rechts blendet zwischen Nachmittag, Dämmerung und Nacht.

## Architektur

```
tools/bake-terrain.mjs   Heightmap-Baker (AWS Terrain Tiles → public/data/terrain.bin)
tools/screenshot.mjs     Headless-Screenshot-Harness (Puppeteer, synthetische Stadt)
src/
  config.js     Kartenausschnitt, Landmarken, Overpass-Endpoints
  geo.js        Lokale Meter-Projektion
  terrain.js    Heightmap-Sampling + Geländemesh
  osm.js        Overpass-Fetch (Fallback-Server, IndexedDB-Cache) + Parsing
  buildings.js  Extrudierte Gebäude, Fenster-Shader, Landmark-Floodlight
  roads.js      Straßenbänder aufs Gelände drapiert, Brücken mit Seitenwänden
  water.js      Main: Wasserspiegel, Flussbett-Absenkung, Wellen-Shader
  greenery.js   Grünflächen + instanzierte Bäume
  lights.js     Straßenlaternen + animierte Autolichter
  sky.js        Himmel, Sonne/Mond, Nebel, Tageszeit-Keyframes + Wetter-Overlay
  weather.js    Wetterpresets, Regen-/Schneepartikel, Nässe-/Schnee-Shader, Blitze
  tour.js       Kino-Tour über die Sehenswürdigkeiten
  birds.js      Vogelschwärme (instanziert, Flügelschlag im Vertex-Shader)
  tiltshift.js  Tilt-Shift-Postprocessing-Pass (Miniatur-Modus)
  minimap.js    Minimap (Canvas) + Kompass
  audio.js      Synthetisierte Klangkulisse (WebAudio)
  quality.js    Adaptive Renderauflösung
  cameraRig.js  Orbit + Flugmodus + Rundgang + filmische Flüge
  main.js       Bootstrapping, Postprocessing (Bloom, GTAO, Tilt-Shift), HUD
test/smoke.mjs  Headless-Tests (Gelände-Plausibilität, Geometrie)
```

### Daten neu backen

```bash
npm run bake-terrain   # lädt die Terrarium-Tiles neu und schreibt public/data/
```

### Amtliche LoD2-Gebäudemodelle (optional, empfohlen!)

Die Bayerische Vermessungsverwaltung stellt vermessene 3D-Gebäudemodelle mit
echten Dachformen als Open Data bereit (CC BY 4.0). Einmal lokal backen:

```bash
npm run bake-lod2
```

Das Skript lädt die CityGML-Kacheln für den Kartenausschnitt und schreibt
`public/data/lod2.bin` — die App nutzt sie beim nächsten Start automatisch
statt der extrudierten OSM-Gebäude (Fenster, Floodlight etc. bleiben aktiv).
Falls der automatische Download scheitert: Kacheln von
https://geodaten.bayern.de/opengeodata/OpenDataDetail.html?pn=lod2
manuell laden und `node tools/bake-lod2.mjs --from <ordner>` ausführen.

### Amtliches 1-m-Gelände (DGM1, optional)

Passend zu den LoD2-Gebäuden gibt es das Laserscan-Geländemodell:

```bash
npm run bake-dgm1
```

Schreibt `public/data/terrain-dgm1.bin` (2-m-Raster aus den 1-m-GeoTIFFs);
die App bevorzugt es automatisch — Ufer, Hänge und Festungsgraben werden
vermessungsgenau und passen exakt zu den LoD2-Gebäuden. Manueller Fallback
analog zu LoD2: `node tools/bake-dgm1.mjs --from <ordner>` mit .tif-Kacheln.

Den OSM-Cache leert man im Browser (DevTools → IndexedDB → `wuerzburg3d`) oder durch
Erhöhen von `OSM_CACHE_KEY` in `src/config.js`.

## Lizenz / Attribution

Code: MIT. Kartendaten © [OpenStreetMap-Mitwirkende](https://www.openstreetmap.org/copyright) (ODbL).
Gelände: [Mapzen Terrain Tiles / AWS Open Data](https://registry.opendata.aws/terrain-tiles/).
