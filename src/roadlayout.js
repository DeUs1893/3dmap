// Shared road semantics for rendering and simulation: carriageway width,
// lane counts per direction, speed limits and one-way rules from OSM tags.
// Both the asphalt ribbons (roads.js) and the traffic simulation (sim/)
// derive their geometry from here, so cars drive exactly on the drawn lanes.

export const ROAD_CLASSES = {
  motorway: { width: 11, rank: 0 },
  trunk: { width: 11, rank: 0 },
  motorway_link: { width: 6, rank: 1 },
  trunk_link: { width: 6, rank: 1 },
  primary: { width: 9.5, rank: 1 },
  primary_link: { width: 6, rank: 1 },
  secondary: { width: 8, rank: 1 },
  secondary_link: { width: 6, rank: 2 },
  tertiary: { width: 7, rank: 2 },
  tertiary_link: { width: 5.5, rank: 2 },
  unclassified: { width: 5.5, rank: 3 },
  residential: { width: 5.5, rank: 3 },
  living_street: { width: 5, rank: 3 },
  busway: { width: 6, rank: 3 },
  pedestrian: { width: 4.5, rank: 4 },
  service: { width: 3.5, rank: 5 },
  track: { width: 2.5, rank: 6 },
  cycleway: { width: 2, rank: 6 },
  footway: { width: 2, rank: 6 },
  path: { width: 1.6, rank: 6 },
  steps: { width: 2, rank: 6 },
};

const CAR_HIGHWAYS = new Set([
  'motorway', 'trunk', 'motorway_link', 'trunk_link', 'primary', 'primary_link',
  'secondary', 'secondary_link', 'tertiary', 'tertiary_link', 'unclassified',
  'residential', 'living_street', 'service',
]);
const NO = new Set(['no', 'private', 'agricultural', 'forestry', 'delivery', 'emergency', 'customers']);

/** Can regular cars drive here? (pedestrian zones, busways, private roads → no) */
export function isCarRoad(tags) {
  const hw = tags.highway;
  if (!CAR_HIGHWAYS.has(hw)) return false;
  if (hw === 'service' && /^(driveway|emergency_access|drive-through)$/.test(tags.service ?? '')) return false;
  const a = tags.motorcar ?? tags.motor_vehicle ?? tags.vehicle ?? tags.access;
  if (a && NO.has(a)) return false;
  if (tags.area === 'yes') return false;
  return true;
}

/** Walkable for pedestrians (sidewalks are implied along urban car roads). */
export function isFootRoad(tags) {
  const hw = tags.highway;
  if (!ROAD_CLASSES[hw]) return false;
  if (/^(motorway|trunk|motorway_link|trunk_link)$/.test(hw)) return tags.sidewalk && tags.sidewalk !== 'no';
  if (tags.foot === 'no' || tags.access === 'private' && !tags.foot) return false;
  if (tags.area === 'yes') return false;
  return hw !== 'track' && hw !== 'busway';
}

/** 1 = one-way along the way, -1 = against it, 0 = both directions */
export function onewayOf(tags) {
  const o = tags.oneway;
  if (o === '-1' || o === 'reverse') return -1;
  if (o === 'yes' || o === 'true' || o === '1') return 1;
  if (o === 'no') return 0;
  if (tags.junction === 'roundabout' || tags.junction === 'circular') return 1;
  if (tags.highway === 'motorway' || tags.highway === 'motorway_link') return 1;
  return 0;
}

const DEFAULT_SPEED_KMH = {
  motorway: 100, trunk: 70, motorway_link: 60, trunk_link: 50,
  primary: 50, primary_link: 40, secondary: 50, secondary_link: 40,
  tertiary: 50, tertiary_link: 40, unclassified: 40, residential: 30,
  living_street: 7, service: 20, busway: 40,
};

function parseSpeed(v) {
  if (!v) return null;
  if (/walk/.test(v)) return 7;
  if (/zone:?30|zone30/i.test(v)) return 30;
  if (/zone:?20/i.test(v)) return 20;
  if (/urban/i.test(v)) return 50;
  if (/rural/i.test(v)) return 100;
  const m = String(v).match(/\d+(\.\d+)?/);
  if (!m) return null;
  const n = parseFloat(m[0]);
  return /mph/.test(v) ? n * 1.609 : n;
}

/** speed limit in m/s for a direction (+1 forward / -1 backward) */
export function speedLimit(tags, dir = 1) {
  const kmh =
    parseSpeed(dir > 0 ? tags['maxspeed:forward'] : tags['maxspeed:backward']) ??
    parseSpeed(tags.maxspeed) ??
    DEFAULT_SPEED_KMH[tags.highway] ??
    30;
  return kmh / 3.6;
}

/** OSM turn:lanes ("left|through;right") → array indexed from the RIGHTMOST lane */
function parseTurnLanes(v, n) {
  if (!v) return null;
  const parts = v.split('|');
  if (parts.length !== n) return null;
  return parts.reverse().map((p) => {
    const set = new Set();
    for (const t of p.split(';')) {
      if (/left/.test(t)) set.add('L');
      if (/right/.test(t)) set.add('R');
      if (/through|none|^$/.test(t)) set.add('S');
      if (/reverse/.test(t)) set.add('U');
    }
    if (!set.size) set.add('S');
    return set;
  });
}

/**
 * Carriageway layout: total width, lanes per direction and lane width.
 * Lane offsets (to the right of the centerline, per travel direction) follow
 * from offsetRight(i) = ((lanesF + lanesB) / 2 - i - 0.5) * laneWidth with
 * i = 0 being the rightmost (curb) lane.
 */
export function roadLayout(tags) {
  const cls = ROAD_CLASSES[tags.highway] ?? ROAD_CLASSES.service;
  const oneway = onewayOf(tags);
  const lanesTag = parseInt(tags.lanes, 10);
  let lanesF;
  let lanesB;
  if (oneway !== 0) {
    const n = Number.isFinite(lanesTag) && lanesTag > 0 ? lanesTag : 1;
    lanesF = oneway > 0 ? n : 0;
    lanesB = oneway > 0 ? 0 : n;
  } else {
    const f = parseInt(tags['lanes:forward'], 10);
    const b = parseInt(tags['lanes:backward'], 10);
    const half = Number.isFinite(lanesTag) && lanesTag >= 2 ? Math.floor(lanesTag / 2) : 1;
    lanesF = Number.isFinite(f) && f > 0 ? f : half;
    lanesB = Number.isFinite(b) && b > 0 ? b : half;
  }
  const total = Math.max(1, lanesF + lanesB);
  // tagged lane counts define the carriageway; untagged keeps the class width
  const width = Number.isFinite(lanesTag) && lanesTag > 0
    ? Math.max(cls.width * 0.8, total * 3.2 + 0.6)
    : cls.width;
  const laneWidth = Math.min(3.6, Math.max(2.4, (width - 0.4) / total));
  return {
    width,
    rank: cls.rank,
    oneway,
    lanesF,
    lanesB,
    laneWidth,
    turnF: parseTurnLanes(tags['turn:lanes:forward'] ?? (oneway > 0 ? tags['turn:lanes'] : null), lanesF),
    turnB: parseTurnLanes(tags['turn:lanes:backward'] ?? (oneway < 0 ? tags['turn:lanes'] : null), lanesB),
  };
}

/** lateral offset (m, to the right of travel) of lane i (0 = rightmost) */
export function laneOffset(layout, i) {
  return ((layout.lanesF + layout.lanesB) / 2 - i - 0.5) * layout.laneWidth;
}

// ---- how streets sit on the ground (groundfield.js levels the terrain for them) ----
export const ROAD_LIFT = 0.07; // carriageway above the ground (paths a little less, see ribbonLift in roads.js)
export const RAIL_LIFT = ROAD_LIFT + 0.035; // tracks: just above every carriageway they cross
export const CURB_H = 0.14; // sidewalk top above the road surface

/** sidewalk width in meters by road rank */
export const SIDEWALK_WIDTH = (rank) => (rank <= 1 ? 3.0 : rank === 2 ? 2.6 : 2.2);

const SIDEWALK_ROADS = /^(primary|secondary|tertiary|unclassified|residential|primary_link|secondary_link|tertiary_link)$/;
/** can this street carry raised sidewalks at all? */
export const hasSidewalk = (tags) => SIDEWALK_ROADS.test(tags?.highway ?? '');
