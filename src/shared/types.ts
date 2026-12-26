/**
 * Shared contract between every workstream. PARENT-OWNED: workstreams must not
 * change existing fields. If you truly need a new optional field, add it at the
 * end of an interface with a `// added by <workstream>` comment and call it out
 * in your final report.
 *
 * Units: everything internal is SI (meters, seconds, m/s, kg, liters, kWh).
 * The UI converts to US units (miles, mph, gallons, MPG) via src/shared/units.ts.
 */

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

export interface LatLng {
  lat: number;
  lng: number;
}

export type WaypointKind = 'start' | 'stop' | 'end';

export interface Waypoint extends LatLng {
  id: string;
  /** Human-readable label (address, POI name, or "Dropped pin"). */
  label: string;
  kind: WaypointKind;
}

// ---------------------------------------------------------------------------
// Vehicles
// ---------------------------------------------------------------------------

export type Powertrain =
  | 'gas'
  | 'diesel'
  | 'hybrid'
  | 'plugin-hybrid'
  | 'electric'
  | 'flex-fuel'
  | 'cng'
  | 'hydrogen'
  /**
   * Extended-range EV: motors alone drive the wheels and a small gas engine only charges the battery (BMW i3 REx,
   * Karma Revero, Ram Ramcharger). EPA rates it like a plug-in hybrid (electric range, then gas MPG).
   * Added by parent (personalization phase 2).
   */
  | 'extended-range-ev';

export type TransmissionKind = 'automatic' | 'manual' | 'cvt' | 'dct' | 'single-speed';
export type Drivetrain = 'fwd' | 'rwd' | 'awd' | '4wd';
export type VehicleClass =
  | 'compact'
  | 'midsize'
  | 'large'
  | 'wagon'
  | 'sports'
  | 'suv-small'
  | 'suv-large'
  | 'pickup'
  | 'minivan'
  | 'van';

export type FuelKind = 'gasoline' | 'diesel' | 'electricity' | 'e85' | 'cng' | 'hydrogen';

/** How the user identified the car. */
export interface VehicleSelection {
  source: 'epa' | 'vin' | 'manual';
  epaId?: number;
  vin?: string;
  year: number;
  make: string;
  model: string;
  trim?: string;
  /**
   * The raw fueleconomy.gov model name (e.g. "3 5-Door 2WD") when `model` holds the cleaned display name
   * ("Mazda3 Hatchback"). Menus and re-selection key on this raw value.
   */
  epaModel?: string; // added by A (vehicle & coach)
}

/** Normalized record from fueleconomy.gov (https://www.fueleconomy.gov/feg/ws/). */
export interface EpaVehicleRecord {
  id: number;
  year: number;
  make: string;
  model: string;
  baseModel?: string;
  /** Raw EPA size class, e.g. "Midsize Cars", "Standard Pickup Trucks 4WD". */
  vehicleClass: string;
  /** Raw EPA fuel type, e.g. "Regular", "Premium", "Electricity", "Diesel". */
  fuelType: string;
  /** Alternative-fuel/tech type: "Hybrid", "EV", "Plug-in Hybrid", "Diesel", "FFV", "CNG"... */
  atvType?: string;
  /** City/highway/combined MPG (MPGe for EVs). */
  cityMpg: number;
  highwayMpg: number;
  combinedMpg: number;
  cylinders?: number;
  displacementL?: number;
  /** Raw EPA transmission string, e.g. "Automatic (S8)", "Manual 6-spd", "Automatic (AV-S7)". */
  transmission: string;
  /** Raw EPA drive string, e.g. "Front-Wheel Drive", "4-Wheel Drive". */
  drive: string;
  turbo: boolean;
  supercharged: boolean;
  startStop: boolean;
  engineDescription?: string;
  evMotor?: string;
  evRangeMi?: number;
  /** EV/PHEV electric consumption, kWh per 100 miles (combined). */
  kwhPer100Mi?: number;
  co2GramsPerMile?: number;
  /** PHEV electric-only MPGe (EPA cityA08/highwayA08/combA08). For PHEVs the MPG fields above are gas-only. */
  electricMpge?: { city: number; highway: number; combined: number }; // added by A (vehicle & coach)
  /** PHEV: the engine may start during EV-mode driving (e.g. under hard acceleration). */
  phevBlended?: boolean; // added by A (vehicle & coach)
  /** Engine shuts off cylinders at light load (EPA cylDeact). */
  cylinderDeactivation?: boolean; // added by A (vehicle & coach)
}

/**
 * Everything the engines need to reason about a specific car. Produced by the
 * vehicle workstream (src/engine/vehicleProfile.ts); physics values are
 * estimates and every estimate must be listed in `assumptions`.
 */
export interface VehicleProfile {
  /** Stable key, e.g. "epa-41185" or "manual-2019-mazda-mx-5". */
  id: string;
  /** Display label, e.g. "2021 Toyota Camry LE · 2.5L I4 · 8-spd auto". */
  label: string;
  selection: VehicleSelection;
  epa?: EpaVehicleRecord;

  powertrain: Powertrain;
  transmission: TransmissionKind;
  gears?: number;
  drivetrain: Drivetrain;
  vehicleClass: VehicleClass;
  forcedInduction: boolean;
  startStop: boolean;
  /** Hybrids, PHEVs and EVs recover energy when braking. */
  regenCapable: boolean;

  // Physics (estimates are fine; list them in `assumptions`)
  /** Curb mass + ~80 kg driver. */
  massKg: number;
  dragCoefficient: number;
  frontalAreaM2: number;
  rollingResistance: number;
  peakPowerKw: number;
  /** Fraction of fuel energy that reaches the wheels at a good operating point (ICE ~0.25-0.33, EV ~0.85). */
  drivetrainEfficiency: number;

  // Ratings (MPGe for EVs)
  ratedCityMpg: number;
  ratedHighwayMpg: number;
  ratedCombinedMpg: number;

  fuel: {
    kind: FuelKind;
    /** Energy per unit: gasoline ~32 MJ/L, diesel ~36 MJ/L, electricity 3.6 MJ/kWh. */
    energyMjPerUnit: number;
    unit: 'L' | 'kWh' | 'kg';
  };

  /** Best steady-cruise speed band for this car, m/s. */
  sweetSpotSpeedMs: { min: number; max: number };
  /** ICE engines: rpm band for efficient shifting/cruising. Omit for EVs. */
  efficientRpm?: { min: number; max: number };

  /**
   * Steady-speed consumption curve: per100km is L/100 km for liquid fuels,
   * kWh/100 km for EVs. At least 6 points from ~20 to ~130 km/h, ascending.
   * Also used to build TomTom's consumption model.
   */
  constantSpeedConsumption: Array<{ speedKmh: number; per100km: number }>;

  /** Human-readable notes about every estimated value. */
  assumptions: string[];
  /**
   * What `constantSpeedConsumption` represents. 'lab' (default; profiles built from EPA data are calibrated
   * to raw lab-test results) or 'real-world' (already at window-sticker level, e.g. hand-made fixtures).
   * Plan estimates convert 'lab' simulations to real-world with the EPA's own adjustment.
   */
  curveBasis?: 'lab' | 'real-world'; // added by parent (review round)
  /**
   * Where each key value came from. Missing on profiles saved before it existed and on hand-made fixtures;
   * treat a missing entry as an estimate. See docs/vehicle-personalization.md.
   */
  provenance?: VehicleProvenance; // added by parent (personalization phase 1)
  /** What the profile was built from (VIN facts, manual-entry form), so owner tuning can rebuild it. */
  buildInput?: VehicleBuildInput; // added by parent (personalization phase 4)
  /** The owner's "Tune for my car" answers this profile was built with. */
  tuning?: OwnerTuning; // added by parent (personalization phase 4)
  /**
   * Real-world MPG multiplier already applied to `constantSpeedConsumption` (tires, or fitted from the fuel log;
   * 0.85-1.15). Divide it back out to get the rated-only model. Missing means 1. Not the same thing as the
   * lab-to-sticker `realWorldFactor()` in src/engine/cues/estimate.ts, which every car gets.
   */
  realWorldFactor?: number; // added by parent (personalization phase 4)
}

/** Inputs a profile can be rebuilt from. The EPA record itself is `VehicleProfile.epa`. */
export interface VehicleBuildInput {
  vin?: VinFacts;
  manual?: ManualVehicleInput;
}

/** What the user can type when their car isn't in the EPA database. */
export interface ManualVehicleInput {
  year: number;
  make: string;
  model: string;
  trim?: string;
  powertrain: Powertrain;
  transmission: TransmissionKind;
  gears?: number;
  drivetrain: Drivetrain;
  vehicleClass: VehicleClass;
  /** Combined MPG (MPGe for EVs) if known. */
  combinedMpg?: number;
  cityMpg?: number;
  highwayMpg?: number;
  curbWeightLb?: number;
  horsepower?: number;
  displacementL?: number;
  turbo?: boolean;
  cylinders?: number;
  supercharged?: boolean;
  startStop?: boolean;
  /** EVs/PHEVs: rated electric range, miles. */
  evRangeMi?: number;
  /** EVs/PHEVs: usable battery size, kWh. */
  batteryKwh?: number;
  /** When the car came from a VIN decode. */
  vin?: string;
}

/** Facts from a VIN decode (NHTSA vPIC) that the EPA record doesn't carry. */
export interface VinFacts {
  /** vPIC `EngineHP`: the engine's rated horsepower (engine only on hybrids). */
  horsepower?: number;
  /** vPIC `DisplacementL`, `EngineCylinders` and `Turbo`: used to check the decode describes the listing's engine. */
  displacementL?: number;
  cylinders?: number;
  turbo?: boolean;
  /** vPIC `DriveType` ("4WD/4-Wheel Drive/4x4", "AWD/All-Wheel Drive"...): settles EPA's ambiguous "4-Wheel Drive". */
  driveType?: string;
}

/**
 * The owner's answers from the "Tune for my car" panel (personalization phase 4). Every field is optional and
 * `undefined` means "not answered"; `false` means the owner said the car doesn't have it. Stored on the device,
 * keyed by `carKey` (src/engine/vehicleData/tuning.ts).
 */
export interface OwnerTuning {
  curbWeightLb?: number;
  horsepower?: number;
  /** How the car's regenerative braking can be set. */
  regen?: 'none' | 'fixed' | 'levels' | 'one-pedal';
  ecoMode?: boolean;
  sportMode?: boolean;
  /** Manual gear selection: paddles or a +/- gate (automatics, DCTs, CVTs with steps). */
  manualShift?: boolean;
  adaptiveCruise?: boolean;
  /** Plug-ins: a battery hold/save mode. */
  chargeHold?: boolean;
  /** Holds the car at a stop without the brake pedal. */
  autoHold?: boolean;
  /**
   * Tires on the car now. 'stock' (or unset) = the tires it came with; the others are the owner's own choice.
   * 'all-season' and 'performance' added by D (spirited-drive safety scoring).
   */
  tires?: 'stock' | 'all-season' | 'performance' | 'winter' | 'all-terrain';
}

/** One fill-up or trip-computer reading in the owner's fuel log (personalization phase 4). */
export interface FuelLogEntry {
  id: string;
  /** ISO date (yyyy-mm-dd). */
  date: string;
  /** A fill-up (miles since the last fill, fuel added) or a trip-computer reading after a drive. */
  kind: 'fill-up' | 'trip';
  distanceMi: number;
  /** Fuel used: gallons, or kWh for battery EVs. */
  amount: number;
  unit: 'gal' | 'kWh';
  /** MPG (MPGe) the rated-only model expected for this driving, before any real-world factor. */
  expectedMpg: number;
}

/**
 * Where a profile value came from: `owner` (typed or confirmed by the driver), `vin` (NHTSA vPIC
 * decode), `epa` (published by fueleconomy.gov), `learned` (fitted from the driver's trips), `derived` (estimated
 * from this car's own facts, e.g. power from engine size), `class-default` (a typical value for its size class).
 */
export type ProvenanceSource = 'owner' | 'vin' | 'epa' | 'learned' | 'derived' | 'class-default';

/** Profile values whose source is tracked. `ratings` covers the city/highway/combined trio. */
export type ProvenanceField =
  | 'powertrain'
  | 'transmission'
  | 'drivetrain'
  | 'vehicleClass'
  | 'ratings'
  | 'massKg'
  | 'peakPowerKw'
  | 'aero'
  | 'rollingResistance'
  | 'efficientRpm'
  /** Driver-selectable features (regen, drive modes, cruise...) from the "Tune for my car" panel. */
  | 'features'
  /** The real-world MPG factor: `owner` (tires) or `learned` (fuel log). */
  | 'realWorld';

export type VehicleProvenance = Partial<Record<ProvenanceField, ProvenanceSource>>;

// ---------------------------------------------------------------------------
// Driving style (efficiency <-> exhilaration)
// ---------------------------------------------------------------------------

export type EfficiencyLevelId = 'hypermile' | 'eco' | 'balanced' | 'spirited' | 'exhilarating';

export interface EfficiencyLevel {
  id: EfficiencyLevelId;
  name: string;
  tagline: string;
  /** Position on the 0-100 exhilaration scale. */
  exhilaration: number;
}

export interface DrivingStyle {
  /** 0 = maximum efficiency, 100 = maximum (legal) fun. */
  exhilaration: number;
  /** Nearest preset to `exhilaration`; kept in sync by setStyle. */
  levelId: EfficiencyLevelId;
  preferences: {
    /** Seek curvy/hilly roads when fun is weighted. */
    preferTwistyRoads: boolean;
    avoidHighways: boolean;
    avoidTolls: boolean;
    /** Extra travel time the user accepts for efficiency/fun, % of fastest route. */
    maxExtraTimePct: number;
  };
}

/** Relative weights for route ranking & cue generation. Always sum to 1. */
export interface StyleWeights {
  fuel: number;
  time: number;
  fun: number;
}

/** Concrete driving dynamics a style implies (see src/shared/style.ts). */
export interface StyleDynamics {
  /** Target launch/acceleration, m/s^2 (before vehicle capability limits). */
  targetAccelMs2: number;
  accelIntensity: 'gentle' | 'moderate' | 'brisk' | 'spirited';
  /** 0..1: how aggressively to coast instead of braking (1 = coast early always). */
  coastPreference: number;
  /** Highest cruise speed as a fraction of the posted limit (never > 1). */
  maxCruiseFractionOfLimit: number;
  /** Comfortable braking decel, m/s^2. */
  brakeDecelMs2: number;
  /** Lateral accel budget for corners, m/s^2 (fun styles carry more corner speed). */
  lateralAccelMs2: number;
}

// ---------------------------------------------------------------------------
// Personalized coaching (vehicle + style, no route)
// ---------------------------------------------------------------------------

export type CoachCategory =
  | 'acceleration'
  | 'cruising'
  | 'coasting'
  | 'braking'
  | 'shifting'
  | 'hills'
  | 'traffic'
  | 'hybrid'
  | 'ev'
  | 'climate'
  | 'maintenance'
  | 'fun';

export interface CoachTip {
  id: string;
  category: CoachCategory;
  title: string;
  /** 1-3 sentences, specific to this vehicle and style. */
  body: string;
  impact: 'high' | 'medium' | 'low';
  /** Approximate fuel saving vs. a typical driver, percent. */
  estSavingsPct?: number;
}

export interface CoachReport {
  vehicleId: string;
  style: DrivingStyle;
  headline: string;
  overview: string;
  /** How to accelerate this car at this style, concretely (throttle, rpm, 0-45 time). */
  accelerationGuide: string;
  targetCruiseMph: { min: number; max: number };
  /** Expected MPG (MPGe for EVs) for this driver at this style. */
  expectedMpg: { city: number; highway: number; combined: number };
  /** One sentence on what this style trades away vs. the extremes. */
  tradeoff: string;
  tips: CoachTip[];
  /** Confidence tier of the car's data (0 Standard ... 3 Learned); see vehicleData/confidence.ts. */
  tier?: 0 | 1 | 2 | 3; // added by parent (personalization phase 3)
  /** One line on how precise the numbers are, e.g. "Based on EPA ratings; weight and power estimated". */
  confidenceLabel?: string; // added by parent (personalization phase 3)
}

// ---------------------------------------------------------------------------
// Routing (server -> client)
// ---------------------------------------------------------------------------

export type RouteFlavor = 'eco' | 'fastest' | 'thrilling' | 'shortest' | 'fixed';

export interface RoutePoint extends LatLng {
  /** Cumulative distance from start, meters. */
  distanceM: number;
  /** Meters above sea level, when known. */
  elevationM?: number;
}

export type TrafficSeverity = 'slow' | 'queuing' | 'stationary' | 'closed' | 'roadwork' | 'unknown';

export interface TrafficSection {
  startDistanceM: number;
  endDistanceM: number;
  delaySeconds: number;
  severity: TrafficSeverity;
  /** Typical speed through the section, m/s, when known. */
  averageSpeedMs?: number;
  description?: string;
}

export interface SpeedLimitSection {
  startDistanceM: number;
  endDistanceM: number;
  limitMs: number;
}

export type ManeuverType =
  | 'depart'
  | 'arrive'
  | 'waypoint'
  | 'turn-left'
  | 'turn-right'
  | 'sharp-left'
  | 'sharp-right'
  | 'keep-left'
  | 'keep-right'
  | 'merge'
  | 'exit'
  | 'roundabout'
  | 'uturn'
  | 'straight'
  | 'other';

export interface Maneuver {
  distanceM: number;
  type: ManeuverType;
  instruction: string;
  street?: string;
  /** True when the car will very likely come to a full stop (signal/stop sign turn, U-turn, arrival). */
  likelyStop: boolean;
}

export type RoadKind = 'motorway' | 'urban' | 'rural' | 'tunnel' | 'toll' | 'unpaved';

export interface RoadSection {
  startDistanceM: number;
  endDistanceM: number;
  kind: RoadKind;
}

/**
 * A traffic control the car passes through on this route (from OpenStreetMap).
 * Only controls that apply to the car's direction of travel are listed (a stop
 * sign on a cross street the route passes straight over is NOT included).
 *  - 'signal': traffic light at an intersection.
 *  - 'stop-sign': two-way stop; the route's approach must stop, cross traffic may not.
 *  - 'all-way-stop': every approach stops (OSM stop=all).
 *  - 'yield': give-way sign on the route's approach.
 *  - 'pedestrian-signal': mid-block crosswalk light (stops only when someone presses it).
 */
export type TrafficControlKind = 'signal' | 'stop-sign' | 'all-way-stop' | 'yield' | 'pedestrian-signal';

export interface TrafficControl extends LatLng {
  /** Distance along the route, meters (same axis as RoutePoint.distanceM). */
  distanceM: number;
  kind: TrafficControlKind;
  /** Name of the crossing/controlled street when known, e.g. "Main St". */
  crossStreet?: string;
  /**
   * Server's estimate for THIS light as the car meets it (lights only), from the intersection's road types, lanes,
   * the car's movement (straight/left/right, right-on-red), spacing to neighbouring lights and the local time of day.
   * Used instead of the global defaults when SignalSettings.smartDefaults is on; per-light overrides still win.
   */
  estimate?: SignalEstimate; // added by parent (smart signal defaults)
  /** Turning right on red here: 'prohibited' (a "No turn on red" sign, or a city-wide ban like NYC) or 'allowed'. */
  turnOnRed?: 'allowed' | 'prohibited'; // added by parent (smart signal defaults)
}

export interface SignalEstimate {
  /** Chance (0..1) the light stops the car. */
  redChance: number;
  /** Expected wait if stopped, s. */
  waitS: number;
  /** Short human-readable reasons, e.g. ["minor street onto a major road", "PM peak", "no turn on red"]. */
  basis: string[];
  /** Where the right-on-red knowledge came from, when it mattered (Mapillary data requires attribution). */
  sources?: Array<'osm' | 'mapillary' | 'city-rule'>;
}

export interface RouteCandidate {
  /** Unique within one RouteResponse. */
  id: string;
  flavor: RouteFlavor;
  /** Short name, e.g. "Via I-280 S" or "Skyline scenic". */
  label: string;
  points: RoutePoint[];
  lengthM: number;
  /** Travel time including current/predicted traffic. */
  travelTimeS: number;
  noTrafficTravelTimeS: number;
  trafficDelayS: number;
  departureTime: string;
  arrivalTime: string;
  traffic: TrafficSection[];
  speedLimits: SpeedLimitSection[];
  maneuvers: Maneuver[];
  roadSections: RoadSection[];
  /** Provider's own consumption estimate when available. */
  providerFuelEstimate?: { liters?: number; kWh?: number };
  dataSource: 'tomtom' | 'simulated';
  /**
   * Stop signs and traffic lights along the route, ascending by distanceM, at most one per intersection.
   * undefined = unknown along the whole route (lookup failed: fall back to maneuver heuristics);
   * [] = looked up, none found. Partly known routes list what was found and mark the rest in
   * `trafficControlsUnknownSpans`. OSM stop-sign coverage is incomplete, so absence never proves "no stop".
   */
  trafficControls?: TrafficControl[]; // added by parent (traffic controls)
  /**
   * Set only when `trafficControls` is known for part of the route: the stretches (same distance axis) whose stop
   * signs and lights could not be loaded. Absence there proves nothing; the engine estimates them from known roads.
   */
  trafficControlsUnknownSpans?: Array<{ startM: number; endM: number }>; // added by B (partial traffic controls)
}

export interface RouteRequest {
  /** Two or more points, all inside the United States. */
  waypoints: LatLng[];
  /** ISO timestamp for predicted traffic; omit for "leave now" (live traffic). */
  departAt?: string;
  vehicle: VehicleProfile;
  style: DrivingStyle;
  /** When the user supplied their exact path (GPX import / drawn line), follow it instead of choosing roads. */
  fixedPath?: LatLng[];
  /** Optional subset of flavors to fetch (e.g. ['thrilling'] on a style upgrade so eco/fastest aren't refetched). */
  flavors?: RouteFlavor[]; // added by parent (route acquisition speedup)
}

export type TrafficSource = 'tomtom-live' | 'tomtom-predicted' | 'simulated';

export interface RouteResponse {
  candidates: RouteCandidate[];
  fetchedAt: string;
  trafficSource: TrafficSource;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Drive plan (client-side engine output)
// ---------------------------------------------------------------------------

export type CueKind =
  | 'accelerate'
  | 'cruise'
  | 'coast'
  | 'brake'
  | 'stop'
  | 'hill-climb'
  | 'hill-descent'
  | 'traffic'
  | 'fun'
  | 'info';

export interface DrivingCue {
  id: string;
  kind: CueKind;
  atDistanceM: number;
  endDistanceM?: number;
  lat: number;
  lng: number;
  /** Short imperative, e.g. "Lift off — coast 0.3 mi to the light on Main St". */
  title: string;
  /** Why + how, specific to the vehicle and style. */
  detail: string;
  targetSpeedMs?: number;
  intensity?: StyleDynamics['accelIntensity'];
  /** Estimated fuel saved by following this cue vs. a typical driver (L or kWh). */
  savedFuel?: number;
  /** The stop sign / traffic light this cue is about, when it is about one. */
  control?: TrafficControlKind; // added by parent (traffic controls)
  /** For a traffic-light cue: the light's signalKey() (src/shared/signals.ts), so the UI can edit its red chance. */
  controlKey?: string; // added by parent (traffic controls)
}

export type SpeedMode = 'accelerate' | 'cruise' | 'coast' | 'brake' | 'stopped';

export interface SpeedProfilePoint {
  distanceM: number;
  speedMs: number;
  /** Posted limit at this point, m/s, when known. */
  limitMs?: number;
  elevationM?: number;
  mode: SpeedMode;
}

export interface Prices {
  gasUsdPerGal: number;
  dieselUsdPerGal: number;
  electricityUsdPerKwh: number;
}

export interface FuelEstimate {
  /** Liquid fuel used, liters (undefined for pure EVs). */
  liters?: number;
  /** Electricity used, kWh (EVs/PHEVs). */
  kWh?: number;
  /** MPG, or MPGe for electricity. */
  mpg: number;
  costUsd: number;
  co2Kg: number;
}

/**
 * How often the user expects traffic lights to be red on arrival (user input).
 * Chances are 0..1. Stop signs and all-way stops are always a full stop.
 */
export interface SignalSettings {
  /** Default chance a traffic light is red when you reach it. */
  redChance: number;
  /** Default chance a mid-block pedestrian light stops you. */
  pedestrianRedChance: number;
  /** Per-light overrides, keyed by signalKey(control) from src/shared/signals.ts. */
  overrides: Record<string, number>;
  /** Average wait at a red traffic light, seconds (user input). */
  redWaitS: number;
  /** Per-light red-wait overrides in seconds, keyed by signalKey(control). */
  waitOverrides: Record<string, number>;
  /**
   * Use each light's own estimate (TrafficControl.estimate) instead of redChance/redWaitS when it has one.
   * Default on. The global values then apply only to lights without an estimate.
   */
  smartDefaults: boolean;
}

export interface ScoredRoute {
  route: RouteCandidate;
  /** Same intersection counts and costs as the drive plan, after grouping and arrival handling. */
  controls?: DrivePlan['controls'];
  fuel: FuelEstimate;
  timeS: number;
  /** 0-100: how engaging the roads are (curvature, elevation change, flow). */
  funScore: number;
  /** 0-100: fuel efficiency relative to the other candidates. */
  efficiencyScore: number;
  /** Weighted total for the user's style; higher is better. */
  totalScore: number;
  /** 1 = best for this style. */
  rank: number;
  /** Plain-English reasons, e.g. "Saves 0.2 gal vs fastest", "6 min traffic delay on US-101". */
  reasons: string[];
}

export interface DrivePlan {
  routeId: string;
  style: DrivingStyle;
  profile: SpeedProfilePoint[];
  cues: DrivingCue[];
  /** Following this plan. */
  estimate: FuelEstimate;
  /** A typical driver on the same route (hard accel, late braking, faster cruise). */
  baselineEstimate: FuelEstimate;
  travelTimeS: number;
  /** 3-6 bullet summary of the plan. */
  summary: string[];
  /**
   * The route's traffic controls and what they cost, when known (undefined = control lookup unavailable).
   * Fuel figures are in the vehicle's units (L or kWh) and are already included in `estimate`.
   */
  controls?: {
    signals: number;
    stopSigns: number;
    yields: number;
    pedestrianSignals: number;
    /** Expected number of red lights (sum of each light's red chance). */
    expectedRedLights: number;
    /** Expected fuel and time spent stopping and pulling away at controls (incl. idling at reds). */
    expectedFuel: number;
    expectedTimeS: number;
    /** Expected time spent stopped with the engine/motor idling at controls, s (part of expectedTimeS). */
    expectedIdleS: number;
    /** Fuel burned while idling at controls, vehicle units (part of expectedFuel; ~0 for EVs and start-stop). */
    idleFuel: number;
  }; // added by parent (traffic controls)
}

// ---------------------------------------------------------------------------
// Spirited drives: discover fun roads in an area (workstream D)
// ---------------------------------------------------------------------------

/** An axis-aligned lat/lng box (degrees). south < north, west < east (boxes never cross the antimeridian). */
export interface GeoBounds {
  south: number;
  west: number;
  north: number;
  east: number;
}

/**
 * The area the user wants to explore: a center point (inside the US) and a search radius, or a box the user drew on
 * the map. With `bounds`, lat/lng is the box center (or the in-US point nearest it for a box over the coast or a
 * border) and radiusM the box half-diagonal (see `driveAreaFromBounds`), and drives are kept inside the box.
 * Loops may start at lat/lng or elsewhere inside the area unless `DriveDiscoveryRequest.startAtCenter` is true.
 */
export interface DriveArea extends LatLng {
  /** Search radius, meters. The server clamps it to DRIVE_RADIUS_LIMITS_M (src/shared/api.ts). */
  radiusM: number;
  /** Human-readable label of the center, e.g. "Santa Cruz, CA" or "Dropped pin". */
  label?: string;
  /** A box drawn on the map. The server resizes it to fit DRIVE_RADIUS_LIMITS_M (see `driveAreaFromBounds`). */
  bounds?: GeoBounds; // added by parent (drag-to-draw area)
}

export type DriveHighlightKind = 'twisty' | 'sweepers' | 'climb' | 'descent' | 'open-road';

/** A notable stretch of a drive, pinned on the map and described in the card. */
export interface DriveHighlight extends LatLng {
  kind: DriveHighlightKind;
  /** Same distance axis as the drive's route points, meters. lat/lng is the stretch's midpoint. */
  startDistanceM: number;
  endDistanceM: number;
  /** Short, vehicle-independent description, e.g. "14 corners in 2.1 mi on Skyline Blvd". */
  description: string;
  /** Road name when known. */
  road?: string;
}

/**
 * Objective, vehicle-independent description of a drive's roads (computed on the server from the route geometry,
 * elevation, posted limits and road kinds). Shares are 0..1 fractions of the route length.
 */
export interface RoadCharacter {
  /** Total heading change per km, degrees (resampled every ~20 m so GPS noise does not count). */
  curvatureDegPerKm: number;
  /** Distinct corners (a bend turning >= 30 deg in total) per km. */
  cornersPerKm: number;
  /** Of those corners: share that are tight (radius < 60 m, hairpins and switchbacks). */
  tightCornerShare: number;
  /** Of those corners: share that are sweepers (radius 60-300 m). The rest are gentler. */
  sweeperShare: number;
  /** Total climbing along the drive, m (0 when elevation is unknown). */
  elevationGainM: number;
  /** Highest minus lowest point, m. */
  elevationRangeM: number;
  /** Steepest grade sustained over >= 200 m, percent (absolute value). */
  maxGradePct: number;
  /** False when elevation could not be loaded (gain/range/grade are then 0). */
  elevationKnown: boolean;
  motorwayShare: number;
  urbanShare: number;
  /** Rural (non-motorway, non-urban, paved) share. */
  ruralShare: number;
  unpavedShare: number;
  /** Length-weighted mean posted limit, m/s, when known. */
  avgLimitMs?: number;
  /** Share of the length posted 35-55 mph (the flowing back-road band). */
  flowBandShare: number;
  /** Expected full stops per 10 km (maneuvers with likelyStop, plus known stop signs and lights). */
  stopsPer10Km: number;
  /** Vehicle-independent 0-100 "how good a driving road is this" score; the server ranks drives by it. */
  funScore: number;
  /**
   * Share (0..1) of the length through towns, suburbs or cities (2020 Census density >= 150 people/km2 on a ~2 km
   * grid, server/lib/populationGrid.ts). Absent when not measured (older cached responses, fixtures).
   */
  populatedShare?: number; // added by parent (drive preferences)
}

/** One suggested spirited drive in the area. */
export interface SpiritedDrive {
  /** Unique within one DriveDiscoveryResponse. */
  id: string;
  /** Short name, e.g. "Skyline Blvd & CA-84 loop". */
  name: string;
  /** 'loop' ends where it starts; 'out-and-back' turns around at the far end and returns the same way. */
  shape: 'loop' | 'out-and-back';
  /** The full closed drive route (flavor 'thrilling' when TomTom planned it). May start at the area center or elsewhere in the area. */
  route: RouteCandidate;
  character: RoadCharacter;
  /** 1-5 best stretches, ascending by startDistanceM. */
  highlights: DriveHighlight[];
  /** Straight-line distance from the search area center to where this drive starts, meters. */
  startDistanceM?: number; // added by D (remote loop starts)
  /** Road name where this drive begins, when known (helpful when the drive starts away from the center). */
  startRoad?: string; // added by D (remote loop starts)
}

export interface DriveDiscoveryRequest {
  area: DriveArea;
  /** Lets the server bias candidate generation (e.g. how winding to ask for); the ranking stays vehicle-independent. */
  vehicle?: VehicleProfile;
  style?: DrivingStyle;
  /** Drop drives with a meaningful unpaved share (default true). */
  avoidUnpaved?: boolean;
  /**
   * Aim loops away from towns and suburbs and drop loops that still run through them (default false: allowed). When
   * the whole area is built up, the quietest loops come back anyway with a warning, never an empty list for this alone.
   */
  avoidPopulated?: boolean; // added by parent (drive preferences)
  /**
   * Require every loop to start and end at `area` (default false: loops may also start elsewhere inside the area
   * so better or quieter roads away from the user's location can be found).
   */
  startAtCenter?: boolean; // added by D (remote loop starts)
  /**
   * Curvy road stretches the browser found in the road tiles (src/shared/roadTiles.ts), best first. Discovery routes
   * some of its loops along them; the rest are found the usual way. Seeds outside the area are ignored.
   */
  seeds?: DriveSeed[]; // added by parent (Spirited drives V2: road tiles)
}

/** A curvy stretch to build a loop along (see DriveDiscoveryRequest.seeds). */
export interface DriveSeed {
  /** 2-4 points on the road, in order along it. */
  points: LatLng[];
  /** The road's name. */
  name?: string;
}

export interface DriveDiscoveryResponse {
  /** Best first by character.funScore (lowered for leftover neighborhood streets); at most MAX_DRIVES_PER_SEARCH. May be empty (warnings say why). */
  drives: SpiritedDrive[];
  /** The area actually searched (radius after clamping). */
  area: DriveArea;
  /** 'tomtom' = TomTom "thrilling" routing; 'osm' = OpenStreetMap routing (OSRM), no live traffic. */
  dataSource: 'tomtom' | 'osm';
  fetchedAt: string;
  warnings: string[];
  /**
   * Traffic conditions for these drives (incidents looked up while the loops were searched, and busyness), so the
   * risk score shows with the drives. Absent when the lookup wasn't ready in time; the client then loads them.
   */
  conditions?: DriveConditionsResponse; // added by D (instant conditions)
}

/** How well one drive suits the user's specific car and style (client-side engine output). */
export interface DriveFit {
  driveId: string;
  /** 0-100: how well this drive suits this car at this style. */
  fitScore: number;
  /** 1 = best fit. */
  rank: number;
  /** One line, specific to the car, e.g. "Tight and technical: right in your MX-5's wheelhouse." */
  verdict: string;
  /** 2-4 plain-English reasons, positive and negative, naming the car's traits (weight, power, drivetrain...). */
  reasons: string[];
  /** Car-specific how-to for this drive (gears, carrying momentum, descents, regen). Always legal and sane. */
  tips: CoachTip[];
  /** Things to watch for with this car (e.g. long descent in a heavy truck, EV range, unpaved stretch). */
  cautions: string[];
  /** Expected energy use and cost for this car at this style. */
  fuel: FuelEstimate;
  /** Expected drive time, s. */
  timeS: number;
  /** What the driver's own ratings say about this drive (a capped part of fitScore), when they have rated enough. */
  taste?: { points: number; text: string }; // added by parent (Spirited drives V2: ratings)
}

// ----- Spirited-drive conditions (added by parent: drive safety scoring) -----

/** What a TomTom traffic incident is about (TomTom iconCategory, normalized). */
export type IncidentCategory =
  | 'accident'
  | 'fog'
  | 'dangerous'
  | 'rain'
  | 'ice'
  | 'jam'
  | 'lane-closed'
  | 'road-closed'
  | 'roadworks'
  | 'wind'
  | 'flooding'
  | 'broken-down'
  | 'other';

/** One live traffic incident near the drives (TomTom Incident Details). */
export interface AreaIncident extends LatLng {
  id: string;
  category: IncidentCategory;
  /** Plain-English description, e.g. "Accident on CA-9 between A and B". */
  description: string;
  road?: string;
  /** Delay the incident causes, s, when known. */
  delayS?: number;
  magnitude: 'unknown' | 'minor' | 'moderate' | 'major' | 'closure';
  /** The drives this incident sits on (near and running along the path, not just crossing it), with the distance along each, m. */
  onDrives: Array<{ driveId: string; distanceM: number }>;
}

/** One drive sent for a conditions check. `path` is the drive's geometry, thinned by the client. */
export interface DriveConditionsDrive {
  id: string;
  path: LatLng[];
  lengthM: number;
  travelTimeS: number;
  /** Shares of the length (RoadCharacter), used for the time-of-day busyness model. */
  motorwayShare: number;
  urbanShare: number;
}

export interface DriveConditionsRequest {
  drives: DriveConditionsDrive[];
  /** Only the live delay on each drive: skip the incident lookup (the client has incidents from discovery). */
  liveOnly?: boolean;
}

/** Live traffic on one drive right now. */
export interface DriveTrafficNow {
  driveId: string;
  /** Live travel time and its delay over free flow, s (TomTom only). */
  liveTravelTimeS?: number;
  liveDelayS?: number;
  /** Share 0..1 of the length inside slow/queuing/stationary traffic sections (TomTom only). */
  congestedShare?: number;
  /** A closed stretch on the drive right now. */
  closed: boolean;
  /** Short description of the worst traffic section, when any. */
  worst?: string;
}

export interface DriveConditionsResponse {
  /** 'tomtom-live' = live incidents and flow; 'simulated' = no TomTom key or TomTom unavailable (model only). */
  trafficSource: 'tomtom-live' | 'simulated';
  fetchedAt: string;
  /** Top of the current UTC hour (ISO). `busyness[driveId][i]` is for the hour starting `i` hours after it. */
  hourStart: string;
  /** Per drive, BUSYNESS_HOURS values 0..1: expected traffic on that drive's roads by hour (time-of-day model). */
  busyness: Record<string, number[]>;
  traffic: DriveTrafficNow[];
  incidents: AreaIncident[];
  warnings: string[];
  /**
   * True on the conditions that come with a discovery response: incidents and busyness are in, but the live delay on
   * each drive still has to be checked (POST /api/drives/conditions with `liveOnly`).
   */
  pendingLive?: boolean;
}
