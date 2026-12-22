// Solar position (NOAA low-precision formulas, good to ~0.1°)
// Returns azimuth in degrees from north (clockwise) and elevation in degrees.
export function sunPosition(date, latDeg, lonDeg) {
  const rad = Math.PI / 180;
  const d = (date.getTime() - Date.UTC(2000, 0, 1, 12)) / 86400000; // days since J2000

  const L = (280.46 + 0.9856474 * d) % 360; // mean longitude
  const g = (357.528 + 0.9856003 * d) * rad; // mean anomaly
  const lambda = (L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad; // ecliptic longitude
  const eps = (23.439 - 0.0000004 * d) * rad; // obliquity

  const ra = Math.atan2(Math.cos(eps) * Math.sin(lambda), Math.cos(lambda)); // right ascension
  const dec = Math.asin(Math.sin(eps) * Math.sin(lambda)); // declination

  // local sidereal time → hour angle
  const gmst = (18.697374558 + 24.06570982441908 * d) % 24;
  const lst = (gmst * 15 + lonDeg) * rad;
  let H = lst - ra;
  // normalize to [-PI, PI]
  H = ((H + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;

  const lat = latDeg * rad;
  const elevation = Math.asin(
    Math.sin(lat) * Math.sin(dec) + Math.cos(lat) * Math.cos(dec) * Math.cos(H)
  );
  // azimuth measured from south, westward positive → convert to from-north clockwise
  const azSouth = Math.atan2(
    Math.sin(H),
    Math.cos(H) * Math.sin(lat) - Math.tan(dec) * Math.cos(lat)
  );
  const azimuth = ((azSouth / rad + 180) % 360 + 360) % 360;

  return { azimuth, elevation: elevation / rad };
}

// The map shows a day of the year the viewer picks, not today: in December the
// noon sun over Würzburg stands at 17°, which left the city in dusk light.
const YEAR = 2026;
export const DEFAULT_DAY = 172; // 21 June
let dayOfYear = DEFAULT_DAY;

/** @param {number} day 1 … 365 */
export function setDayOfYear(day) {
  dayOfYear = Math.min(365, Math.max(1, Math.round(day)));
}

export function getDayOfYear() {
  return dayOfYear;
}

/** e.g. "21. Juni" */
export function dayLabel(day = dayOfYear) {
  return new Date(Date.UTC(YEAR, 0, day)).toLocaleDateString('de-DE', { day: 'numeric', month: 'long', timeZone: 'UTC' });
}

// EU rule: summer time from the last Sunday of March to the last Sunday of October
function lastSunday(month) {
  const d = new Date(Date.UTC(YEAR, month + 1, 0));
  return Date.UTC(YEAR, month, d.getUTCDate() - d.getUTCDay());
}
const DST_START = lastSunday(2);
const DST_END = lastSunday(9);

// Date object for "N minutes after midnight in Würzburg on the chosen day",
// independent of the viewer's own time zone
export function dateAtMinutes(minutes) {
  const midnight = Date.UTC(YEAR, 0, dayOfYear);
  const offset = midnight >= DST_START && midnight < DST_END ? 120 : 60;
  return new Date(midnight + (Math.round(minutes) - offset) * 60000);
}

// A pleasant start: the morning sun lights the fortress and the river front,
// where the intro flight looks, and the rush hour is on
export function findStartMinutes(latDeg, lonDeg) {
  let best = { m: 600, elevation: -90 };
  for (let m = 6 * 60; m < 13 * 60; m += 5) {
    const { elevation } = sunPosition(dateAtMinutes(m), latDeg, lonDeg);
    if (elevation > 32) return m;
    if (elevation > best.elevation) best = { m, elevation };
  }
  return best.m;
}
