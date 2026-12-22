# Würzburg 3D 🏰

Eine interaktive, frei begehbare 3D-Karte von Würzburg im Browser — gebaut aus **echten Geodaten**:

- **Gebäude, Straßen, Brücken, Main, Parks & Weinberge** live von [OpenStreetMap](https://www.openstreetmap.org) (Overpass API), mit echten Gebäudehöhen wo vorhanden
- **Echtes Geländemodell** (Mapzen/AWS Terrain Tiles) — die Festung Marienberg thront wirklich ~85 m über dem Maintal
- **Echter Horizont**: Hügel, Wälder, Felder und Orte bis 24 km um die Stadt
- **Stimmungsvolles Rendering**: berechneter Himmel mit Dunst, gestaffelte Sonnenschatten, Regler für Tageszeit und Tag im Jahr, prozedural beleuchtete Fenster, Straßenlaternen, fließender Verkehr, animiertes Wasser mit Sonnen-/Mondglitzern, Bloom, Nebel, Sternenhimmel
- **Wettersystem**: Klar, Regen, Gewitter (mit Blitzen), Schneedecke auf Dächern und Hängen, Bodennebel — inklusive nasser, spiegelnder Straßen und GPU-Partikeln
- **Kino-Tour**: automatische Kamerafahrt über alle 11 Sehenswürdigkeiten mit Letterbox und Untertiteln
- **Miniatur-Modus**: Tilt-Shift-Fokus auf Knopfdruck (Taste `T`) für den Modellbahn-Look
- **Echte Verkehrssimulation** (Web Worker): spurgenaues Straßennetz aus OSM mit Einbahnstraßen, Tempolimits, Abbiegeverboten und 293 Ampelsteuerungen; Fahrzeuge nach dem Intelligent Driver Model mit Spurwechseln, Vorfahrt/rechts vor links, Rückstau-Schutz und Routing zu echten Zielen; Verkehrsmenge nach Tageszeit
- **Straßenbahnlinien 1/3/4/5** auf den echten Gleisen mit Takt, Haltestellen und Vorrang an Kreuzungen
- **Passanten** mit Zielen (Läden, Cafés, Bars, Uni, Haltestellen), die an Ampeln und Zebrastreifen warten — abends Brückenschoppen auf der Alten Mainbrücke
- **Zeitraffer** (1×–300×), Live-Statistik, Fahrzeug-Inspektor mit Route und Verfolgerkamera
- **Nachtbeleuchtung**: ~5.000 Laternen (780 an echten OSM-Standorten), Lichtinseln auf Straßen und Fassaden
- **Blender-Pipeline**: Fahrzeuge, Straßenbahn, Laternen und Ampeln werden headless in Blender modelliert, mit Cycles-AO gebacken und als glTF geladen
- Vogelschwärme über dem Main, Glockenschlag zur vollen Stunde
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
Der Regler oben rechts stellt die Uhrzeit, der Tag im Jahr steht in den Einstellungen.

## Architektur

```
tools/bake-terrain.mjs   Heightmap-Baker (AWS Terrain Tiles → public/data/terrain.bin)
tools/bake-horizon.mjs   Umland bis 24 km (Terrain Tiles + ESA WorldCover → public/data/horizon.*)
tools/screenshot.mjs     Headless-Screenshot-Harness (Puppeteer, synthetische Stadt)
tools/bake-osm.mjs       OSM-Snapshot (public/data/osm.json) statt Live-Overpass
tools/blender/           Asset-Fabrik für Blender (Fahrzeuge, Tram, Laternen, Ampel)
src/
  config.js     Kartenausschnitt, Landmarken, Overpass-Endpoints
  geo.js        Lokale Meter-Projektion
  terrain.js    Höhendaten laden, groundY() für alles, was auf dem Boden steht
  groundfield.js  Höhenfeld (2 m): Vermessung, Ufer, eingeebnete Straßen und Wege
  terrainmesh.js  Geländekacheln in drei Feinheiten rund um die Kamera
  landuse.js    Wiese, Wald, Weinberg, Platz … als Raster für den Boden-Shader
  osm.js        Overpass-Fetch (Fallback-Server, IndexedDB-Cache) + Parsing
  buildings.js  Extrudierte Gebäude, Fenster-Shader, Landmark-Floodlight
  roofdetails.js  Dachüberstände und Schornsteine für die amtlichen Gebäude
  bridges.js    Fahrbahnhöhe aller Brücken aus den amtlichen Brückenmodellen, Rampen dorthin
  bridgedecks.js Brückenplatten, Geländer, Pfeiler, Bögen
  roads.js      Straßenbänder aufs Gelände drapiert
  water.js      Main: Wasserspiegel, Flussbett-Absenkung, Wellen-Shader
  greenery.js   Standorte der gestreuten Bäume
  trees.js      Bäume: Modelle, Fernstufen, Jahreszeiten, Baumkataster
  dop.js        Amtliches Luftbild als Farbe für Boden und Dächer
  lights.js     Straßenlaternen + animierte Autolichter
  lighting.js   Kaskadierte Sonnenschatten + Dunst (Shader-Chunks)
  skymodel.js   Himmelsfarbe aus Lichtstreuung in der Atmosphäre
  sky.js        Himmel, Sonne/Mond, Tageszeit-Keyframes + Wetter-Overlay
  sun.js        Sonnenstand, Tag im Jahr
  horizon.js    Umland bis 24 km
  chunks.js     Blockaufteilung + Sichtfeld-Filter
  weather.js    Wetterpresets, Regen-/Schneepartikel, Nässe-/Schnee-Shader, Blitze
  tour.js       Kino-Tour über die Sehenswürdigkeiten
  birds.js      Vogelschwärme (instanziert, Flügelschlag im Vertex-Shader)
  tiltshift.js  Tilt-Shift-Postprocessing-Pass (Miniatur-Modus)
  minimap.js    Minimap (Canvas) + Kompass
  audio.js      Synthetisierte Klangkulisse (WebAudio)
  quality.js    Adaptive Renderauflösung
  roadlayout.js Spuren, Breiten, Tempo, Einbahn aus OSM (Rendering + Simulation)
  sim/          Verkehrssimulation: network.js (Spurnetz, Konflikte, Ampeln),
                core.js (IDM, Spurwechsel, Kreuzungslogik, Nachfrage), routing.js,
                tramnet.js/trams.js, pednet.js/peds.js, worker.js + client.js,
                render.js (Instancing, Lichter), assets.js (glTF), lamps.js (Licht)
  cameraRig.js  Orbit + Flugmodus + Rundgang + filmische Flüge
  main.js       Bootstrapping, Postprocessing (Bloom, GTAO, Tilt-Shift), HUD
test/smoke.mjs  Headless-Tests (Gelände-Plausibilität, Geometrie)
```

### Simulation testen

```bash
npm run test:sim       # 10 min Berufsverkehr headless: Kollisionen, Staus, Performance
node test/sim.mjs 30 17   # 30 min ab 17 Uhr
```

### 3D-Modelle neu bauen (Blender 4.2+/5.x)

```bash
blender -b --factory-startup --python tools/blender/build_assets.py -- public/models/assets.glb
```

Die Materialnamen (`Paint`, `Glass`, `Head`, `Tail`, `SigR` …) tragen die Semantik,
die die Instancing-Shader lesen (Lackfarbe pro Fahrzeug, Brems-/Blink-/Ampellicht).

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

### Luftbild und Baumkataster

```bash
npm run bake-dop      # amtliches Luftbild (DOP40) → public/data/dop.webp, 1 m pro Pixel
npm run bake-bridges  # Brückenmodelle aus den LoD2-Daten → public/data/bridges.json (nach bake-lod2)
npm run bake-roofs    # Dachfarbe je Gebäude aus dem Luftbild, First- und Traufkanten → public/data/roofs.bin (nach bake-lod2)
npm run bake-trees    # Baumkataster der Stadt Würzburg → public/data/trees.json
```

Beide Dateien liegen im Repo. Fehlen sie, nutzt die App die gemalten Bodenfarben
und nur die Bäume aus OpenStreetMap.

Den OSM-Cache leert man im Browser (DevTools → IndexedDB → `wuerzburg3d`) oder durch
Erhöhen von `OSM_CACHE_KEY` in `src/config.js`.

## Lizenz / Attribution

Code: MIT. Kartendaten © [OpenStreetMap-Mitwirkende](https://www.openstreetmap.org/copyright) (ODbL).
Gelände: [Mapzen Terrain Tiles / AWS Open Data](https://registry.opendata.aws/terrain-tiles/).
Gebäude, Gelände (DGM1) und Luftbild (DOP40, verkleinert): Bayerische Vermessungsverwaltung, [geodaten.bayern.de](https://geodaten.bayern.de/opengeodata/) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/deed.de)).
Bäume: Quelle: Stadt Würzburg – opendata.wuerzburg.de, Fachabteilung Gartenamt, [Baumkataster](https://opendata.wuerzburg.de/explore/dataset/baumkataster_stadt_wuerzburg/) ([dl-de/by-2-0](https://www.govdata.de/dl-de/by-2-0)), Daten bearbeitet (Ausschnitt, gerundet).
Umland: © [ESA WorldCover](https://esa-worldcover.org/) 2021 (CC BY 4.0), enthält veränderte Copernicus-Sentinel-Daten.
