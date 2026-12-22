import * as THREE from 'three';
import './lighting.js'; // patches the shader chunks, before any material exists
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

import { LANDMARKS, MAP_BBOX, ORIGIN } from './config.js';
import { project, hash01 } from './geo.js';
import { findStartMinutes, setDayOfYear, getDayOfYear, dayLabel } from './sun.js';
import { loadTerrainData, groundY } from './terrain.js';
import { prepareGround } from './groundfield.js';
import { loadBridges } from './bridges.js';
import { Terrain } from './terrainmesh.js';
import { buildLanduse } from './landuse.js';
import { fetchOSM, parseOSM } from './osm.js';
import { buildBuildings } from './buildings.js';
import { loadLOD2 } from './lod2.js';
import { buildRoads } from './roads.js';
import { makeGlowTexture, clampPointSize } from './lights.js';
import { loadAssets } from './sim/assets.js';
import { loadSurfaceTextures } from './textures.js';
import { loadDop } from './dop.js';
import { buildSidewalks, sidewalkMaterial, buildMarkings } from './streetscape.js';
import { placeLamps, buildLampMeshes, bakeLightMap, receiveLampLight, lampUniforms } from './sim/lamps.js';
import { buildRoadNetwork } from './sim/network.js';
import { buildTramNetwork } from './sim/tramnet.js';
import { buildPedNetwork } from './sim/pednet.js';
import { buildBusNetwork } from './sim/busnet.js';
import { TrafficMap } from './sim/trafficmap.js';
import { SimClient } from './sim/client.js';
import { VehicleView, VehicleGlow, SignalView, RouteLine, TramView, PedView, lightUniforms } from './sim/render.js';
import { prepareWater, waterUniforms, NO_MIRROR } from './water.js';
import { scatterTrees, buildSimpleTrees, treeUniforms } from './greenery.js';
import { chunkMesh, ViewCull } from './chunks.js';
import { loadHorizon } from './horizon.js';
import { builtUpField } from './groundsurface.js';
import { Atmosphere } from './sky.js';
import { CameraRig } from './cameraRig.js';
import { buildCollisionIndex } from './collision.js';
import { startBells } from './bells.js';
import { WeatherSystem, WEATHER_PRESETS, weatherUniforms } from './weather.js';
import { Tour } from './tour.js';
import { Birds } from './birds.js';
import { createTiltShiftPass } from './tiltshift.js';
import { Minimap, cameraAzimuthDeg, faceNorth } from './minimap.js';
import { Ambience } from './audio.js';
import { AdaptiveResolution } from './quality.js';
import { Forest, treeModel, loadCadastre, loadFoliage, patchNormalPass, updateSeason } from './trees.js';
import { StaticObstacles, clearLampsOffRoads, buildStreetFurniture, buildParkedCars } from './streetfurniture.js';
import { DriveWorld } from './drive/world.js';
import { PlayerCar, CAR_LEN, CAR_WID } from './drive/player.js';
import { CarAudio, gearFor } from './drive/caraudio.js';
import { Jobs } from './drive/jobs.js';

// rotating trivia while the city loads
const LOADER_FACTS = [
  'Die Festung Marienberg thront rund 85 Meter über dem Maintal.',
  'Balthasar Neumanns Residenz-Treppenhaus trägt das größte zusammenhängende Deckenfresko der Welt.',
  'Auf der Alten Mainbrücke wachen zwölf steinerne Brückenheilige.',
  'Würzburg zählt zu den ältesten Weinstädten Deutschlands — seit über 1.200 Jahren.',
  'Der Dom St. Kilian ist einer der größten romanischen Kirchenbauten Deutschlands.',
  'Jedes Gebäude dieser Karte stammt aus echten, offenen Geodaten.',
];

const $ = (id) => document.getElementById(id);
const setStatus = (msg) => ($('status').textContent = msg);
const setProgress = (f) => ($('progress').style.width = `${Math.round(f * 100)}%`);

async function boot() {
  // rotating loader facts
  const factEl = $('loader-fact');
  let factIdx = Math.floor(Math.random() * LOADER_FACTS.length);
  factEl.textContent = LOADER_FACTS[factIdx];
  const factTimer = setInterval(() => {
    factIdx = (factIdx + 1) % LOADER_FACTS.length;
    factEl.style.opacity = '0';
    setTimeout(() => {
      factEl.textContent = LOADER_FACTS[factIdx];
      factEl.style.opacity = '1';
    }, 500);
  }, 5200);

  // phones get a lite pipeline: no GTAO/reflections, smaller shadow map
  const isMobile =
    /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent) ||
    (navigator.maxTouchPoints > 1 && Math.min(window.innerWidth, window.innerHeight) < 900);

  // ---------- renderer / scene ----------
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, isMobile ? 1.5 : 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  $('app').appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 2, 60000);
  camera.layers.enable(NO_MIRROR);
  camera.position.set(2400, 2800, 2600);
  camera.lookAt(0, 0, 0);

  const labelRenderer = new CSS2DRenderer();
  labelRenderer.setSize(window.innerWidth, window.innerHeight);
  labelRenderer.domElement.style.position = 'fixed';
  labelRenderer.domElement.style.inset = '0';
  labelRenderer.domElement.style.pointerEvents = 'none';
  labelRenderer.domElement.style.zIndex = '10';
  document.body.appendChild(labelRenderer.domElement);

  const composer = new EffectComposer(
    renderer,
    new THREE.WebGLRenderTarget(window.innerWidth, window.innerHeight, {
      samples: 4,
      type: THREE.HalfFloatType,
    })
  );
  composer.addPass(new RenderPass(scene, camera));
  let gtao = null;
  if (!isMobile) {
    gtao = new GTAOPass(scene, camera, window.innerWidth, window.innerHeight);
    patchNormalPass(gtao.normalMaterial);
    gtao.output = GTAOPass.OUTPUT.Default;
    gtao.updateGtaoMaterial({ radius: 2.2, distanceExponent: 1.5, thickness: 1.5, scale: 0.9 });
    // stronger poisson denoise — raw GTAO speckles on flat facades
    gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2.5, normalPhi: 4, radius: 8, rings: 3, samples: 12 });
    composer.addPass(gtao);
  }
  // a single NaN/Inf sample (MSAA edge fragments evaluated outside their
  // triangle) would be smeared by the bloom blur over half the screen
  composer.addPass(
    new ShaderPass({
      uniforms: { tDiffuse: { value: null } },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }`,
      fragmentShader: /* glsl */ `
        uniform sampler2D tDiffuse;
        varying vec2 vUv;
        void main() {
          vec4 c = texture2D(tDiffuse, vUv);
          // exponent bits all set = NaN or Inf (isnan() may be optimized away)
          uvec4 e = floatBitsToUint(c) & 0x7f800000u;
          bool bad = any(equal(e, uvec4(0x7f800000u)));
          gl_FragColor = bad ? vec4(0.0, 0.0, 0.0, 1.0) : c;
        }`,
    })
  );
  const bloom = new UnrealBloomPass(
    new THREE.Vector2(window.innerWidth, window.innerHeight),
    0.42,
    0.4,
    0.85
  );
  composer.addPass(bloom);
  // cinematic grade: gentle saturation, shadow lift (warm by day, cool at
  // night), vignette
  const grade = new ShaderPass({
    uniforms: {
      tDiffuse: { value: null },
      uTexel: { value: new THREE.Vector2(1 / window.innerWidth, 1 / window.innerHeight) },
      uNight: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D tDiffuse;
      uniform vec2 uTexel;
      uniform float uNight;
      varying vec2 vUv;
      void main() {
        vec4 color = texture2D(tDiffuse, vUv);
        // unsharp mask for perceived resolution
        vec3 nb =
          texture2D(tDiffuse, vUv + vec2(uTexel.x, 0.0)).rgb +
          texture2D(tDiffuse, vUv - vec2(uTexel.x, 0.0)).rgb +
          texture2D(tDiffuse, vUv + vec2(0.0, uTexel.y)).rgb +
          texture2D(tDiffuse, vUv - vec2(0.0, uTexel.y)).rgb;
        color.rgb = max(color.rgb * 1.48 - nb * 0.12, 0.0);
        float l = dot(color.rgb, vec3(0.2126, 0.7152, 0.0722));
        color.rgb = mix(vec3(l), color.rgb, 1.12);
        color.rgb += mix(vec3(0.007, 0.004, 0.0), vec3(0.0008, 0.0016, 0.004), uNight) * (1.0 - smoothstep(0.0, 0.35, l));
        float d = distance(vUv, vec2(0.5));
        color.rgb *= 1.0 - 0.3 * smoothstep(0.48, 0.86, d);
        gl_FragColor = color;
      }
    `,
  });
  const tilt = createTiltShiftPass(window.innerWidth, window.innerHeight);
  composer.addPass(tilt);
  composer.addPass(grade);
  composer.addPass(new OutputPass());

  // ---------- data ----------
  setStatus('Lade Geländemodell …');
  setProgress(0.04);
  // Blender-built models load in parallel with the geodata
  const texPromise = loadSurfaceTextures(import.meta.env.BASE_URL ?? './');
  const dopPromise = loadDop(import.meta.env.BASE_URL ?? './', isMobile ? 2048 : Math.min(8192, renderer.capabilities.maxTextureSize));
  const streetModelsPromise = loadAssets(`${import.meta.env.BASE_URL ?? './'}models/street.glb`).catch(() => null);
  const playerModelPromise = loadAssets(`${import.meta.env.BASE_URL ?? './'}models/player.glb`).catch(() => null);
  const treeModelsPromise = isMobile
    ? Promise.resolve(null)
    : Promise.all([
        loadAssets(`${import.meta.env.BASE_URL ?? './'}models/trees.glb`),
        loadFoliage(`${import.meta.env.BASE_URL ?? './'}textures/foliage.png`),
      ]).catch((e) => {
        console.warn('[trees] Baummodelle nicht geladen — einfache Bäume', e);
        return null;
      });
  const cadastrePromise = isMobile
    ? Promise.resolve([])
    : loadCadastre(`${import.meta.env.BASE_URL ?? './'}data/trees.json`).catch((e) => {
        console.warn('[trees] Baumkataster fehlt — nur OSM-Bäume', e);
        return [];
      });
  const assetsPromise = loadAssets(`${import.meta.env.BASE_URL ?? './'}models/assets.glb`).catch((e) => {
    console.warn('[assets] Modelle nicht geladen — prozedurale Fallbacks', e);
    return null;
  });
  await loadTerrainData(import.meta.env.BASE_URL ?? './');
  setProgress(0.1);

  // Overpass sends no content-length; let the bar creep while we wait
  let creep = 0.1;
  const creepTimer = setInterval(() => {
    creep = Math.min(0.48, creep + (0.48 - creep) * 0.04);
    setProgress(creep);
  }, 250);
  let osmJson;
  try {
    osmJson = await fetchOSM(setStatus, import.meta.env.BASE_URL ?? './');
  } finally {
    clearInterval(creepTimer);
  }
  setProgress(0.5);
  setStatus('Verarbeite Stadtdaten …');
  await new Promise((r) => requestAnimationFrame(r));
  const data = parseOSM(osmJson);

  // ---------- layers ----------
  setStatus('Forme das Maintal …');
  console.info(
    `[osm] ${data.buildings.length} Gebäude, ${data.parts.length} Teile, ` +
    `${data.waterPolys.length} Wasserpolygone, ${data.riverLines.length} Flusslinien`
  );
  const water = prepareWater(data.waterPolys, data.riverLines);
  const [surfaceTex] = await Promise.all([texPromise, dopPromise, loadBridges(import.meta.env.BASE_URL ?? './')]);
  // from here on groundY() is the finished ground, with banks and roads worked in
  const bounds = prepareGround({ shore: water.shore, roads: data.roads, rails: data.rails });
  const landuse = buildLanduse(data.greens, bounds, isMobile ? 2 : 1);
  const terrain = new Terrain(bounds, landuse, surfaceTex, surfaceTex ? builtUpField(data.buildings) : null);
  scene.add(terrain.group);
  const horizon = await loadHorizon(import.meta.env.BASE_URL ?? './', bounds);
  if (horizon) scene.add(horizon);
  scene.add(water.build());
  setProgress(0.58);
  await new Promise((r) => requestAnimationFrame(r));

  setStatus('Asphaltiere Straßen …');
  const { mesh: roadMesh, statues } = buildRoads(data.roads, data.rails, surfaceTex);
  scene.add(chunkMesh(roadMesh, 400));
  if (statues) scene.add(statues);
  setProgress(0.66);
  await new Promise((r) => requestAnimationFrame(r));

  setStatus('Pflanze Bäume …');
  const treeSpots = scatterTrees(data.greens);
  setProgress(0.72);
  await new Promise((r) => requestAnimationFrame(r));

  // Surveyed LoD2 models (if baked) replace the extruded OSM buildings
  setStatus('Suche amtliche LoD2-Modelle …');
  const lod2 = await loadLOD2(import.meta.env.BASE_URL ?? './', data.buildings, water.mask, surfaceTex);
  let buildingCount;
  let buildingMaterial = null;
  if (lod2) {
    scene.add(lod2.mesh);
    buildingMaterial = lod2.material;
    buildingCount = lod2.count;
    setProgress(0.94);
  } else {
    // Simple-3D: hulls detailed by building:part are replaced by their parts
    const renderBuildings = data.buildings.filter((b) => !b.hasParts).concat(data.parts);
    buildingCount = renderBuildings.length;
    setStatus(`Errichte ${renderBuildings.length.toLocaleString('de-DE')} Gebäude …`);
    const buildingMesh = await buildBuildings(renderBuildings, (f) => setProgress(0.72 + f * 0.22), surfaceTex);
    scene.add(chunkMesh(buildingMesh, 300));
    buildingMaterial = buildingMesh.material;
  }

  // ---------- lights & atmosphere ----------
  const glowTex = makeGlowTexture();
  const assets = await assetsPromise;
  // living city: a microscopic traffic simulation on the real lane network
  // (worker thread), plus pedestrians on the footway graph
  setStatus('Belebe die Stadt: Spurnetz, Ampeln, Routen …');
  // a shared link carries its day of the year (older links have none)
  const sharedDay = location.hash.match(/#v=[^|]+\|[^|]+\|\d+\|(\d+)/);
  if (sharedDay) setDayOfYear(Number(sharedDay[1]));
  const startMinutes = findStartMinutes(ORIGIN.lat, ORIGIN.lon);
  const roadNet = buildRoadNetwork(data, groundY);
  // streetscape on the same geometry the cars drive on
  const sidewalks = buildSidewalks(roadNet, groundY);
  const sidewalkMesh = new THREE.Mesh(sidewalks.geo, receiveLampLight(sidewalkMaterial(surfaceTex)));
  sidewalkMesh.receiveShadow = true;
  sidewalkMesh.castShadow = false;
  sidewalkMesh.name = 'sidewalks';
  const noMirror = (group) => {
    group.traverse((o) => o.layers.set(NO_MIRROR));
    return group;
  };
  scene.add(noMirror(chunkMesh(sidewalkMesh, 400)));
  const markings = buildMarkings(roadNet);
  receiveLampLight(markings.mesh.material);
  scene.add(noMirror(chunkMesh(markings.mesh, 400)));
  console.info(`[street] Gehwege mit ${sidewalks.corners} Eckausrundungen, ${markings.zebras} Zebrastreifen, ${markings.stops} Haltelinien`);
  console.info(
    `[sim] ${roadNet.dirlinks.length} Fahrstreifen-Abschnitte, ${roadNet.connectors.length} Abbiegepfade, ` +
      `${roadNet.signals.length} Ampelsteuerungen, ${roadNet.gates.length} Stadtein-/ausfahrten`
  );
  // ---------- trees: surveyed OSM positions + scattered park and forest trees ----------
  const blockedAt = buildCollisionIndex(data.buildings);
  const driveWorld = new DriveWorld(data.roads, roadNet, water.mask);
  const [treeModels, foliage] = (await treeModelsPromise) ?? [];
  let forest = null;
  let simpleTrees = null;
  if (treeModels?.tree_round) {
    const spots = [];
    const cadastre = await cadastrePromise;
    const free = (x, z, margin) => {
      if (blockedAt(x, z) || water.mask(x, z) != null) return false;
      const l = driveWorld.nearestLane(x, z, 14);
      return !l || l.dist > l.halfWidth + margin;
    };
    // surveyed trees by 8 m cell: neither OSM nor the scattering doubles them
    const cells = new Map();
    const cellKey = (ix, iz) => ix * 65536 + iz;
    const nearSurveyed = (x, z, r) => {
      const n = Math.ceil(r / 8);
      const cx = Math.round(x / 8);
      const cz = Math.round(z / 8);
      for (let ix = cx - n; ix <= cx + n; ix++) {
        for (let iz = cz - n; iz <= cz + n; iz++) {
          for (const s of cells.get(cellKey(ix, iz)) ?? []) if (Math.hypot(s.x - x, s.z - z) < r) return true;
        }
      }
      return false;
    };
    const plant = (q, tree, h, trunk) => {
      if (q.x < bounds.minX || q.x > bounds.maxX || q.z < bounds.minZ || q.z > bounds.maxZ || !free(q.x, q.z, 0.2)) return;
      const s = { x: q.x, y: groundY(q.x, q.z), z: q.z, trunk, ...treeModel(tree, h) };
      spots.push(s);
      const key = cellKey(Math.round(q.x / 8), Math.round(q.z / 8));
      if (cells.has(key)) cells.get(key).push(s);
      else cells.set(key, [s]);
    };
    for (const t of cadastre) plant(project(t.lon, t.lat), t, hash01(t.lon * 1e6 + t.lat * 1e5), t.girth ? t.girth / 628 : undefined);
    const fromCity = spots.length;
    for (const p of data.points) {
      if (p.tags.natural !== 'tree') continue;
      const q = project(p.lon, p.lat);
      if (nearSurveyed(q.x, q.z, 3.5)) continue;
      const { genus, species, leaf_type: leaf, height } = p.tags;
      plant(q, { genus: genus ?? species, needles: leaf === 'needleleaved', height: Math.min(45, parseFloat(height) || 0) }, (p.id % 1000) / 1000);
    }
    const surveyed = spots.length;
    for (const s of treeSpots) {
      // parks the city has surveyed are complete
      if (nearSurveyed(s.x, s.z, s.small || s.land === 'forest' ? 6 : 45) || !free(s.x, s.z, 2)) continue;
      const h = Math.random();
      const kind = s.land === 'forest' ? (h < 0.3 ? 3 : h < 0.75 ? 1 : 0) : s.land === 'cemetery' ? (h < 0.35 ? 3 : 0) : h < 0.5 ? 0 : h < 0.75 ? 2 : 1;
      const scale = s.small ? 0.34 + Math.random() * 0.12 : (s.land === 'forest' ? 0.75 : 0.6) + Math.random() * 0.5;
      spots.push({ x: s.x, y: groundY(s.x, s.z), z: s.z, kind: s.small ? 5 : kind, scale });
    }
    forest = new Forest(scene, treeModels, foliage, spots);
    console.info(`[trees] ${spots.length} Bäume (${fromCity} aus dem Baumkataster, ${surveyed - fromCity} aus OSM)`);
  } else {
    simpleTrees = buildSimpleTrees(treeSpots);
    if (simpleTrees) scene.add(simpleTrees);
  }
  // street lighting: real OSM lamp positions + gaps filled, light pools baked
  // into a top-down light map that ground, roads and lower facades sample
  const lampSpots = placeLamps(data, groundY);
  const obstacles = new StaticObstacles();
  const lampsMoved = clearLampsOffRoads(lampSpots, driveWorld, obstacles);
  const lamps = buildLampMeshes(scene, lampSpots, assets, glowTex, clampPointSize);
  bakeLightMap(lampSpots, isMobile ? 2048 : 4096);
  receiveLampLight(terrain.material);
  receiveLampLight(roadMesh.material);
  if (buildingMaterial) receiveLampLight(buildingMaterial, 'facade');
  console.info(`[lamps] ${lampSpots.length} Laternen (${lampSpots.filter((l) => l.osm).length} aus OSM, ${lampsMoved} von der Fahrbahn gerückt)`);
  // ---------- street furniture and parked cars ----------
  const streetModels = await streetModelsPromise;
  if (streetModels) {
    const furnMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.15 });
    const f = buildStreetFurniture(scene, streetModels, data, roadNet, driveWorld, blockedAt, obstacles, furnMat);
    console.info(`[street] ${f.giveWay} Vorfahrt-gewähren-, ${f.stop} Stoppschilder, ${f.shelters} Bushäuschen`);
  }
  let parked = null;
  const buildParked = (vehicleMaterial) => {
    if (!assets?.car_hatch_lod1 || isMobile) return;
    parked = buildParkedCars(
      scene,
      [
        { geo: assets.car_hatch_lod1, len: 4.2, width: 1.78 },
        { geo: assets.car_sedan_lod1, len: 4.7, width: 1.82 },
        { geo: assets.car_suv_lod1, len: 4.55, width: 1.88 },
        { geo: assets.van_lod1, len: 5.3, width: 2.0 },
      ],
      vehicleMaterial,
      data.greens,
      driveWorld,
      blockedAt,
      obstacles
    );
    console.info(`[street] ${parked.count} geparkte Autos auf den Parkplätzen`);
  };
  const tramNet = buildTramNetwork(data, groundY, roadNet);
  console.info(`[sim] ${tramNet.services.length} Straßenbahn-Linienwege, ${tramNet.stops.length} Haltestellen`);
  const pedNet = buildPedNetwork(data, groundY, roadNet, tramNet);
  console.info(`[sim] Fußwegenetz: ${pedNet.edges.length} Wege, ${pedNet.dests.length} Ziele`);
  const busNet = buildBusNetwork(data, roadNet);
  console.info(
    `[sim] ${busNet.services.length} Bus-Linienwege (${new Set(busNet.services.map((s) => s.line)).size} Linien), ` +
      `${busNet.services.reduce((n, s) => n + s.stops.length, 0)} Halte`
  );
  const peakVehicles = isMobile ? 280 : 900;
  const peakPeds = isMobile ? 600 : 2600;
  const sim = new SimClient(roadNet, { minutes: startMinutes, peakVehicles, peakPeds, seed: 20261004, tramNet, pedNet, busNet });
  const tramView = new TramView(scene, tramNet.services, 80, assets);
  const pedView = new PedView(scene, Math.round(peakPeds * 1.4));
  const vehicles = new VehicleView(scene, Math.round(peakVehicles * 1.6), assets);
  buildParked(vehicles.material);
  const vehicleGlow = new VehicleGlow(scene, glowTex, clampPointSize, Math.round(peakVehicles * 1.6));
  const signalView = new SignalView(scene, roadNet, assets);
  // the route is a navigation overlay drawn after post-processing (GTAO would
  // darken a hovering ribbon) and stays visible behind buildings
  const overlayScene = new THREE.Scene();
  const routeLine = new RouteLine(overlayScene);
  const trafficMap = new TrafficMap(scene, roadNet);
  let trafficOn = false;
  const setTraffic = (on) => {
    trafficOn = on;
    trafficMap.setVisible(on);
    sim.setCongestion(on);
    $('traffic-btn').classList.toggle('on', on);
    $('traffic-legend').classList.toggle('hidden', !on);
    $('kpi-panel').classList.toggle('hidden', !on);
  };
  $('traffic-btn').addEventListener('click', () => setTraffic(!trafficOn));
  window.addEventListener('keydown', (e) => {
    if (e.code === 'KeyV' && !e.repeat && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName ?? '')) setTraffic(!trafficOn);
  });
  await Promise.race([sim.ready, new Promise((r) => setTimeout(r, 12000))]);

  const atmosphere = new Atmosphere(scene, renderer, isMobile ? { cascades: 2, mapSize: 2048, groundY } : { groundY });
  if (isMobile) {
    waterUniforms.u_reflStrength.value = 0; // planar reflection pass off by default
  }
  atmosphere.registerLampMaterial(lamps.points.material, 0.9);
  atmosphere.registerLampMaterial(vehicleGlow.points.material, 1);

  // weather, birds, soundscape
  const weather = new WeatherSystem(scene, atmosphere, isMobile);
  const birds = new Birds(scene);
  let birdsEnabled = true;
  const ambience = new Ambience();
  weather.onFlash = () => ambience.thunder();

  // ---------- camera rig ----------
  const rig = new CameraRig(camera, renderer.domElement, bounds);
  rig.isBlocked = blockedAt;
  rig.onModeChange = (mode) => {
    $('help-orbit').classList.toggle('hidden', mode !== 'orbit');
    $('help-fly').classList.toggle('hidden', mode !== 'fly');
    $('help-walk').classList.toggle('hidden', mode !== 'walk');
  };
  if (isMobile) {
    $('help-orbit').innerHTML =
      '<kbd>1 Finger</kbd> Drehen · <kbd>2 Finger</kbd> Zoomen &amp; Verschieben · <kbd>Tippen</kbd> auf Label fliegt hin';
  }

  // ---------- landmarks ----------
  const labelObjects = [];
  const landmarkPos = (lm) => {
    const p = project(lm.lon, lm.lat);
    return new THREE.Vector3(p.x, groundY(p.x, p.z) + lm.labelHeight, p.z);
  };
  const flyToLandmark = (lm) => {
    openWiki(lm); // hoisted; defined in the UI section below
    const pos = landmarkPos(lm);
    const from = camera.position.clone().sub(pos);
    from.y = 0;
    if (from.lengthSq() < 1) from.set(1, 0, 1);
    from.normalize();
    const elevation = THREE.MathUtils.degToRad(26);
    const camPos = pos
      .clone()
      .addScaledVector(from, lm.viewDistance * Math.cos(elevation))
      .add(new THREE.Vector3(0, lm.viewDistance * Math.sin(elevation), 0));
    camPos.y = Math.max(camPos.y, groundY(camPos.x, camPos.z) + 25);
    rig.flyTo(camPos, pos, 2.6);
  };

  for (const lm of LANDMARKS) {
    const el = document.createElement('div');
    el.className = 'lm-label';
    el.innerHTML = `<span class="lm-name">${lm.name}</span><span class="lm-desc">${lm.desc}</span><span class="lm-pin"></span>`;
    el.addEventListener('click', () => flyToLandmark(lm));
    const obj = new CSS2DObject(el);
    obj.position.copy(landmarkPos(lm));
    scene.add(obj);
    labelObjects.push({ obj, el });

    const chip = document.createElement('button');
    chip.className = 'lm-chip';
    chip.textContent = lm.name;
    chip.addEventListener('click', () => flyToLandmark(lm));
    $('landmark-list').appendChild(chip);
  }

  // ---------- UI ----------
  const slider = $('time-slider');
  const timeLabel = $('time-label');
  const applyClock = (minutes) => {
    atmosphere.setClock(minutes);
    const h = String(Math.floor(minutes / 60)).padStart(2, '0');
    const m = String(Math.round(minutes % 60)).padStart(2, '0');
    timeLabel.textContent = `${h}:${m}`;
  };
  // the slider jumps the simulation clock; while it runs, the clock drives
  // sun, sky and street lights
  let dragging = false;
  slider.addEventListener('pointerdown', () => (dragging = true));
  window.addEventListener('pointerup', () => (dragging = false));
  slider.addEventListener('input', (e) => applyClock(Number(e.target.value)));
  slider.addEventListener('change', (e) => sim.setClock(Number(e.target.value)));
  slider.value = String(startMinutes);
  applyClock(startMinutes);
  let lastClock = startMinutes;

  const daySlider = $('day-slider');
  daySlider.value = String(getDayOfYear());
  $('day-label').textContent = dayLabel();
  daySlider.addEventListener('input', (e) => {
    setDayOfYear(Number(e.target.value));
    $('day-label').textContent = dayLabel();
    applyClock(Number(slider.value));
  });

  // ---------- simulation speed ----------
  const speedBtns = [...document.querySelectorAll('.sim-speed button')];
  const setSpeed = (v) => {
    sim.paused = v === 0;
    if (v > 0) sim.timeScale = v;
    speedBtns.forEach((b) => b.classList.toggle('on', Number(b.dataset.speed) === v));
    document.querySelector('.live-dot').classList.toggle('paused', v === 0);
  };
  for (const b of speedBtns) b.addEventListener('click', () => setSpeed(Number(b.dataset.speed)));
  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    if (e.code === 'KeyP' && !e.repeat) setSpeed(sim.paused ? sim.timeScale : 0);
  });

  // ---------- weather UI ----------
  const wxButtons = [...document.querySelectorAll('.wx-btn')];
  for (const btn of wxButtons) {
    btn.addEventListener('click', () => {
      weather.setMode(btn.dataset.weather);
      wxButtons.forEach((b) => b.classList.toggle('on', b === btn));
    });
  }

  // ---------- tilt-shift ----------
  let tiltTarget = 0;
  const tiltBtn = $('tilt-btn');
  const toggleTilt = () => {
    tiltTarget = tiltTarget > 0.5 ? 0 : 1;
    tiltBtn.classList.toggle('on', tiltTarget > 0.5);
  };
  tiltBtn.addEventListener('click', toggleTilt);
  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    if (e.code === 'KeyT' && !e.repeat) toggleTilt();
  });

  // ---------- soundscape toggle ----------
  const soundBtn = $('sound-btn');
  soundBtn.addEventListener('click', () => {
    const on = !ambience.enabled;
    ambience.setEnabled(on);
    soundBtn.classList.toggle('on', on);
  });

  // ---------- settings ----------
  const settingsPanel = $('settings-panel');
  const settingsBtn = $('settings-btn');
  settingsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    settingsPanel.classList.toggle('hidden');
    settingsBtn.classList.toggle('on', !settingsPanel.classList.contains('hidden'));
  });
  document.addEventListener('pointerdown', (e) => {
    if (!settingsPanel.classList.contains('hidden') && !settingsPanel.contains(e.target) && e.target !== settingsBtn) {
      settingsPanel.classList.add('hidden');
      settingsBtn.classList.remove('on');
    }
  });
  $('set-refl').checked = waterUniforms.u_reflStrength.value > 0.5;
  $('set-refl').addEventListener('change', (e) => {
    waterUniforms.u_reflStrength.value = e.target.checked ? 1 : 0;
  });
  $('set-traffic').addEventListener('change', (e) => {
    const on = e.target.checked;
    vehicles.setVisible(on);
    vehicleGlow.points.visible = on;
    pedView.setVisible(on);
    tramView.setVisible(on);
  });
  $('set-birds').addEventListener('change', (e) => {
    birdsEnabled = e.target.checked;
  });
  let labelsEnabled = true;
  $('set-labels').addEventListener('change', (e) => {
    labelsEnabled = e.target.checked;
    labelRenderer.domElement.style.display = labelsEnabled ? '' : 'none';
  });

  // address search via Nominatim, bounded to the map extent
  const searchInput = $('search');
  const searchHint = $('search-hint');
  const showHint = (text, sticky = false) => {
    searchHint.textContent = text;
    searchHint.classList.remove('hidden');
    if (!sticky) setTimeout(() => searchHint.classList.add('hidden'), 4000);
  };
  searchInput.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    const q = searchInput.value.trim();
    if (!q) return;
    showHint('Suche …', true);
    try {
      const vb = `${MAP_BBOX.west},${MAP_BBOX.north},${MAP_BBOX.east},${MAP_BBOX.south}`;
      const res = await fetch(
        `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&bounded=1&viewbox=${vb}&q=${encodeURIComponent(q)}`
      );
      const list = await res.json();
      if (!list.length) {
        showHint('Nichts gefunden im Kartenausschnitt.');
        return;
      }
      const hit = list[0];
      const p = project(parseFloat(hit.lon), parseFloat(hit.lat));
      const pos = new THREE.Vector3(p.x, groundY(p.x, p.z) + 8, p.z);
      const from = camera.position.clone().sub(pos);
      from.y = 0;
      if (from.lengthSq() < 1) from.set(1, 0, 1);
      from.normalize();
      const dist = 260;
      const elv = THREE.MathUtils.degToRad(30);
      const camPos = pos
        .clone()
        .addScaledVector(from, dist * Math.cos(elv))
        .add(new THREE.Vector3(0, dist * Math.sin(elv), 0));
      camPos.y = Math.max(camPos.y, groundY(camPos.x, camPos.z) + 20);
      rig.flyTo(camPos, pos, 2.2);
      showHint(hit.display_name.split(',').slice(0, 2).join(','));
      searchInput.blur();
    } catch {
      showHint('Suche fehlgeschlagen — Nominatim nicht erreichbar.');
    }
  });

  $('hud-stats').textContent =
    `${buildingCount.toLocaleString('de-DE')} Gebäude${lod2 ? ' (amtl. LoD2)' : ''} · ` +
    `${data.roads.length.toLocaleString('de-DE')} Wege · OpenStreetMap`;

  // ---------- cinematic tour ----------
  const tour = new Tour(rig, camera, {
    caption: $('tour-caption'),
    progress: $('tour-progress'),
    onEnd: () => $('tour-btn').classList.remove('on'),
  });
  $('tour-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    e.currentTarget.blur();
    if (tour.active) return; // pointerdown listener already stopped it
    tour.start();
    $('tour-btn').classList.add('on');
  });

  // ---------- minimap & compass ----------
  const minimap = new Minimap($('minimap'), data, bounds, LANDMARKS, landmarkPos);
  minimap.onNavigate = (wx, wz) => {
    const pos = new THREE.Vector3(wx, groundY(wx, wz) + 6, wz);
    const from = camera.position.clone().sub(pos);
    from.y = 0;
    if (from.lengthSq() < 1) from.set(1, 0, 1);
    from.normalize();
    const dist = 420;
    const elv = THREE.MathUtils.degToRad(35);
    const camPos = pos
      .clone()
      .addScaledVector(from, dist * Math.cos(elv))
      .add(new THREE.Vector3(0, dist * Math.sin(elv), 0));
    camPos.y = Math.max(camPos.y, groundY(camPos.x, camPos.z) + 25);
    rig.flyTo(camPos, pos, 1.8);
  };
  const compassRose = $('compass-rose');
  $('compass').addEventListener('click', () => faceNorth(rig, camera));

  // ---------- adaptive resolution ----------
  const adaptive = new AdaptiveResolution(
    renderer,
    composer,
    Math.min(window.devicePixelRatio, isMobile ? 1.5 : 2),
    (scale) => {
      $('set-res-note').textContent =
        scale < 1 ? `Renderauflösung: ${Math.round(scale * 100)} %` : '';
    }
  );
  $('set-adaptive').addEventListener('change', (e) => adaptive.setEnabled(e.target.checked));

  // ---------- photo mode: render at 2x and download ----------
  $('photo-btn').addEventListener('click', async () => {
    const mult = 2;
    const w = window.innerWidth;
    const h = window.innerHeight;
    renderer.setSize(w * mult, h * mult, false);
    composer.setSize(w * mult, h * mult);
    grade.uniforms.uTexel.value.set(1 / (w * mult), 1 / (h * mult));
    composer.render();
    const blob = await new Promise((r) => renderer.domElement.toBlob(r, 'image/png'));
    renderer.setSize(w, h);
    composer.setSize(w, h);
    grade.uniforms.uTexel.value.set(1 / w, 1 / h);
    if (!blob) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `wuerzburg3d_${timeLabel.textContent.replace(':', '-')}.png`;
    a.click();
    URL.revokeObjectURL(a.href);
  });

  // ---------- share link: camera + target + clock in the URL hash ----------
  $('share-btn').addEventListener('click', async () => {
    const c = camera.position;
    const t = rig.orbit.target;
    const f = (v) => Math.round(v * 10) / 10;
    const hash = `#v=${f(c.x)},${f(c.y)},${f(c.z)}|${f(t.x)},${f(t.y)},${f(t.z)}|${slider.value}|${getDayOfYear()}`;
    history.replaceState(null, '', hash);
    try {
      await navigator.clipboard.writeText(location.href);
      showHint('Link zu dieser Ansicht kopiert!');
    } catch {
      showHint(`Link: ${location.href}`);
    }
  });

  // restore a shared view (skips the intro flight)
  let restoredView = false;
  const viewMatch = location.hash.match(/#v=([^|]+)\|([^|]+)\|(\d+)/);
  if (viewMatch) {
    const [cx, cy, cz] = viewMatch[1].split(',').map(Number);
    const [tx, ty, tz] = viewMatch[2].split(',').map(Number);
    if ([cx, cy, cz, tx, ty, tz].every(Number.isFinite)) {
      camera.position.set(cx, cy, cz);
      rig.orbit.target.set(tx, ty, tz);
      camera.lookAt(rig.orbit.target);
      slider.value = viewMatch[3];
      applyClock(Number(viewMatch[3]));
      sim.setClock(Number(viewMatch[3]));
      restoredView = true;
    }
  }

  // ---------- Wikipedia cards ----------
  const wikiCard = $('wiki-card');
  $('wiki-close').addEventListener('click', () => wikiCard.classList.add('hidden'));
  async function openWiki(lm) {
    if (!lm.wiki) return;
    try {
      const res = await fetch(
        `https://de.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(lm.wiki)}`
      );
      if (!res.ok) return;
      const info = await res.json();
      $('wiki-title').textContent = info.title ?? lm.name;
      $('wiki-text').textContent = info.extract ?? lm.desc;
      $('wiki-link').href = info.content_urls?.desktop?.page ?? '#';
      const img = $('wiki-img');
      if (info.thumbnail?.source) {
        img.src = info.thumbnail.source;
        img.style.display = '';
      } else {
        img.style.display = 'none';
      }
      wikiCard.classList.remove('hidden');
    } catch {
      /* offline / blocked — silently skip */
    }
  }

  // ---------- cathedral bells on the real full hour ----------
  const domLm = LANDMARKS.find((l) => l.id === 'dom');
  const dp = project(domLm.lon, domLm.lat);
  const bells = startBells(camera, scene, new THREE.Vector3(dp.x, groundY(dp.x, dp.z) + 60, dp.z));

  window.addEventListener('resize', () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    adaptive.apply();
    gtao?.setSize(w, h);
    bloom.setSize(w, h);
    grade.uniforms.uTexel.value.set(1 / w, 1 / h);
    tilt.uniforms.uTexel.value.set(1 / w, 1 / h);
    labelRenderer.setSize(w, h);
  });

  // ---------- go ----------
  clearInterval(factTimer);
  setProgress(1);
  setStatus('Fertig');
  $('hud').classList.remove('hidden');
  $('loader').classList.add('fade');
  setTimeout(() => $('loader').remove(), 1400);

  // intro flight: vista from the old town across the Main to the fortress
  // (skipped when a shared view was restored from the URL)
  if (!restoredView) {
    const festung = LANDMARKS[0];
    const fp = project(festung.lon, festung.lat);
    const lookAt = new THREE.Vector3(fp.x, groundY(fp.x, fp.z) + 40, fp.z);
    rig.orbit.target.set(0, 0, 0);
    rig.flyTo(new THREE.Vector3(fp.x + 780, lookAt.y + 210, fp.z + 120), lookAt, 4.5);
  }

  // hooks for automated visual tests
  window.__APP_READY = true;
  window.__geo = { project, groundY };
  window.__forest = forest;
  window.__terrain = terrain;
  window.__passes = { gtao, bloom, scene, camera, composer, renderer };
  window.__teleport = (cx, cy, cz, tx, ty, tz) => {
    rig.flight = null;
    camera.position.set(cx, cy, cz);
    rig.orbit.target.set(tx, ty, tz);
    camera.lookAt(rig.orbit.target);
  };
  // instant weather switch (skips the eased transition) for screenshot tests
  window.__weather = (mode) => {
    weather.setMode(mode);
    Object.assign(weather.current, WEATHER_PRESETS[mode]);
    document
      .querySelectorAll('.wx-btn')
      .forEach((b) => b.classList.toggle('on', b.dataset.weather === mode));
  };

  // ---------- live simulation HUD, picking, inspector, follow cam ----------
  const fmtInt = (n) => Math.round(n).toLocaleString('de-DE');
  const fmtDec = (n) => n.toLocaleString('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  // key figures (tool mode) with an optional reference snapshot to compare against
  let kpiNow = null;
  let kpiRef = null;
  let kpiRefLabel = '';
  const KPI = [
    // id, field, format, higher is better
    ['trips', 'tripsPerHour', (v) => fmtInt(v), true],
    ['speed', 'avgSpeed', (v) => fmtDec(v), true],
    ['stand', 'standPerTrip', (v) => `${Math.round(v)} s`, false],
    ['jam', 'jamKm', (v) => fmtDec(v), false],
  ];
  function updateKpis(k) {
    kpiNow = k;
    $('kpi-span').textContent = k.settling ? '· schwingt ein …' : `· letzte ${Math.round(k.span / 60)} min`;
    for (const [id, field, fmt, higherBetter] of KPI) {
      $(`kpi-${id}`).textContent = k.trips || field === 'jamKm' || field === 'tripsPerHour' ? fmt(k[field]) : '–';
      const el = $(`kpi-${id}-d`);
      if (!kpiRef) {
        el.textContent = '';
        continue;
      }
      const a = kpiRef[field];
      const b = k[field];
      const rel = Math.abs(a) > 1e-6 ? (b - a) / Math.abs(a) : b > 1e-6 ? 1 : 0;
      const small = field === 'jamKm' ? Math.abs(b - a) < 0.15 : Math.abs(rel) < 0.03;
      el.textContent = small ? '±0' : `${rel > 0 ? '+' : '−'}${Math.abs(rel * 100).toFixed(0)} %`;
      el.className = small ? 'same' : (rel > 0) === higherBetter ? 'good' : 'bad';
    }
  }
  $('kpi-ref').addEventListener('click', () => {
    if (kpiRef) {
      kpiRef = null;
      $('kpi-ref').textContent = 'Als Referenz merken';
      $('kpi-ref').classList.remove('on');
      $('kpi-ref-note').textContent = '';
    } else if (kpiNow) {
      kpiRef = { ...kpiNow };
      kpiRefLabel = $('sim-clock').textContent;
      $('kpi-ref').textContent = 'Referenz löschen';
      $('kpi-ref').classList.add('on');
      $('kpi-ref-note').textContent = `Vergleich mit dem Stand von ${kpiRefLabel} Uhr — Werte brauchen einige Minuten Simulation, um sich einzuschwingen`;
    }
    if (kpiNow) updateKpis(kpiNow);
  });
  let hudFrame = 0;
  function updateSimHud(f) {
    if (hudFrame++ % 10) return;
    $('st-cars').textContent = fmtInt(f.stats.vehicles);
    $('st-speed').textContent = f.stats.avgSpeed.toFixed(0);
    $('st-wait').textContent = fmtInt(f.stats.waiting);
    $('st-trams').textContent = f.stats.trams !== undefined ? fmtInt(f.stats.trams) : '–';
    $('st-buses').textContent = fmtInt(f.stats.buses ?? 0);
    $('st-peds').textContent = f.stats.peds !== undefined ? fmtInt(f.stats.peds) : '–';
    const h = Math.floor(f.minutes / 60);
    const m = Math.floor(f.minutes % 60);
    $('sim-clock').textContent = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  const inspectCard = $('inspect-card');
  let inspected = null; // { kind, id }
  let following = false;
  let followPos = null;
  const closeInspect = () => {
    inspected = null;
    following = false;
    followPos = null;
    $('ins-follow').classList.remove('on');
    inspectCard.classList.add('hidden');
    routeLine.set(null);
  };
  $('inspect-close').addEventListener('click', closeInspect);
  $('ins-follow').addEventListener('click', () => {
    following = !following;
    followPos = null;
    $('ins-follow').classList.toggle('on', following);
    if (following && rig.mode !== 'orbit') rig.setMode('orbit');
  });
  const fmtDur = (s) => (s < 60 ? `${Math.round(s)} s` : `${Math.floor(s / 60)} min ${String(Math.round(s % 60)).padStart(2, '0')} s`);
  async function refreshInspect() {
    if (!inspected) return;
    const info = await sim.inspect(inspected.kind, inspected.id);
    if (!inspected) return;
    if (!info) {
      $('ins-status').textContent = 'hat das Ziel erreicht';
      routeLine.set(null);
      following = false;
      $('ins-follow').classList.remove('on');
      return;
    }
    const isLink = info.kind === 'link';
    $('ins-kind').textContent = isLink
      ? 'Straßenabschnitt'
      : info.kind === 'car' ? (info.type === 'Bus' ? 'Linienbus' : 'Fahrzeug') : info.kind === 'tram' ? 'Straßenbahn' : 'Passant';
    const isSignal = info.kind === 'signal';
    if (isSignal) $('ins-kind').textContent = 'Ampelsteuerung';
    $('ins-follow').classList.toggle('hidden', isLink || isSignal);
    $('ins-close').classList.toggle('hidden', !isLink);
    renderSignalControls(isSignal ? info : null);
    if (isLink) {
      $('ins-close').querySelector('span').textContent = info.closed ? 'Sperrung aufheben' : 'Für Autos sperren';
      $('ins-close').classList.toggle('on', info.closed);
      closeTarget = info;
    }
    $('ins-title').textContent = info.title ?? info.type;
    $('ins-status').textContent = info.status;
    const rows = info.rows ?? [
      ['Tempo', `${Math.round(info.speed)} km/h (erlaubt ${Math.round(info.limit)})`],
      ['Straße', info.street ?? '—'],
      [info.type === 'Bus' ? 'Linie' : 'Ziel', info.dest],
      ...(info.nextStop ? [['Nächster Halt', info.nextStop]] : []),
      ['Unterwegs', fmtDur(info.age)],
      ['Strecke', `${(info.dist / 1000).toFixed(2)} km`],
    ];
    const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
    $('ins-rows').innerHTML = rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd title="${esc(v)}">${esc(v)}</dd>`).join('');
    routeLine.set(info.route);
  }
  setInterval(refreshInspect, 1000);

  // signal controllers (tool mode): phases with their max green, mode switch
  function renderSignalControls(info) {
    const box = $('ins-extra');
    if (!info) {
      box.innerHTML = '';
      return;
    }
    const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
    box.innerHTML =
      `<div class="sig-phases">${info.phases
        .map(
          (p, i) => `<div class="sig-phase${p.active ? ' active' : ''}">
            <strong title="${esc(p.label)}">${i + 1} · ${esc(p.label)}</strong>
            <small>${p.cars ? `${p.waiting} wartend` : 'auf Anforderung'}</small>
            <div class="sig-step">${
              p.cars
                ? `<button data-phase="${i}" data-d="-5" title="Maximalgrün kürzer">−</button><span>${p.maxGreen} s</span><button data-phase="${i}" data-d="5" title="Maximalgrün länger">+</button>`
                : '<span>12 s</span>'
            }</div>
          </div>`
        )
        .join('')}</div>
      <button class="sig-mode${info.fixed ? ' on' : ''}" id="sig-mode">${info.fixed ? 'Festzeit aktiv · auf verkehrsabhängig umstellen' : 'Auf Festzeit umstellen'}</button>`;
    box.querySelectorAll('.sig-step button').forEach((b) =>
      b.addEventListener('click', () => {
        const p = Number(b.dataset.phase);
        sim.setSignal(info.id, { phase: p, maxGreen: info.phases[p].maxGreen + Number(b.dataset.d) });
        setTimeout(refreshInspect, 120);
      })
    );
    $('sig-mode').addEventListener('click', () => {
      sim.setSignal(info.id, { fixed: !info.fixed });
      setTimeout(refreshInspect, 120);
    });
  }

  // road closures (tool mode): the inspector card of a street segment
  let closeTarget = null;
  const closedLinks = new Set();
  $('ins-close').addEventListener('click', () => {
    if (!closeTarget) return;
    const on = !closeTarget.closed;
    sim.setClosure(closeTarget.link, on);
    if (on) closedLinks.add(closeTarget.link);
    else closedLinks.delete(closeTarget.link);
    trafficMap.setClosedLinks(closedLinks);
    setTimeout(refreshInspect, 250);
  });
  /** where a view ray meets the terrain (ray march + bisection on the heightfield) */
  function groundHit(ray) {
    const o = ray.origin;
    const d = ray.direction;
    const above = (t) => o.y + d.y * t - groundY(o.x + d.x * t, o.z + d.z * t);
    let prev = 0;
    for (let t = 4; t < 8000; t += Math.max(4, t * 0.02)) {
      if (above(t) < 0) {
        let lo = prev;
        let hi = t;
        for (let k = 0; k < 24; k++) {
          const mid = (lo + hi) / 2;
          if (above(mid) < 0) hi = mid;
          else lo = mid;
        }
        return { x: o.x + d.x * hi, z: o.z + d.z * hi, t: hi };
      }
      prev = t;
    }
    return null;
  }

  const raycaster = new THREE.Raycaster();
  raycaster.layers.enableAll();
  const ndc = new THREE.Vector2();
  let downAt = null;
  renderer.domElement.addEventListener('pointerdown', (e) => (downAt = { x: e.clientX, y: e.clientY }));
  renderer.domElement.addEventListener('pointerup', (e) => {
    if (!downAt || rig.mode !== 'orbit') return;
    const moved = Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y);
    downAt = null;
    if (moved > 5) return;
    ndc.set((e.clientX / window.innerWidth) * 2 - 1, -(e.clientY / window.innerHeight) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    for (const m of vehicles.meshes) m.boundingSphere = null;
    const carHit = vehicles.pick(raycaster);
    const tramHit = tramView.pick(raycaster);
    const pedHit = pedView.pick(raycaster);
    const cands = [
      carHit && { ...carHit, kind: 'car' },
      tramHit && { ...tramHit, kind: 'tram' },
      pedHit && { ...pedHit, kind: 'ped' },
    ].filter(Boolean);
    if (!cands.length && trafficOn) {
      // traffic map: a signalized junction near the cursor, else the street segment
      const g = groundHit(raycaster.ray);
      if (g) {
        let si = -1;
        let best = Math.max(14, g.t * 0.012);
        roadNet.signals.forEach((s, i) => {
          const d = Math.hypot(s.x - g.x, s.z - g.z);
          if (d < best) {
            best = d;
            si = i;
          }
        });
        if (si >= 0) cands.push({ kind: 'signal', id: si, distance: g.t });
        else {
          const dl = trafficMap.pickAt(g.x, g.z, Math.max(8, g.t * 0.012));
          if (dl >= 0) cands.push({ kind: 'link', id: dl, distance: g.t });
        }
      }
    }
    if (!cands.length) return;
    cands.sort((a, b) => a.distance - b.distance);
    const hit = cands[0];
    inspected = { kind: hit.kind, id: hit.id };
    following = false;
    $('ins-follow').classList.remove('on');
    wikiCard.classList.add('hidden');
    inspectCard.classList.remove('hidden');
    refreshInspect();
  });

  // follow cam: the orbit target rides along, the user can still orbit/zoom
  function followTick() {
    if (!following || !inspected) return;
    const p = (inspected.kind === 'tram' ? tramView : inspected.kind === 'ped' ? pedView : vehicles).byId.get(inspected.id);
    if (!p) return;
    const target = new THREE.Vector3(p.x, p.y + 1.2, p.z);
    if (!followPos) {
      followPos = target.clone();
      const back = new THREE.Vector3(-Math.sin(p.yaw), 0, -Math.cos(p.yaw));
      rig.flight = null;
      const far = inspected.kind === 'tram' ? 34 : inspected.kind === 'ped' ? 7 : 16;
      camera.position.copy(target).addScaledVector(back, far).add(new THREE.Vector3(0, far * 0.45, 0));
      rig.orbit.target.copy(target);
      return;
    }
    const delta = target.clone().sub(followPos);
    followPos.copy(target);
    camera.position.add(delta);
    rig.orbit.target.add(delta);
  }

  // test hooks for the simulation
  window.__sim = { client: sim, vehicles, trams: tramView, peds: pedView, tramNet, pedNet, busNet, net: roadNet, traffic: (on) => setTraffic(on), inspect: (id, kind = 'car') => { inspected = { kind, id }; inspectCard.classList.remove('hidden'); refreshInspect(); }, follow: (on) => { following = on; followPos = null; } };

  // ---------- drive mode: your own car in the living city ----------
  // own model with separate wheels if built (tools/blender/build_assets.py --only player_body,player_wheel)
  const playerModel = await playerModelPromise;
  const ownCar = !!(playerModel?.player_body && playerModel?.player_wheel);
  const player = new PlayerCar(
    scene,
    ownCar ? playerModel.player_body : vehicles.meshes[vehicles.models ? 1 : 0].geometry,
    vehicles.material,
    driveWorld,
    (x, z) => rig.isBlocked(x, z) && !driveWorld.inPassage(x, z),
    ownCar ? playerModel.player_wheel : null
  );
  const builtUp = builtUpField(data.buildings);
  player.meadow = (x, z) => builtUp(x, z) < 0.08;
  const carAudio = new CarAudio();
  const jobs = new Jobs(
    scene,
    LANDMARKS.map((lm) => {
      const p = project(lm.lon, lm.lat);
      const l = driveWorld.nearestLane(p.x, p.z, 260);
      return l && { name: lm.name, x: l.x, y: l.y, z: l.z };
    }).filter(Boolean)
  );
  const fmtEuro = (n) => `${n.toLocaleString('de-DE')} €`;
  const fmtClock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  let toastTimer = 0;
  const toast = (html, ms = 3200) => {
    const el = $('drive-toast');
    el.innerHTML = html;
    el.classList.remove('hidden', 'fade');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.add('fade');
      toastTimer = setTimeout(() => el.classList.add('hidden'), 450);
    }, ms);
  };
  jobs.onDone = ({ name, pay, bonus }) => {
    carAudio.chime();
    toast(`Abgeliefert: ${name} · <b>+${fmtEuro(pay)}</b>${bonus ? ' (inkl. Tempo-Bonus)' : ''}`);
  };
  let lastCrash = 0;
  player.onCrash = (impact) => {
    const now = performance.now();
    if (now - lastCrash < 220) return;
    lastCrash = now;
    carAudio.crash(impact);
    player.shake = Math.min(1, impact / 9);
  };
  const placeCarNear = (x, z, radius = 400) => {
    const l = driveWorld.nearestLane(x, z, radius);
    if (!l) return false;
    player.place(l.x, l.z, l.yaw);
    return true;
  };
  player.onSplash = (sunk) => {
    if (!sunk) return carAudio.splash();
    placeCarNear(player.pos.x, player.pos.z, 900);
    if (rig.mode === 'drive') toast('Der Main ist kein Parkplatz — zurück auf die Straße.');
  };

  const enterDrive = (ref) => {
    if (tour.active) tour.stop();
    const far = !player.exists || Math.hypot(player.pos.x - ref.x, player.pos.z - ref.z) > 45;
    if (far && !placeCarNear(ref.x, ref.z)) {
      showHint('Hier ist keine Straße in der Nähe — erst in die Stadt schwenken.');
      return;
    }
    closeInspect();
    if (sim.paused || sim.timeScale !== 1) setSpeed(1);
    carAudio.start();
    player.camSnap = true;
    player.camYaw = player.yaw;
    rig.setMode('drive');
  };
  const exitCar = () => {
    const p = player.pos;
    const fx = Math.sin(player.yaw);
    const fz = Math.cos(player.yaw);
    // driver's door first, the other side if a wall is in the way
    let x = p.x;
    let z = p.z;
    for (const side of [1, -1]) {
      x = p.x + fz * 2.1 * side;
      z = p.z - fx * 2.1 * side;
      if (!rig.isBlocked(x, z)) break;
    }
    const y = driveWorld.surfaceY(x, z, p.y) + 1.3;
    camera.position.set(x, y, z);
    camera.lookAt(x + fx * 10, y, z + fz * 10);
    rig.setMode('walk');
  };
  const prevModeChange = rig.onModeChange;
  rig.onModeChange = (mode) => {
    prevModeChange(mode);
    const driving = mode === 'drive';
    $('hud').classList.toggle('driving', driving);
    $('help-drive').classList.toggle('hidden', !driving);
    $('drive-hud').classList.toggle('hidden', !driving);
    $('drive-btn').classList.toggle('on', driving);
    if (!driving) {
      $('drive-job').classList.add('hidden');
      carAudio.horn(false);
    }
    jobs.setVisible(driving);
  };
  if (isMobile) $('drive-btn').classList.add('hidden'); // needs a keyboard or gamepad
  $('drive-btn').addEventListener('click', (e) => {
    e.currentTarget.blur();
    if (rig.mode === 'drive') rig.setMode('orbit');
    else enterDrive(rig.mode === 'orbit' ? rig.orbit.target : camera.position);
  });
  window.addEventListener('keydown', (e) => {
    if (/INPUT|TEXTAREA/.test(e.target.tagName)) return;
    const driving = rig.mode === 'drive';
    if (driving && (e.code === 'Space' || e.code.startsWith('Arrow'))) e.preventDefault();
    if (e.repeat) return;
    if (e.code === 'KeyE') {
      if (driving) exitCar();
      else if (rig.mode === 'orbit' && !rig.flight) enterDrive(rig.orbit.target);
      else if (rig.mode === 'walk') enterDrive(camera.position);
    } else if (driving) {
      if (e.code === 'KeyC') player.nextCamera();
      else if (e.code === 'KeyR') placeCarNear(player.pos.x, player.pos.z, 900);
      else if (e.code === 'KeyH') carAudio.horn(true);
      else if (e.code === 'KeyM') {
        carAudio.setMuted(!carAudio.muted);
        toast(carAudio.muted ? 'Ton aus' : 'Ton an', 1200);
      } else if (e.code === 'Escape') rig.setMode('orbit');
    }
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'KeyH') carAudio.horn(false);
  });
  renderer.domElement.addEventListener('pointermove', (e) => {
    if (rig.mode === 'drive' && e.buttons) player.look(e.movementX, e.movementY);
  });

  const PARKED = { throttle: 0, brake: 0, steer: 0, handbrake: true };
  const driveInput = { throttle: 0, brake: 0, steer: 0, handbrake: false };
  const readDriveInput = () => {
    const K = rig.keys;
    const on = (a, b) => (K.has(a) || K.has(b) ? 1 : 0);
    driveInput.throttle = on('KeyW', 'ArrowUp');
    driveInput.brake = on('KeyS', 'ArrowDown');
    driveInput.steer = on('KeyA', 'ArrowLeft') - on('KeyD', 'ArrowRight');
    driveInput.handbrake = K.has('Space');
    // gamepad: left stick steers, triggers accelerate and brake, A = handbrake
    const pad = navigator.getGamepads?.().find((g) => g && g.connected && g.mapping === 'standard');
    if (pad) {
      const sx = pad.axes[0] ?? 0;
      if (Math.abs(sx) > 0.12) driveInput.steer = -Math.sign(sx) * Math.min(1, (Math.abs(sx) - 0.12) / 0.8);
      driveInput.throttle = Math.max(driveInput.throttle, pad.buttons[7]?.value ?? 0);
      driveInput.brake = Math.max(driveInput.brake, pad.buttons[6]?.value ?? 0);
      if (pad.buttons[0]?.pressed) driveInput.handbrake = true;
    }
    return driveInput;
  };
  const carObstacles = [];
  const hudCache = {};
  const setText = (id, v) => {
    if (hudCache[id] === v) return;
    hudCache[id] = v;
    $(id).textContent = v;
  };
  let playerSync = 0;
  function driveTick(dt) {
    if (!player.exists) return;
    const driving = rig.mode === 'drive';
    // traffic around the car as capsules (cars from the last frame, tram sections)
    carObstacles.length = 0;
    if (driving || player.speed > 0.2) {
      const px = player.pos.x;
      const pz = player.pos.z;
      for (const o of vehicles.byId.values()) {
        if (Math.abs(o.x - px) > 30 || Math.abs(o.z - pz) > 30) continue;
        const T = o.type === 3 ? [12, 2.55] : o.type === 2 ? [9, 2.45] : o.type === 1 ? [5.4, 2] : [4.5, 1.8];
        carObstacles.push({ x: o.x, z: o.z, yaw: o.yaw, hl: (T[0] - T[1]) / 2, r: T[1] / 2 });
      }
      const tr = sim.frame?.trams;
      if (tr) {
        for (let i = 0; i < tr.count; i++) {
          for (let part = 0; part < 3; part++) {
            const o = i * 21 + part * 6;
            if (Math.abs(tr.buf[o] - px) > 40 || Math.abs(tr.buf[o + 2] - pz) > 40) continue;
            carObstacles.push({ x: tr.buf[o], z: tr.buf[o + 2], yaw: tr.buf[o + 3], hl: 4.4, r: 1.25 });
          }
        }
      }
    }
    if (driving || player.speed > 0.2) {
      forest?.trunksNear(player.pos.x, player.pos.z, carObstacles);
      obstacles.near(player.pos.x, player.pos.z, carObstacles);
    }
    const wx = weather.current;
    const grip = Math.max(0.42, 1 - 0.28 * Math.min(1, wx.wetness) - 0.5 * Math.min(1, wx.snow));
    player.update(dt, driving ? readDriveInput() : PARKED, carObstacles, grip);
    player.setNight(lightUniforms.uNight.value);
    // the traffic sees the car (moving or parked)
    if (playerSync++ % 2 === 0) {
      sim.setPlayer({ x: player.pos.x, z: player.pos.z, yaw: player.yaw, v: player.vl, len: CAR_LEN, width: CAR_WID });
    }
    carAudio.update(dt, {
      active: driving,
      speed: player.speed,
      vl: player.vl,
      throttle: driving ? driveInput.throttle : 0,
      slip: player.slip,
      airborne: player.airborne > 0,
    });
    minimap.markers = [];
    if (!driving) {
      minimap.markers.push({ x: player.pos.x, z: player.pos.z, color: '#e8563a' });
      return;
    }
    player.updateCamera(dt, camera);
    rig.orbit.target.copy(player.pos);

    // ---- HUD ----
    const kmh = Math.round(player.speed * 3.6);
    setText('drive-speed', String(kmh));
    setText('drive-gear', player.vl < -0.4 ? 'R' : kmh < 1 ? 'N' : String(gearFor(player.vl)));
    const near = player.near;
    const limit = near ? Math.round((near.speed * 3.6) / 10) * 10 : 0;
    if (near) {
      setText('drive-street-name', near.name ?? 'Straße ohne Namen');
      setText('drive-limit', String(limit));
    }
    const over = !!near && kmh > limit + 6;
    if (hudCache.over !== over) {
      hudCache.over = over;
      $('drive-limit').classList.toggle('over', over);
      $('speedo-fill').classList.toggle('over', over);
    }
    $('speedo-fill').style.strokeDashoffset = String(100 - Math.min(100, kmh / 1.8));
    setText('drive-cash', `${fmtEuro(jobs.cash)} · ${jobs.done} ${jobs.done === 1 ? 'Fahrt' : 'Fahrten'}`);
    const job = jobs.update(dt, player, clock.elapsedTime);
    if (hudCache.job !== !!job) {
      hudCache.job = !!job;
      $('drive-job').classList.toggle('hidden', !job);
    }
    if (job) {
      setText('job-name', job.name);
      setText('job-pay', fmtEuro(job.pay));
      setText('job-dist', job.dist >= 1000 ? `${(job.dist / 1000).toLocaleString('de-DE', { maximumFractionDigits: 1 })} km` : `${Math.round(job.dist / 10) * 10} m`);
      const left = job.par - job.time;
      setText('job-time', left > 0 ? `Bonus noch ${fmtClock(left)}` : `unterwegs ${fmtClock(job.time)}`);
      $('job-arrow').style.transform = `rotate(${(-job.bearing).toFixed(2)}rad)`;
      minimap.markers.push({ x: jobs.job.spot.x, z: jobs.job.spot.z, color: '#ffb46b', ring: true });
    }
  }
  window.__drive = { player, world: driveWorld, jobs, enter: enterDrive, exit: exitCar, input: driveInput, audio: carAudio };

  // ---------- loop ----------
  renderer.domElement.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    showError(new Error('WebGL-Kontext verloren — GPU überlastet oder Treiberproblem. Seite neu laden.'));
  });
  const clock = new THREE.Clock();
  const tmpV = new THREE.Vector3();
  let loopErrorShown = false;
  renderer.setAnimationLoop(() => {
    try {
      tick();
    } catch (err) {
      if (!loopErrorShown) {
        loopErrorShown = true;
        console.error(err);
        showError(err);
      }
    }
  });
  let frame = 0;
  let lastAzimuth = 1e9;
  const view = new ViewCull();
  function tick() {
    const dt = Math.min(clock.getDelta(), 0.1);
    frame++;
    rig.update(dt);
    driveTick(dt);
    tour.update(dt);
    camera.updateMatrixWorld();
    view.update(camera);
    atmosphere.track(camera);
    atmosphere.updateEnvironment();
    // ---- simulation ----
    sim.tick(dt);
    const simFrame = sim.takeFrame();
    if (simFrame) {
      vehicles.update(simFrame, camera.position, view);
      vehicleGlow.update(simFrame);
      signalView.update(simFrame.signals);
      tramView.update(simFrame.trams);
      pedView.update(simFrame.peds, view);
      if (simFrame.cong) trafficMap.update(simFrame.cong);
      if (simFrame.kpi && hudFrame % 10 === 0) updateKpis(simFrame.kpi);
      updateSimHud(simFrame);
      if (!dragging && Math.abs(simFrame.minutes - lastClock) > 0.04) {
        lastClock = simFrame.minutes;
        applyClock(simFrame.minutes);
        slider.value = String(Math.round(simFrame.minutes));
      }
    }
    grade.uniforms.uNight.value = THREE.MathUtils.smoothstep(atmosphere.time, 0.25, 0.75);
    lightUniforms.uNight.value = THREE.MathUtils.smoothstep(atmosphere.time, 0.3, 0.62);
    lampUniforms.uLampNight.value = THREE.MathUtils.smoothstep(atmosphere.time, 0.36, 0.7);
    lightUniforms.uBlink.value = performance.now() % 760 < 400 ? 1 : 0;
    followTick();
    treeUniforms.uTime.value = clock.elapsedTime;
    updateSeason(getDayOfYear(), weatherUniforms.u_snow.value);
    terrain.update(camera.position);
    forest?.update(camera, view);
    lamps.update(camera.position);
    parked?.update(camera.position);
    bells.update();
    waterUniforms.u_time.value += dt;

    // weather, birds, sound, dynamic resolution
    weather.update(dt, camera.position, clock.elapsedTime);
    waterUniforms.u_rain.value = Math.min(1, weather.current.rain);
    const dayness = 1 - atmosphere.time;
    birds.update(clock.elapsedTime, birdsEnabled ? dayness * (1 - weather.current.rain * 0.8) : 0);
    ambience.update(dt, {
      dayness,
      rain: Math.min(1, weather.current.rain),
      camY: camera.position.y,
    });
    adaptive.update(dt);

    // tilt-shift ease-in/out
    const ta = tilt.uniforms.uAmount.value;
    if (Math.abs(ta - tiltTarget) > 0.001) {
      tilt.uniforms.uAmount.value = ta + (tiltTarget - ta) * (1 - Math.exp(-dt * 5));
    }

    // compass + minimap at reduced rate
    const az = cameraAzimuthDeg(camera, rig.orbit.target);
    if (Math.abs(az - lastAzimuth) > 0.4) {
      lastAzimuth = az;
      compassRose.style.transform = `rotate(${-az}deg)`;
    }
    if (frame % 6 === 0) minimap.update(camera, rig.orbit.target);

    // distance-based label fading
    if (labelsEnabled) {
      for (const { obj, el } of labelObjects) {
        const d = tmpV.copy(obj.position).distanceTo(camera.position);
        // on foot, distant labels would stack mid-screen — fade them early
        const range = rig.mode === 'walk' || rig.mode === 'drive' ? 420 : 2200;
        const o = THREE.MathUtils.clamp(1.6 - d / range, 0, 1);
        el.style.opacity = o.toFixed(2);
        el.style.pointerEvents = o > 0.08 ? 'auto' : 'none';
      }
    }

    composer.render();
    if (routeLine.mesh.visible) {
      renderer.autoClear = false;
      renderer.clearDepth();
      renderer.render(overlayScene, camera);
      renderer.autoClear = true;
    }
    labelRenderer.render(scene, camera);
  }
}

function showError(err) {
  $('loader')?.classList.add('fade');
  $('error').classList.remove('hidden');
  $('error-msg').textContent = `${err.message}`;
  $('retry').addEventListener('click', () => location.reload());
}

boot().catch((err) => {
  console.error(err);
  showError(
    new Error(`${err.message}. Die Karte benötigt eine Internetverbindung zu OpenStreetMap (Overpass API).`)
  );
});
