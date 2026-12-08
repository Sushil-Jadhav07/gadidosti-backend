const { haversineKm } = require('../utils/geo');

// No vendor history/trip/stop API exists (confirmed — BoltTrackingProvider is live-snapshot
// only), so Trip Report and Playback both derive trips/stops from our own
// gps_position_history time series the same way: walk the ordered points once, track
// stationary intervals as "stops," and treat any stop at least as long as tripBreakSec as the
// boundary between one trip and the next — exactly the "ignition on ... to the next stop
// longer than the trip-break threshold" definition in the GPS API spec. One shared
// implementation so Trip Report and Playback's stop/trip lists can never quietly drift apart.
const IDLE_SPEED_KMPH = 5; // at/below this, the vehicle counts as stationary, not "running"
const MIN_STOP_SEC = 120; // spec: "stops shorter than 2 minutes can be left out"
const DEFAULT_TRIP_BREAK_SEC = 10 * 60; // spec's own trip-break threshold default
const MAX_GAP_SEC = 3600; // a device-offline gap this long isn't real driving — don't count it

// Every stationary interval (speed <= IDLE_SPEED_KMPH for at least minStopSec) found in the
// ordered position list, each carrying the km/running_sec covered since the previous stop (or
// the start of the range) — matches the Stoppage Report shape in the spec, and is also what
// Playback's own `stops` array uses.
const findStops = (positions, { minStopSec = MIN_STOP_SEC, idleSpeedKmph = IDLE_SPEED_KMPH } = {}) => {
  const stops = [];
  let stopStartIdx = null;
  let sinceStopKm = 0;
  let sinceStopRunningSec = 0;
  let prevOdometer = positions[0]?.odometer_km != null ? Number(positions[0].odometer_km) : null;

  const closeStop = (endIdx) => {
    const startRow = positions[stopStartIdx];
    const endRow = positions[endIdx - 1];
    const durationSec = (new Date(endRow.recorded_at) - new Date(startRow.recorded_at)) / 1000;
    if (durationSec >= minStopSec) {
      stops.push({
        startIdx: stopStartIdx,
        endIdx: endIdx - 1,
        latitude: startRow.latitude != null ? Number(startRow.latitude) : null,
        longitude: startRow.longitude != null ? Number(startRow.longitude) : null,
        arrival: startRow.recorded_at,
        departure: endRow.recorded_at,
        durationSec: Math.round(durationSec),
        km: Math.round(sinceStopKm * 10) / 10,
        runningSec: Math.round(sinceStopRunningSec),
      });
    }
    sinceStopKm = 0;
    sinceStopRunningSec = 0;
    stopStartIdx = null;
  };

  for (let i = 0; i < positions.length; i++) {
    const p = positions[i];
    const speed = Number(p.speed) || 0;
    if (i > 0) {
      const prev = positions[i - 1];
      const dtSec = (new Date(p.recorded_at) - new Date(prev.recorded_at)) / 1000;
      if (dtSec > 0 && dtSec < MAX_GAP_SEC) {
        if (speed > idleSpeedKmph) sinceStopRunningSec += dtSec;
        const curOdo = p.odometer_km != null ? Number(p.odometer_km) : null;
        if (curOdo != null && prevOdometer != null && curOdo >= prevOdometer) {
          sinceStopKm += curOdo - prevOdometer;
        } else if (p.latitude != null && prev.latitude != null) {
          sinceStopKm += haversineKm(Number(prev.latitude), Number(prev.longitude), Number(p.latitude), Number(p.longitude));
        }
        if (curOdo != null) prevOdometer = curOdo;
      }
    }

    if (speed <= idleSpeedKmph) {
      if (stopStartIdx == null) stopStartIdx = i;
    } else if (stopStartIdx != null) {
      closeStop(i);
    }
  }
  if (stopStartIdx != null) closeStop(positions.length);

  return stops;
};

// Splits the position list into trips at every stop >= tripBreakSec (or where ignition drops),
// then computes each trip's summary stats. alerts (from gps_alerts, same imei/range) are
// attributed to whichever trip's time window they fall inside, for overspeed_count/alerts.
const deriveTripsAndStops = (positions, alerts = [], { tripBreakSec = DEFAULT_TRIP_BREAK_SEC, idleSpeedKmph = IDLE_SPEED_KMPH, minStopSec = MIN_STOP_SEC } = {}) => {
  if (!positions.length) return { trips: [], stops: [] };

  const stops = findStops(positions, { minStopSec, idleSpeedKmph });
  const tripBreaks = stops.filter((s) => s.durationSec >= tripBreakSec);

  // Trip segments: [range start -> first break], [after each break -> next break], [after last break -> range end].
  const segments = [];
  let segStart = 0;
  for (const brk of tripBreaks) {
    if (brk.startIdx > segStart) segments.push({ start: segStart, end: brk.startIdx });
    segStart = brk.endIdx;
  }
  if (segStart < positions.length - 1) segments.push({ start: segStart, end: positions.length - 1 });

  const trips = segments
    .filter((seg) => seg.end > seg.start)
    .map((seg, idx) => {
      const segPositions = positions.slice(seg.start, seg.end + 1);
      const startRow = segPositions[0];
      const endRow = segPositions[segPositions.length - 1];

      let km = 0;
      let runningSec = 0;
      let idleSec = 0;
      let maxSpeed = 0;
      let speedSum = 0;
      let speedCount = 0;
      let prevOdo = startRow.odometer_km != null ? Number(startRow.odometer_km) : null;

      for (let i = 1; i < segPositions.length; i++) {
        const prev = segPositions[i - 1];
        const cur = segPositions[i];
        const dtSec = (new Date(cur.recorded_at) - new Date(prev.recorded_at)) / 1000;
        if (dtSec <= 0 || dtSec >= MAX_GAP_SEC) continue;
        const speed = Number(cur.speed) || 0;
        if (speed > idleSpeedKmph) runningSec += dtSec; else idleSec += dtSec;
        maxSpeed = Math.max(maxSpeed, speed);
        speedSum += speed;
        speedCount += 1;

        const curOdo = cur.odometer_km != null ? Number(cur.odometer_km) : null;
        if (curOdo != null && prevOdo != null && curOdo >= prevOdo) {
          km += curOdo - prevOdo;
        } else if (cur.latitude != null && prev.latitude != null) {
          km += haversineKm(Number(prev.latitude), Number(prev.longitude), Number(cur.latitude), Number(cur.longitude));
        }
        if (curOdo != null) prevOdo = curOdo;
      }

      const tripAlerts = alerts.filter((a) => {
        const t = new Date(a.occurred_at).getTime();
        return t >= new Date(startRow.recorded_at).getTime() && t <= new Date(endRow.recorded_at).getTime();
      });

      return {
        no: idx + 1,
        startTime: startRow.recorded_at,
        endTime: endRow.recorded_at,
        startOdometerKm: startRow.odometer_km != null ? Number(startRow.odometer_km) : null,
        endOdometerKm: endRow.odometer_km != null ? Number(endRow.odometer_km) : null,
        startLatitude: startRow.latitude != null ? Number(startRow.latitude) : null,
        startLongitude: startRow.longitude != null ? Number(startRow.longitude) : null,
        endLatitude: endRow.latitude != null ? Number(endRow.latitude) : null,
        endLongitude: endRow.longitude != null ? Number(endRow.longitude) : null,
        runningSec: Math.round(runningSec),
        idleSec: Math.round(idleSec),
        km: Math.round(km * 10) / 10,
        avgSpeed: speedCount ? Math.round(speedSum / speedCount) : 0,
        maxSpeed: Math.round(maxSpeed),
        overspeedCount: tripAlerts.filter((a) => a.type === 'overspeed').length,
        alertsCount: tripAlerts.length,
      };
    });

  return {
    trips,
    stops: stops.map((s, i) => ({
      index: i + 1,
      latitude: s.latitude,
      longitude: s.longitude,
      arrival: s.arrival,
      departure: s.departure,
      durationSec: s.durationSec,
      km: s.km,
      runningSec: s.runningSec,
    })),
  };
};

module.exports = { deriveTripsAndStops, findStops, IDLE_SPEED_KMPH, MIN_STOP_SEC, DEFAULT_TRIP_BREAK_SEC };
