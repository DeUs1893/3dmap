# CLAUDE.md

Interaktive 3D-Karte von Würzburg im Browser (Three.js, Vite) mit Verkehrssimulation und Fahrmodus.
Funktionen, Bedienung und Modulübersicht stehen in `README.md`. Hier steht, was man zum Weiterarbeiten wissen muss.

Mit dem Nutzer Deutsch sprechen. Das Repo ist öffentlich: keine Zugangsdaten, privaten Angaben oder lokalen Pfade committen.

## Befehle

```bash
npm install
npm run dev          # http://localhost:5173
npm run build
npm test             # Smoke-Tests (Gelände, Geometrie, Kollision) und test/ground.mjs (Straßen liegen im Gelände)
npm run test:sim     # 10 min Berufsverkehr ab 8 Uhr, headless
```

**Ein Push auf `claude/gifted-brown-x4sft7` oder `main` veröffentlicht die Seite über GitHub Pages**
(`.github/workflows/pages.yml`). Deshalb nur nach ausdrücklicher Freigabe pushen.

## Daten

- `public/data/osm.json` ist ein eingecheckter OSM-Snapshot (`npm run bake-osm`). Die Overpass-API ist zu unzuverlässig, um beim Start davon abzuhängen.
- `lod2.*` und `terrain-dgm1.*` sind amtliche Daten und liegen im Repo. Neu erzeugen: `npm run bake-dgm1`, dann `npm run bake-lod2`. Ohne sie nutzt die App OSM-Gebäude und gröberes Gelände, sieht also anders aus.
- `dop.*` ist das amtliche Luftbild (`npm run bake-dop`), `trees.json` das Baumkataster der Stadt (`npm run bake-trees`). `roofs.bin` enthält je Gebäude eine saubere Dachfarbe und die Dachkanten (`npm run bake-roofs`, nach jedem `bake-lod2` neu, weil es dessen Reihenfolge benutzt). Hinter einem Proxy `NODE_USE_ENV_PROXY=1` setzen.
- `bridges.json` nennt die 66 Brückenkörper in den LoD2-Daten und ihre Fahrbahnhöhen (`npm run bake-bridges`, ebenfalls nach jedem `bake-lod2` neu).
- `horizon.*` ist das Umland (Höhen aus Terrain Tiles, Landbedeckung aus ESA WorldCover, CC BY 4.0): `npm run bake-horizon`, dauert Sekunden.

## Aufbau, soweit nicht in der README

- `src/sim/`: Simulation im Web Worker. `core.js` enthält Fahrverhalten und Kreuzungslogik, `client.js` ist die Brücke zum Hauptthread. Dazu Busse (`busnet.js`, `buses.js`) und Verkehrslage (`trafficmap.js`, Taste V).
- `src/drive/`: Fahrmodus (Taste E steigt ein und aus). `player.js` Fahrphysik, Kollision, Kamera; `world.js` Brücken, nächste Spur, Durchfahrten; `jobs.js` Kurierfahrten; `caraudio.js` Ton. Der Verkehr reagiert über `Simulation.setPlayer()` auf das Spielerauto.
- `src/lighting.js`: ersetzt Teile der Three.js-Shader-Chunks für alle Materialien: Sonnenschatten in drei Kaskaden und Dunst mit Höhenabnahme. Muss vor dem ersten Material geladen sein. Nach einem Three.js-Update prüfen, ob die Chunks noch passen (der Import wirft sonst).
- `src/skymodel.js`, `src/sky.js`: Himmelsfarbe aus Rayleigh-, Mie- und Ozonstreuung als kleine Tabelle, neu berechnet bei Sonnenbewegung. Stadtlichter und Belichtung kommen aus den Keyframes in `sky.js`.
- `src/chunks.js`: `chunkMesh` teilt statische Ebenen in Blöcke, `ViewCull` filtert Instanzen nach Sichtfeld. `src/horizon.js`: Umland bis 24 km.
- `src/groundfield.js`: **der Boden**. Ein Höhenfeld (2 m), in das Ufer und alle Straßen, Wege und Gleise eingeebnet sind; `groundY()` liest es. Fahrbahnen liegen nur `ROAD_LIFT` (7 cm, `roadlayout.js`; Wege etwas weniger) darüber. Nichts mehr mit eigenem Abstand auf das Gelände legen. `prepareGround()` muss vor allem laufen, was `groundY()` benutzt (außer `water.js`).
- `src/bridges.js`: Höhen der Brücken. Jeder Weg, der über eine Brücke führt, bekommt ein `profile`; `heightOn(way, x, z, groundY)` liefert die Höhe auf dem Weg. Alles, was auf Straßen steht oder fährt, muss `heightOn()` statt `groundY()` benutzen. Gleise, Gehwege und Rampen, die eine Fahrbahn überlappen, übernehmen deren Höhe (`overlaps`). `src/bridgedecks.js` zeichnet Platte, Geländer, Pfeiler und Bögen; `lod2.js` lässt die Brückenkörper aus.
- `src/terrainmesh.js`: Kacheln mit 2, 4 und 8 m Raster je nach Entfernung. Unter Straßen taucht das Gelände etwas ab, damit grobe Dreiecke nicht durch die Fahrbahn stoßen. `src/landuse.js`: Flächenarten als Raster (1 Byte je m²), das der Boden-Shader nachschlägt.
- `src/lod2.js`: `layoutFacades` teilt jede Wand in ganze Fensterachsen, das Raster steckt in `aEdge` (bei Dächern sind es Abstände zu den Dachkanten). `src/roofdetails.js`: Dachüberstände und Schornsteine.
- `src/sun.js`: Tag im Jahr (Standard 21. Juni, Regler in den Einstellungen, vierter Wert im Teilen-Link), immer in deutscher Ortszeit.
- `src/dop.js`: Luftbild als Farbe für den Boden (Dächer bekommen nur eine Farbe je Gebäude, das Foto selbst wirkt dort matschig); nah liefern die Kacheln nur noch die Struktur. Muss vor den Materialien geladen sein.
- `src/trees.js`: Blender-Bäume mit drei Entfernungsstufen, Jahreszeiten (`treeSeason`) und Baumkataster. Schnee entlaubt die Bäume. `greenery.js` liefert die Standorte und einfache Ersatzbäume.
- `src/streetfurniture.js`: Schilder, Bushäuschen, geparkte Autos. `src/streetscape.js`: Gehwege, Bordsteine, Zebrastreifen. `src/groundsurface.js`: Boden nach Landnutzung.
- `src/buildings.js`: Fassaden-Shader. Der Sockel folgt dem Gelände über das Attribut `aGnd` aus `src/lod2.js`.

## Blender-Assets (ab 4.2, benutzt wurde 5.2)

Läuft headless; für Cycles ist eine GPU mit OptiX sinnvoll.

```bash
blender -b --factory-startup --python tools/blender/build_assets.py -- public/models/assets.glb
blender -b --factory-startup --python tools/blender/build_assets.py -- public/models/player.glb --only player_body,player_wheel
blender -b --factory-startup --python tools/blender/build_assets.py -- public/models/street.glb --only sign_giveway,sign_stop,bus_shelter
blender -b --factory-startup --python tools/blender/build_foliage.py -- public/textures/foliage.png
blender -b --factory-startup --python tools/blender/build_trees.py -- public/models/trees.glb
```

`tools/blender/build_textures.py` backt die Kacheln in `public/textures/` (etwa 2 Minuten).

## Visuell prüfen

- Die Skripte in `tools/drive-tests/` laufen mit Puppeteer und echter GPU gegen den Dev-Server auf Port 5173. Die Startargumente sind für Windows (`--use-angle=d3d11`). Den Ausgabeordner vorher anlegen.
  - `autopilot.mjs <outDir>`, `traffic-reaction.mjs <outDir>`
  - `street-looks.mjs <outDir> <prefix> [Straße…]`
  - `facade-closeups.mjs <outDir> <prefix> [Minuten] [Straße…]`
- `tools/screenshot.mjs` nutzt Software-Rendering und eine synthetische Stadt, taugt also nicht zur Beurteilung des Aussehens.
- Hooks im Browser: `__APP_READY`, `__teleport(cx,cy,cz,tx,ty,tz)`, `__weather(mode)`, `__sim`, `__geo`, `__passes`, `__drive`, `__forest`, `__terrain` (`update(pos, true)` baut alle Kacheln sofort).
- Kameras über `__sim.net` oder `__sim.pedNet` an benannten Hauptstraßen platzieren (z. B. Röntgenring, Ludwigkai). Über Längen-/Breitengrad landet man leicht in Häusern.
- In ausgeblendeten Browserfenstern pausiert `requestAnimationFrame`; der Start bleibt dann bei „Verarbeite Stadtdaten“ stehen. Bei gesperrtem Bildschirm drosselt Windows auf etwa 10 fps. Dann statt fps die Dauer von `composer.render()` mit `readPixels` messen.

## Fallstricke

- Viele statische Instanzen räumlich in Blöcke teilen und in der Ferne ausblenden. Ein kartenweites `InstancedMesh` senkte die Bildrate von etwa 130 auf 50 fps.
- Neue statische Ebenen durch `chunkMesh` schicken. Kleinkram mit `castUpToCascade(mesh, 1)` aus der weiten Schattenkaskade nehmen und auf den Layer `NO_MIRROR` legen, damit ihn die Wasserspiegelung nicht zeichnet. Raycaster brauchen dann `layers.enableAll()`.
- Die drei Richtungslichter sind eine Sonne: nur das erste hat Helligkeit, die anderen liefern Schattenkarten.
- Flächen mit falscher Umlaufrichtung sind unsichtbar oder in GTAO tiefschwarz. So fehlten lange zwei Drittel der Gehwege.
- Flags in Varyings vor `mod()` runden: aus 16 wird beim Interpolieren 15,9999, und dann blinken alle geparkten Autos.
- Farbwerte in den Shadern sind linear, nicht sRGB.
- Masken nie in den Alpha-Kanal legen, sondern als eigene PNGs: Browser multiplizieren Alpha beim Dekodieren vor.
- `isnan()` wird unter D3D wegoptimiert; mit `floatBitsToUint` prüfen. NaN aus MSAA-Kanten schwärzte sonst über den Bloom halbe Bilder.
- Brückenhöhen nie aus dem Gelände an den Enden ableiten: dort fällt schon das Ufer ab, die Fahrbahn sackt dann durch.
- Division durch 0 im Shader bleibt in der Software-Darstellung unsichtbar, unter D3D wird die Stelle schwarz (so waren die Schornsteine schwarz, weil sie kein Fassadenraster haben).
- Simulationsergebnisse streuen stark je nach Seed. Änderungen mit mindestens 3–4 Seeds vergleichen.
- Verworfen: eine „Höflichkeitsregel“, nach der Wartende den Querstrom anhalten. Sie verdoppelte die Zahl der Hängenbleiber.
- `src/main.js` hat unter Windows CRLF-Zeilenenden (im Repo LF); Patch-Skripte müssen das berücksichtigen.
- Die Bodentexturen liegen in zwei Array-Texturen (`GROUND_LAYERS` in `textures.js`), weil sonst die 16 Textureinheiten nicht reichen.
- Der GTAO-Pass zeichnet mit einem einzigen Ersatzmaterial. Ausschnitte wie die Blätter muss es selbst kennen (`patchNormalPass`), sonst dunkeln Rechtecke ab.

## Offen

- Häuser: Gauben, Balkone, Wahrzeichen als eigene Modelle.
- Straßenraum: Bordsteinabsenkungen, Bänke und Poller (fehlen in den OSM-Daten), durchsichtiges Glas am Bushäuschen.
- Verkehr: Radfahrer, Überlappung von Tram und Autos auf gemeinsamer Fahrbahn, Staus um Berliner Platz und Haugerring.
- Echter Szenario-Vergleich: zwei Läufe zur gleichen Uhrzeit. Der heutige Referenzvergleich vermischt den Effekt mit Nachfrageänderungen.
- Bäume in Privatgärten und Wäldern fehlen im Kataster; sie ließen sich aus dem Luftbild erkennen.
- Ideen: Offline-Kinomodus mit Cycles.
- Richtung: zuerst lebendige Stadt und Fahrgefühl, danach Werkzeug-Charakter mit Szenarien und Statistik.
