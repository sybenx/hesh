// Every threshold track processing uses, in one place, with the reason for
// its value. Times are seconds, distances meters, speeds m/s unless the name
// says otherwise. Tune here, then rerun the tests in server/test/processing
// (SEEDS=30 for the wide sweep): the precision tables show what moved.

export const P = {
  // ---------------------------------------------------------------- input
  /** Fixes further than this (s) from the day's median time are invalid (a phone clock reset to 1970). */
  DAY_SPAN_MAX_S: 36 * 3600,
  /** Fixes reporting worse horizontal accuracy are dropped (cell/wifi fixes, indoor). */
  ACC_MAX: 75,
  /** Assumed accuracy for a phone or OwnTracks fix that reports none. */
  ACC_UNKNOWN: 12,
  /** Assumed accuracy for a Garmin fix (FIT has no accuracy field). */
  ACC_UNKNOWN_GARMIN: 5,
  ALT_MIN: -500,
  ALT_MAX: 9000,
  P_MIN_HPA: 250,
  P_MAX_HPA: 1100,
  /** Reported speeds above this are glitches, not riders. */
  SPD_MAX: 80,

  // ---------------------------------------------------------------- merge
  /**
   * A source "covers" a stretch of time while its fixes are no further apart
   * than this. Lower-priority fixes inside a higher-priority stretch are not
   * used (Garmin over phone over OwnTracks). Garmin smart recording leaves
   * gaps of up to ~10 s; the phone sends coarse pings every ~45 s and
   * battery-saver fixes every 30 s.
   */
  COVER_GAP: { garmin: 60, phone: 120, owntracks: 300 } as Record<string, number>,
  /** Overlap samples needed before shifting one source's altitude onto another's. */
  ALIGN_MIN_SAMPLES: 20,
  /** Each fix is shifted by the median over this many overlap samples nearest it in time... */
  ALIGN_LOCAL_SAMPLES: 300,
  /** ...but never more than this (m) away from the day's overall shift. */
  ALIGN_LOCAL_MAX: 30,
  /** Right at a handover, the nearest this many samples set the shift, fading out over this many seconds. */
  ALIGN_HANDOVER_SAMPLES: 20,
  ALIGN_HANDOVER_S: 120,

  // ---------------------------------------------------------------- bad fixes
  /** Fastest plausible movement between two fixes (skiers top out near 40). */
  V_MAX: 50,
  /** Extra displacement allowed between two fixes, times their summed accuracy. */
  SPIKE_ACC_FACTOR: 2,
  /** Floor for that allowance. */
  SPIKE_SLACK_MIN: 25,
  /** A run of at most this many fixes (and seconds) that jumps away and back is a spike. */
  SPIKE_MAX_FIXES: 5,
  SPIKE_MAX_S: 30,
  /**
   * Local fit on dense data: a fix further than this (or 3x its accuracy)
   * from the median of its neighbours within LOCAL_WIN_S, moved by their
   * median velocity, is a spike. No skier turns 35 m off their line in 6 s.
   */
  DETOUR_MIN: 35,
  LOCAL_WIN_S: 6,
  /** Neighbours needed in the window before a fix is judged (sparse data is left to the chain test). */
  LOCAL_MIN_NEIGHBOURS: 4,
  /**
   * Sparse data (fixes over LOCAL_WIN_S apart, neighbours within
   * SPARSE_MAX_SPAN_S). With reported speeds, a fix is a spike when reaching
   * it and leaving it both need more than SPARSE_SPEED_K times the fastest
   * reported speed plus SPARSE_SPEED_SLACK, or when the neighbours were
   * SPARSE_STRAIGHT straight (their distance over the time matches the
   * reported speed) and it sits SPARSE_OFF_LINE (or SPARSE_ACC_K times its
   * accuracy plus a neighbour's) off their line. Without speeds, and only
   * while standing (SPARSE_STILL_M): at least SPARSE_MIN_JUMP from both
   * neighbours with a detour SPARSE_RATIO times their own distance (out and
   * straight back). A fix with no speed of its own among fixes with one (a
   * Wi-Fi or cell position) gets that out-and-back test too, when the trip
   * is faster than either neighbour reported. Spikes that hold for up to
   * SPARSE_PLATEAU_MAX fixes are judged the same ways, and also go when one
   * jump between cable-steady speeds needs over SPARSE_STEADY_K times them
   * plus SPARSE_STEADY_SLACK.
   */
  SPARSE_MAX_SPAN_S: 150,
  SPARSE_SPEED_K: 1.5,
  SPARSE_SPEED_SLACK: 3,
  SPARSE_STRAIGHT: 0.85,
  /** ...and the way into and out of the neighbours lines up with the line between them within this (degrees)... */
  SPARSE_STRAIGHT_DEG: 20,
  /** ...and the three reported speeds are steady like a cable's: at least this (m/s), the fastest within this ratio of the slowest. */
  SPARSE_STEADY_MIN: 0.5,
  SPARSE_STEADY_RATIO: 1.35,
  SPARSE_OFF_LINE: 60,
  /** ...or this share of the neighbours' distance (a piste bows between fixes 90 s apart; a lift does not). */
  SPARSE_OFF_SHARE: 0.15,
  SPARSE_MIN_JUMP: 150,
  /** With no speeds at all, the fixes either side count as standing still within this (m, plus their accuracies). */
  SPARSE_STILL_M: 50,
  SPARSE_ACC_K: 3,
  SPARSE_RATIO: 4,
  SPARSE_PLATEAU_MAX: 3,
  /** A jump between two fixes with cable-steady speeds is too fast above this times the fastest reported speed plus this (m/s). */
  SPARSE_STEADY_K: 1.2,
  SPARSE_STEADY_SLACK: 1.5,
  /** A held spike that goes out and straight back needs a trip faster than SPARSE_SPEED_K times the reported speed plus this (m/s). */
  SPARSE_TRIP_SLACK: 1,

  // ---------------------------------------------------------------- altitude
  /** A phone fix without pressure takes the barometer's altitude from a fix with pressure at most this far (s) away (between two, the other within twice that). */
  ALT_BARO_FILL_S: 60,
  /** Barometer calibration: median (GPS - baro) over this window... */
  BARO_CAL_WIN: 2400,
  /** ...evaluated every this many seconds and interpolated between. */
  BARO_CAL_STEP: 600,
  /** Samples a calibration window needs to count. */
  BARO_CAL_MIN: 15,
  /** Hampel filter on cell altitude: half window (s), and MAD multiplier. */
  ALT_HAMPEL_HALF: 60,
  ALT_HAMPEL_K: 3.5,
  /** Neighbours in the window for the line-based check; sparser data uses a plain median. */
  ALT_HAMPEL_DENSE: 8,
  /** Floor for the MAD so flat stretches do not flag tiny wiggles (m). */
  ALT_HAMPEL_FLOOR: { baro: 1.5, gps: 6 } as Record<string, number>,
  /** Smoothing half window on cell altitude (s). GPS altitude is noisy for tens of meters. */
  ALT_SMOOTH_HALF: { baro: 5, gps: 25 } as Record<string, number>,

  // ---------------------------------------------------------------- grid
  /** Processing runs on a fixed time grid of this step (s). */
  GRID_S: 5,
  /** Gaps up to this long are interpolated; longer ones are holes (lunch, paused phone). */
  MAX_INTERP_S: 240,
  /** Baseline (cells each side) for the movement speed used to tell moving from still. */
  SPEED_HALF_CELLS: 2,
  /** Regression half window (s) for vertical speed. */
  VZ_HALF: { baro: 30, gps: 60 } as Record<string, number>,
  /** Moving when net speed over the 20 s baseline is at least this... */
  V_MOVE: 0.8,
  /** ...raised to accuracy / this for poor fixes, so indoor jitter stays still. */
  V_MOVE_ACC_DIV: 15,

  // ---------------------------------------------------------------- altitude legs
  /** Zig-zag reversal threshold by altitude quality: smaller wiggles are noise. */
  ZZ_THR: { baro: 4, gps: 14 } as Record<string, number>,

  // ---------------------------------------------------------------- lifts
  /** Up-legs climbing less than this are not lift candidates at all. */
  CAND_MIN_CLIMB: { baro: 5, gps: 25 } as Record<string, number>,
  /** Lateral tolerance from the lift line: this plus the fix accuracy (capped). */
  LIFT_LAT_TOL: 25,
  LIFT_LAT_ACC_CAP: 25,
  /** A cell is lift-like when its along-line speed is within these ratios of the ride's median. */
  LIFT_LIKE_LO: 0.45,
  LIFT_LIKE_HI: 2.0,
  /** Ride ends also take in up to this long of slow (at least this m/s) on-line movement: loading and unloading. */
  LIFT_SOFT_END_S: 20,
  LIFT_SOFT_END_V: 0.5,
  /** Longest stop the boundary walk crosses inside a ride (stalls, mid-stations). */
  STALL_MAX_S: 900,
  /** Cells slower than this ratio of the ride speed (or 0.6 m/s) count as stopped. */
  STALL_SPEED_RATIO: 0.3,
  /** A ride must progress along its line at least this many times the fixes' accuracy (indoor wander is no carpet ride). */
  LIFT_PROG_ACC_K: 3,
  /** Consecutive cells that fit neither riding nor stopped (GPS noise) the walk steps over. */
  WALK_MAX_BLIPS: 2,
  /** The walk stops where the rider is this far (m, or this times accuracy) back down the line from the furthest point reached. */
  WALK_BACK_TOL: 30,
  WALK_BACK_ACC_K: 3,
  /**
   * Inside a ride on a mapped lift, cells off the line whose best fix is this
   * much worse than the ride's own (median accuracy times LIFT_POOR_ACC_K,
   * and at least LIFT_POOR_ACC_MIN m) are Wi-Fi or cell positions, not the
   * cabin: the walk crosses them like a silence, judged by the good fixes
   * either side. On 2026-12-07 a phone
   * riding Eagle Bahn down at 4 m accuracy put a minute of 40-60 m fixes at
   * the base station 1 km ahead.
   */
  LIFT_POOR_ACC_K: 4,
  LIFT_POOR_ACC_MIN: 30,
  /** A lift-like cell on an up ride may not descend faster than this (m/s, by altitude quality). */
  LIFT_VZ_WRONG: { baro: 0.3, gps: 0.8 } as Record<string, number>,
  /**
   * Up rides: steadiness allowance grows by this times accuracy over the
   * distance covered in 30 s (a carpet at 0.8 m/s covers 24 m; 5 m of GPS
   * error is a fifth of that).
   */
  CV_NOISE_K: 1.5,
  /** ...but never by more than this: with indoor accuracy it would wave anything through. */
  CV_NOISE_MAX: 0.3,
  /** Unmatched rides on GPS altitude must climb at least this times the fixes' accuracy. */
  CLIMB_ACC_K: 4,
  /** Feature-matched lift: mean lateral distance and share of cells near the line. */
  MATCH_LIFT_MEAN: 35,
  MATCH_LIFT_NEAR: 50,
  MATCH_LIFT_NEAR_SHARE: 0.7,
  /** |cos| between travel and the lift line for a match. */
  MATCH_LIFT_COS: 0.85,
  /** Lifts side by side: the one whose end station is nearest where the rider got off, unless another is within this (m, or twice the accuracy) as near. */
  PARALLEL_END_MARGIN: 100,
  /** Speed ranges by aerialway type, m/s, before the tolerance below. */
  LIFT_SPEEDS: {
    gondola: [2.5, 8],
    cable_car: [4, 12],
    chair_lift: [1.5, 6.5],
    mixed_lift: [2.5, 6.5],
    drag_lift: [1.5, 4.5],
    't-bar': [1.5, 4.5],
    'j-bar': [1.5, 4.5],
    platter: [1.5, 4.5],
    rope_tow: [1, 4.5],
    magic_carpet: [0.25, 1.5],
    unknown: [0.8, 8],
  } as Record<string, [number, number]>,
  LIFT_SPEED_TOL: 0.3,
  /** Lift types you can ride down (downloading). */
  DOWNLOADABLE: ['gondola', 'cable_car', 'chair_lift', 'mixed_lift'],
  /** Aerialway values that are not rides. */
  NOT_RIDES: ['zip_line', 'goods', 'station', 'pylon', 'canopy'],

  // Up rides matched to a lift line.
  UP_MATCHED: { cv: 0.45, latP90: 40, minMoving: 20, minProgress: 60, minProgressShare: 0.2 },
  // Rides on a lift line where altitude cannot tell up from down (OwnTracks
  // without altitude, a carpet under GPS noise): with no climb as evidence,
  // the ride must look like a cable.
  GUESSED_DIR: { cv: 0.25, latP90: 25, minMoving: 30, minProgress: 100, minProgressShare: 0.3 },
  // Up rides with no line (no package, or a lift OSM is missing).
  UP_UNMATCHED: {
    minClimb: { baro: 25, gps: 45 } as Record<string, number>,
    /** Stricter when the package has lifts but none fits (a car on a straight road?). */
    minClimbWithLifts: { baro: 40, gps: 60 } as Record<string, number>,
    cv: 0.35,
    cvWithLifts: 0.25,
    vMin: 0.9,
    vMax: 7.5,
    rateMin: 0.12,
    rateMax: 4,
    gradeMin: 0.04,
    gradeMax: 1.6,
    latP90: 15,
    latShare: 0.04,
    minMoving: 45,
  },
  // Riding a lift down (downloading) along a matched line. `dopCv`: spread of
  // reported fix speeds over the whole ride; a cable is flat second to second
  // (~0.05), a skier swings through every turn (0.12+). But the operator
  // slows a line now and then (Eagle Bahn on 2026-12-07 ran 6 m/s with
  // minutes at 3.5), which spreads the whole ride as much as a skier's turns.
  // So a gondola or cable car also passes when its reported speed is flat
  // within each DOP_WIN_S window: `dopWin` is the median spread of those
  // windows (Eagle Bahn rides 0.02-0.05 on good fixes; skiers on 2026-12-07
  // 0.11-0.25, even at 5-6 m/s; nobody holds one speed down 600 m of slope).
  // A ride steady that way may also change speed between windows: `cvWin`
  // replaces `cv`. Chairs swing and are left to `dopCv` (see chairDown).
  DOWN_MATCHED: { cv: 0.22, dopCv: 0.1, dopWin: 0.06, cvWin: 0.45, latP90: 22, minMoving: 60, minProgress: 150, minProgressShare: 0.35, minDrop: 20 },
  /** Windows (s) for `dopWin`, the reported speeds each needs, and the windows a ride needs before it is measured that way. */
  DOP_WIN_S: 10,
  DOP_WIN_MIN_FIXES: 5,
  DOP_WIN_MIN_COUNT: 6,
  /** A chair ridden down with no reported speeds must be this steady over 10 s windows: steadier than phone GPS noise lets a chair look (0.06-0.09), so in practice only very clean positions. */
  DOWN_CHAIR_CV10: 0.03,
  // Downloading with no line: only something very steady and straight, with reported speeds to prove it.
  DOWN_UNMATCHED: { cv: 0.12, dopCv: 0.08, latP90: 10, minMoving: 120, minDrop: 80, vMin: 2.5, vMax: 7.5 },
  /** Rides down, and rides whose direction is a guess, must be within this share of the line's speed. */
  DOWN_SPEED_MATCH: 0.15,
  /**
   * A silence the rider comes out of at least HOLE_LIFT_MIN_CLIMB higher,
   * at HOLE_LIFT_MIN_VZ or more on average (faster than anyone walks up),
   * and at least HOLE_MOVE_MIN_DISP (and as far as up) across, was a lift
   * ride. It is named after a lift whose bottom station is
   * within HOLE_LIFT_END_R (plus accuracy) of where the silence began, that
   * the rider came out at least HOLE_LIFT_TOP_SHARE of the way up and
   * within HOLE_LIFT_SIDE of, in no less time than the lift takes and no
   * more than its slowest ride plus HOLE_LIFT_SLACK_S.
   */
  HOLE_LIFT_MIN_CLIMB: { baro: 30, gps: 60 } as Record<string, number>,
  HOLE_LIFT_MIN_VZ: 0.25,
  HOLE_LIFT_END_R: 150,
  HOLE_LIFT_TOP_SHARE: 0.5,
  HOLE_LIFT_SIDE: 300,
  HOLE_LIFT_SLACK_S: 600,
  /** Join consecutive lift pieces across a stall or mid-station within this long... */
  JOIN_MAX_S: 900,
  /** ...if the rider stays this close to where the first piece ended... */
  JOIN_MAX_WANDER: 60,
  /** ...judged on this quantile of the fixes in between (one wild live ping does not decide it)... */
  JOIN_WANDER_Q: 0.8,
  /** ...and did not descend more than this in between. */
  JOIN_MAX_DROP: { baro: 10, gps: 25 } as Record<string, number>,
  /** Heading change allowed when joining two unmatched pieces. */
  JOIN_MAX_TURN_DEG: 25,
  /** The second piece may start at most this far (or this share of the line) behind where the first ended. */
  JOIN_MAX_BACK: 60,
  JOIN_MAX_BACK_SHARE: 0.3,

  // ---------------------------------------------------------------- runs and idle
  /**
   * GPS wander (a phone tracking indoors wanders ~22 m and reports 26-48 m
   * accuracy) is not movement. A moving cell must cover, over the PROG_HALF_S
   * either side of it, at least PROG_MIN_SPEED times the span and PROG_ACC_K
   * times its fixes' median accuracy (wander over a minute reaches about one
   * accuracy, rarely three).
   */
  PROG_HALF_S: 30,
  PROG_MIN_SPAN_S: 20,
  PROG_MIN_SPEED: 0.4,
  PROG_ACC_K: 3,
  /** Moving by position but reporting under this speed (m/s) while the position says at least WANDER_VH_MIN: wander. */
  WANDER_DOP_MAX: 0.5,
  WANDER_VH_MIN: 1,
  /** A burst of movement must get this far from where it began (m), or this times its median accuracy. */
  PIECE_MIN_REACH: 30,
  PIECE_ACC_K: 2,
  /** Moving bursts this short with this little displacement inside a stop are shuffling (a step forward in a lift line; a kid sliding 20 s goes further). */
  SHUFFLE_MAX_S: 25,
  SHUFFLE_MAX_DISP: 15,
  /** Stops this short inside movement are ignored. */
  BLIP_MAX_S: 15,
  /** A stop next to a lift shorter than this belongs to the run (a longer wait in line is idle). */
  IDLE_EDGE_MIN_S: 20,
  /** A stop inside a descent shorter than this stays inside the run. */
  IDLE_SPLIT_S: 240,
  /**
   * A beginner's run (much of it at walking pace, stopping every few
   * meters, the phone's position wandering more than the rider moves)
   * still counts when the barometer has it going steadily downhill: at
   * least RUN_MIN_DROP within SLOW_RUN_MAX_S, never climbing back more than
   * SLOW_RUN_MAX_RISE m, ending SLOW_RUN_MIN_DISP m from where it began, and
   * at least SLOW_RUN_FAST_S of it faster than anyone walks (V_SKI). It runs
   * from where it leaves the top (SLOW_RUN_EDGE_M below it, going down at
   * SLOW_RUN_VZ m/s) to where it reaches the bottom, by the altitude's
   * median over SLOW_RUN_SMOOTH_S (a phone's barometer jumps a meter or two
   * from fix to fix). Teaching a beginner
   * goes like that: 35 m in 10 min on 2026-12-07.
   */
  SLOW_RUN_MAX_S: 1200,
  SLOW_RUN_FAST_S: 10,
  SLOW_RUN_EDGE_M: 1,
  SLOW_RUN_VZ: 0.05,
  SLOW_RUN_MAX_RISE: 1.5,
  SLOW_RUN_MIN_DISP: 25,
  SLOW_RUN_SMOOTH_S: 35,
  /**
   * After a stall (SLOW_RUN_STALL_S in which it went down less than
   * SLOW_RUN_STALL_DROP m) it starts again when the rest is a run on its
   * own; otherwise the rest is part of it (a beginner's long rest).
   */
  SLOW_RUN_STALL_S: 240,
  SLOW_RUN_STALL_DROP: 2,
  /**
   * A gap in the barometer (the phone falls back to GPS altitude for a
   * minute or two) up to this long (s) stays inside the descent when the
   * altitude after it is lower than before it: Ben's second run on
   * 2026-12-07 lost three minutes of pressure halfway down.
   */
  SLOW_RUN_GAP_S: 180,
  /**
   * A rise of more than SLOW_RUN_MAX_RISE that comes back down within this
   * long (s) is the barometer, or a few steps back up to a dropped pole,
   * not the end of the descent.
   */
  SLOW_RUN_RISE_BACK_S: 90,
  /**
   * Going steadily down (VZ_SKI by the barometer) for this long (s) passes
   * for skiing as well as SLOW_RUN_FAST_S faster than walking: a gentle
   * trail at walking pace, as on 2026-12-06.
   */
  SLOW_RUN_STEADY_S: 60,
  /**
   * When that steady going down carries on into the run the descent leads
   * to, at least this long (s) of it must come before that run: a short
   * walk out of a lodge down to the trail is not the start of the run.
   */
  SLOW_RUN_STEADY_OWN_S: 30,
  /** A run must descend at least this... */
  RUN_MIN_DROP: 30,
  /** ...or this share of the climb of the lift before it (bunny hill laps)... */
  RUN_REL_DROP: 0.5,
  /** ...but never less than this, by altitude quality. */
  RUN_MIN_DROP_FLOOR: { baro: 5, gps: 15 } as Record<string, number>,
  /** Moving time a run needs. */
  RUN_MIN_MOVING_S: 20,
  /**
   * Laps: after riding a lift up, a stretch that comes back to within
   * LAP_BASE_R (or LAP_BASE_SHARE of the line, plus accuracy) of its bottom
   * station, having closed at least LAP_BACK_SHARE of the line's length, is a
   * run whatever the drop: GPS altitude cannot see a 10 m carpet hill.
   */
  LAP_BASE_R: 40,
  /** Laps are for short lifts (carpets, rope tows, short T-bars): on longer ones the drop rules see the run. */
  LAP_MAX_LINE: 500,
  LAP_BASE_SHARE: 0.3,
  LAP_BACK_SHARE: 0.5,
  LAP_MIN_MOVING_S: 10,
  /** A lap is trimmed to where the rider moves faster than this (a slow kid slides at 1.2 m/s; shuffling off the carpet or in its line is slower). */
  LAP_V: 1,
  /** The slow start and end of a slide (under "moving") are looked for up to this far beyond the moving stretch. */
  LAP_COAST_S: 30,
  /** With no altitude at all, a run needs this distance at this median speed. */
  RUN_NOALT_MIN_DIST: 250,
  RUN_NOALT_MIN_SPEED: 2,
  /** Ski-like speed; slower movement at the start or end of a run is walking... */
  V_SKI: 2,
  /** ...unless it is going downhill at least this fast (m/s, by altitude quality)... */
  VZ_SKI: { baro: 0.1, gps: 0.35 } as Record<string, number>,
  /** ...at no less than this (kids slide at 1.8-2.2 m/s; walking downhill is 1-1.4). */
  V_SKI_SLOW: 1.5,
  /** Walking at a run's edge longer than this is trimmed off into idle. */
  TRIM_MIN_S: 20,
  /** A data hole is part of a run only if the rider clearly moved across it. */
  HOLE_MOVE_MIN_DISP: 150,
  HOLE_MOVE_MIN_DROP: 30,
  HOLE_MOVE_MAX_S: 900,
  /** A silence the rider comes out of this much higher (m, by altitude quality) is never part of a run. */
  HOLE_CLIMB_MAX: { baro: 20, gps: 40 } as Record<string, number>,
  /**
   * Vehicles: power per kilogram (W/kg) needed over a VEH_WINDOW_S window for
   * climb, speed change, snow friction (VEH_MU) and drag (VEH_DRAG times v^2,
   * per meter). Recreational skiers skating or gliding stay near 2; 4 held for
   * 90 s is a car, a bus or a snowmobile. A vehicle going downhill cannot be
   * told from a skier this way and stays a run.
   */
  VEH_WINDOW_S: 90,
  VEH_POWER: 4,
  VEH_MU: 0.04,
  VEH_DRAG: 0.0024,
  /** Without altitude, only this speed sustained is a vehicle for sure. */
  VEH_NOALT_SPEED: 25,

  // ---------------------------------------------------------------- walks and hops
  /**
   * Getting somewhere on foot or by hopping the board (contract 0.9.4): a
   * stretch between rides where the rider makes steady slow progress on
   * flat, gentle or uphill ground. A cell counts as slow travel when it is
   * moving at no more than TRAVEL_CELL_V (by reported speed where there is
   * one); stops up to TRAVEL_GAP_S (waiting for a friend, catching breath)
   * and bursts of faster movement up to TRAVEL_BLIP_S (a few meters of
   * glide) stay inside the stretch. Anything longer ends it.
   */
  TRAVEL_CELL_V: 2,
  TRAVEL_GAP_S: 120,
  TRAVEL_BLIP_S: 15,
  /** The stretch needs this much moving time... */
  TRAVEL_MIN_MOVING_S: 25,
  /** ...this much ground covered (m)... */
  TRAVEL_MIN_DIST: 30,
  /** ...and to get this far from where it began (m): milling around a lodge goes nowhere. */
  TRAVEL_MIN_REACH: 25,
  /**
   * A short stretch (under TRAVEL_SHORT_S of moving or TRAVEL_SHORT_DIST m:
   * skating from a run to a lift, walking off a gondola) is judged only with
   * a barometer, which is steady to a meter over a minute, and must be
   * flatter: a minute of sideslipping or of a beginner's slide between stops
   * covers the same ground at the same pace, but downhill.
   */
  TRAVEL_SHORT_S: 90,
  TRAVEL_SHORT_DIST: 120,
  TRAVEL_SHORT_DROP_SLACK: 1,
  TRAVEL_SHORT_MAX_GRADE: 0.08,
  /**
   * A stretch that starts or ends inside a building (the resort's town map)
   * is moving about a lodge, part of the break, unless that end is a lift
   * station: within this long (s) of getting off a lift, or of getting on
   * one. Gondola stations are often built into a lodge.
   */
  TRAVEL_STATION_S: 120,
  /**
   * A walk shorter than TRAVEL_LODGE_MAX_DIST m between two stops of at
   * least TRAVEL_LODGE_IDLE_S s each, both mostly (TRAVEL_LODGE_SHARE of
   * their fixes) at the same building, is part of the break: from the deck
   * in to lunch, as on 2026-12-07.
   */
  TRAVEL_LODGE_MAX_DIST: 150,
  TRAVEL_LODGE_IDLE_S: 300,
  TRAVEL_LODGE_SHARE: 0.5,
  /** At a building: inside it or within this many meters (its deck, its door). */
  TRAVEL_LODGE_NEAR_M: 40,
  /**
   * Walking pace (m/s): the median moving speed of a walk lies in this range
   * (about 1.5 to 6 km/h). Slower is shuffling in a line; faster is riding.
   */
  WALK_V_MIN: 0.4,
  WALK_V_MAX: 1.7,
  /**
   * Flat, gentle or uphill: net descent over the ground covered at most this
   * share, after allowing for altitude noise (m, by altitude quality).
   * Without altitude nothing is a walk or a hop.
   */
  TRAVEL_MAX_GRADE: 0.12,
  TRAVEL_DROP_SLACK: { baro: 3, gps: 15 } as Record<string, number>,
  /**
   * Walking down a groomer: steeper ground (up to this grade) is still a
   * walk at walking-downhill pace (median within this range, m/s; walking
   * downhill is 1-1.4, kids slide at 1.8-2.2, see V_SKI_SLOW). On 2026-12-06
   * two snowboarders walked 300 m of a 20% slope at a steady 4 km/h. A
   * sideslip is slower and steeper and stays a run; so does anyone riding
   * down at 1.5 m/s or more. Holding 1-1.4 m/s down a slope this steep on a
   * board or skis for minutes would come out as a walk. Only a stretch of
   * WALK_DOWN_MIN_DIST m or more is judged so: a minute of sideslipping
   * between stops moves at that pace too.
   */
  WALK_DOWN_MAX_GRADE: 0.25,
  WALK_DOWN_MIN_DIST: 120,
  WALK_DOWN_V_MIN: 0.9,
  WALK_DOWN_V_MAX: 1.4,
  /**
   * ...but not on a mapped trail: going down one at that pace (at least
   * RUN_MIN_DROP_FLOOR by the barometer, with WALK_DOWN_TRAIL_SHARE of the
   * stretch within TRAIL_NEAR_R m of a trail) is a slow slide, as Ben and
   * his friend did down a trail on 2026-12-06. Walking down beside the
   * trails stays a walk.
   */
  WALK_DOWN_TRAIL_SHARE: 0.5,
  TRAIL_NEAR_R: 25,
  /**
   * A stretch inside what was taken for a run is carved out only when it
   * lasts at least this long (s): a minute of skating or a short bootpack
   * stays part of the run.
   */
  TRAVEL_IN_RUN_MIN_S: 180,
  /** Share of a stretch's fixes that must be on the ski area (a walk through the village is not riding). */
  TRAVEL_ON_AREA_SHARE: 0.5,
  /**
   * Hops: a slow stretch with many short airs from the phone's jump
   * detection, at least HOP_MIN_JUMPS and HOP_MIN_PER_MIN per minute of
   * moving time. Only airs up to HOP_MAX_AIR_MS count (a hop is short).
   * Hopping can be a little quicker than walking: up to HOP_V_MAX median.
   */
  HOP_MIN_JUMPS: 4,
  HOP_MIN_PER_MIN: 1,
  HOP_MAX_AIR_MS: 700,
  HOP_V_MAX: 2,

  // ---------------------------------------------------------------- matching runs
  /** A run cell matches a piste centerline within this (plus accuracy, capped)... */
  RUN_MATCH_R: 40,
  /**
   * Naming weighs each fix by this accuracy (m) over its own (at most 1):
   * a phone wandering 30 m counts a third as much as a good fix.
   */
  NAME_ACC_REF: 10,
  /**
   * A run skied with others takes its name from the rider whose fixes were
   * clearly better (median accuracy at most GROUP_NAME_ACC_RATIO of this
   * rider's) when that rider's runs cover GROUP_NAME_OVERLAP of its time and
   * the two were within GROUP_NAME_NEAR_M of each other (median, fixes
   * paired within GROUP_NAME_DT_S): one family, one name for the run.
   */
  GROUP_NAME_OVERLAP: 0.7,
  GROUP_NAME_ACC_RATIO: 0.75,
  GROUP_NAME_NEAR_M: 150,
  GROUP_NAME_DT_S: 5,
  RUN_MATCH_ACC_CAP: 20,
  /** ...and an area when inside it; areas pay this so a nearby centerline wins. */
  AREA_PENALTY: 15,
  /** Cost (m) of moving against a piste's drawn direction (pistes are drawn downhill). */
  DIR_PENALTY: 20,
  /** Unnamed pistes count this much toward the primary name. */
  UNNAMED_WEIGHT: 0.5,
  /** Each meter dropped on a piste counts like this many meters travelled toward its name. */
  NAME_DROP_WEIGHT: 3,
  /** The primary piste must cover this share of the run's distance. */
  MIN_NAME_SHARE: 0.15,
  /** Loose fallback for open bowls drawn as a single line. */
  BOWL_R: 150,
  BOWL_MIN_SHARE: 0.5,
  /**
   * The trails a run went down (contract 0.9.17): each must hold this share
   * of the run, weighed by drop plus TRAIL_DIST_WEIGHT times distance (the
   * skiing, not the catwalk out). On 2026-12-07 a watch and a phone down
   * the same run both came out Ski School Ledges, then Bear Tree; by
   * distance plus drop the catwalks at the bottom crowded them out.
   */
  TRAIL_MIN_SHARE: 0.15,
  /** ...and the rider must be on it this long (s): cutting across a trail takes a few seconds. */
  TRAIL_MIN_S: 40,
  TRAIL_DIST_WEIGHT: 0.05,
  /** Piste types that are not alpine skiing. */
  NOT_PISTES: ['nordic', 'skitour', 'sled', 'sleigh', 'hike', 'ice_skate', 'fatbike', 'ski_jump'],

  // ---------------------------------------------------------------- stops in runs
  /**
   * Stops partway down a run (contract 0.9.17): stopped below STOP_V_IN,
   * moving again from STOP_V_OUT (a watch reads 0.1-0.5 m/s standing and
   * 1-1.5 setting off), counted from STOP_MIN_S. Fixes with no reported
   * speed are judged by their movement over STOP_POS_HALF_S either side.
   */
  STOP_V_IN: 0.5,
  STOP_V_OUT: 1,
  STOP_MIN_S: 15,
  STOP_POS_HALF_S: 5,

  // ---------------------------------------------------------------- stats
  /** Hysteresis when summing descent or climb, by altitude quality. */
  VERT_HYST: { baro: 2, gps: 6 } as Record<string, number>,
  /** Distance: ignore steps smaller than accuracy clamped to this range. */
  DIST_STEP_MIN: 3,
  DIST_STEP_MAX: 12,
  /**
   * Fixes worse than this (m) are left out of distance when the stretch has
   * better ones: Nessa's phone wandered 30-70 m around her on 2026-12-07.
   */
  DIST_ACC_MAX: 25,
  /**
   * No step is longer than this many times the fastest speed the phone
   * reported over it (at least DIST_SPEED_FLOOR m/s), plus the step
   * threshold: a position that jumps 80 m while the phone says 3 m/s
   * did not go 80 m.
   */
  DIST_SPEED_K: 1.5,
  DIST_SPEED_FLOOR: 1,
  /** ...over steps up to this long (s): across a gap in the fixes the phone did not see the speed. */
  DIST_SPEED_MAX_GAP_S: 20,
  /** Top speed: never above this. */
  V_TOP_CAP: 45,
  /** Fixes worse than this do not count toward top speed. */
  TOP_ACC_MAX: 25,
  /** Reported speed must agree with the position-derived speed within max(abs, ratio). */
  TOP_AGREE_ABS: 3,
  TOP_AGREE_RATIO: 0.35,
  /** Largest plausible change of speed between fixes (m/s per s), plus noise allowance. */
  TOP_ACCEL_MAX: 6,
  TOP_ACCEL_SLACK: 2,
  /** Jumps: plausible airtime range; longer is a dropped phone. */
  AIR_MIN_MS: 100,
  AIR_MAX_MS: 3000,
  /** A jump counts when it falls inside a run, with this slack (ms). */
  AIR_SLACK_MS: 3000,
} as const;

export type AltQ = 0 | 1 | 2; // none, gps, baro
export const QNAME = ['none', 'gps', 'baro'] as const;

/** Look up a quality-keyed threshold. Quality none uses the GPS value. */
export function byQ(table: Record<string, number>, q: AltQ): number {
  return q === 2 ? table.baro : table.gps;
}
