/**
 * HTTP contract between the React client and the Express server. PARENT-OWNED.
 * Every endpoint lives under /api. The server keeps third-party keys (TomTom)
 * private: the browser never sees them.
 */
import type {
  DriveDiscoveryRequest,
  DriveDiscoveryResponse,
  EpaVehicleRecord,
  LatLng,
  RouteRequest,
  RouteResponse,
  SpiritedDrive,
  TrafficSource,
} from './types';

export interface ApiError {
  error: string;
  /** Machine-readable code, e.g. "OUTSIDE_US", "UPSTREAM_FAILED", "BAD_REQUEST". */
  code: string;
}

export interface HealthResponse {
  ok: true;
  tomtomConfigured: boolean;
  trafficSource: TrafficSource;
}

// ----- Vehicles (workstream A: server/routes/vehicles.ts) -------------------
// GET /api/vehicles/years                          -> number[] (newest first)
// GET /api/vehicles/makes?year=2021                -> string[]
// GET /api/vehicles/models?year=2021&make=Toyota   -> string[]
// GET /api/vehicles/options?year=&make=&model=     -> VehicleOption[]
// GET /api/vehicles/:id                            -> EpaVehicleRecord
// GET /api/vehicles/vin/:vin                       -> VinDecodeResult

export interface VehicleOption {
  /** fueleconomy.gov vehicle id. */
  id: number;
  /** e.g. "Auto (S8), 4 cyl, 2.5 L". */
  label: string;
  /** Raw fueleconomy.gov model name this option belongs to (VIN matches can span several models). */
  model?: string; // added by A (vehicle & coach)
}

export interface VinDecodeResult {
  vin: string;
  year?: number;
  make?: string;
  model?: string;
  trim?: string;
  /** Matching fueleconomy.gov options for the decoded year/make/model, if any. */
  options: VehicleOption[];
  /** Raw facts useful for a manual profile when there's no EPA match. */
  displacementL?: number;
  cylinders?: number;
  fuelType?: string;
  driveType?: string;
  horsepower?: number; // added by A (vehicle & coach)
  /** NHTSA body class, e.g. "Sedan/Saloon", "Pickup". */
  bodyClass?: string; // added by A (vehicle & coach)
  /** NHTSA electrification, e.g. "BEV (Battery Electric Vehicle)", "Strong HEV (Hybrid Electric Vehicle)". */
  electrificationLevel?: string; // added by A (vehicle & coach)
  transmissionStyle?: string; // added by A (vehicle & coach)
  transmissionSpeeds?: number; // added by A (vehicle & coach)
  turbo?: boolean; // added by A (vehicle & coach)
  /** Plain-English decode caveats, e.g. a failed check digit or no EPA match. */
  warnings?: string[]; // added by A (vehicle & coach)
}

export type VehicleRecordResponse = EpaVehicleRecord;

// ----- Routing, geocoding, tiles (workstream B: server/routes/routing.ts) ----
// POST /api/routes            body RouteRequest -> RouteResponse
// GET  /api/geocode/search?q=&lat=&lng=         -> GeocodeResult[]  (US only)
// GET  /api/geocode/reverse?lat=&lng=           -> ReverseGeocodeResult
// GET  /api/geocode/timezone?lat=&lng=         -> TimeZoneResult (offline lookup, no upstream call)
// GET  /api/tiles/:layer/:z/:x/:y.png           -> image/png  (layer: TileLayer)

export type RoutesRequestBody = RouteRequest;
export type RoutesResponseBody = RouteResponse;

export interface GeocodeResult extends LatLng {
  id: string;
  label: string;
  /** e.g. "Address", "POI", "Street", "Geography". */
  kind: string;
}

export interface ReverseGeocodeResult extends LatLng {
  label: string;
  /** ISO 3166-1 alpha-2, e.g. "US". */
  countryCode?: string;
  inUnitedStates: boolean;
}

/** IANA time zone at a point, used to read "Depart at" times in the route's local time. */
export interface TimeZoneResult extends LatLng {
  timeZone: string;
}

/** `terrain` is elevation data (Terrarium PNG, zoom 0 to 12) for the map's relief shading, not a picture; it needs no key. */
export type TileLayer = 'basemap' | 'basemap-night' | 'traffic-flow' | 'traffic-incidents' | 'terrain';
/** Deepest `terrain` zoom served. */
export const TERRAIN_MAX_ZOOM = 12;

// ----- Spirited drives (workstream D: server/routes/drives.ts) ---------------
// POST /api/drives/discover   body DriveDiscoveryRequest -> DriveDiscoveryResponse
//   400 BAD_REQUEST (bad body) · 400 OUTSIDE_US (center outside the US) · 502 UPSTREAM_FAILED (no routing provider)

export type DrivesDiscoverRequestBody = DriveDiscoveryRequest;
export type DrivesDiscoverResponseBody = DriveDiscoveryResponse;

/** Allowed search radius, meters (5 to 60 miles). The server clamps into this range. */
export const DRIVE_RADIUS_LIMITS_M = { min: 8_047, max: 96_561 } as const;
/** Radius presets shown in the UI, miles. */
export const DRIVE_RADIUS_PRESETS_MI = [10, 20, 35, 50] as const;
/** The server returns at most this many drives per search. */
export const MAX_DRIVES_PER_SEARCH = 6;
/** Road-tile seeds one search uses (DriveDiscoveryRequest.seeds); the rest of its loops are found the usual way. */
export const MAX_DRIVE_SEEDS = 4;

// ----- Maps export check (workstream B: server/routes/routing.ts) -------------
// POST /api/export-stops   body ExportStopsRequestBody -> ExportStopsResponseBody
//   400 BAD_REQUEST (bad body) · 400 OUTSIDE_US (route start outside the US)
//   If the check router is down the server still answers 200 with unverified stops (verified: false); 502 UPSTREAM_FAILED
//   only on an unexpected error.

/** A route to hand to Google/Apple Maps. `points` may be thinned; the server recomputes distances from them. */
export interface ExportStopsRequestBody {
  points: LatLng[];
  /** Distance along `points` (m from the start) of each junction turn; stops are kept clear of them. */
  turnsM: number[];
}

/** Stops that make Google/Apple Maps follow the route, checked with a fastest-route router (OSRM). */
export interface ExportStopsResponseBody {
  origin: LatLng;
  destination: LatLng;
  /** In route order, at most MAX_EXPORT_STOPS (src/shared/mapLinks.ts). */
  waypoints: LatLng[];
  /** True when the check router, routing through these stops, stayed on the route everywhere. */
  verified: boolean;
  /** Meters of the route the check router still skips through these stops (0 when verified). */
  offRouteM: number;
  /** Router calls made (0 when the router was unavailable). */
  checks: number;
}

/** The server rejects bodies with more points than this (thin long routes first). */
export const MAX_EXPORT_POINTS = 20_000;

// ----- Spirited-drive conditions (parent: drive safety scoring) ---------------
// POST /api/drives/conditions   body DriveConditionsRequest -> DriveConditionsResponse
//   400 BAD_REQUEST (bad body) · 400 OUTSIDE_US (a drive starting outside the US) · 502 UPSTREAM_FAILED
//   Without a TomTom key (or when TomTom is unavailable) the server still answers 200 with trafficSource 'simulated'.

/** Hours of modeled busyness returned per drive (now + the next 48 h). */
export const BUSYNESS_HOURS = 49;
/** The server rejects more drives than this, or a path with more points than MAX_CONDITIONS_PATH_POINTS. */
export const MAX_CONDITIONS_DRIVES = 8;
export const MAX_CONDITIONS_PATH_POINTS = 400;

// ---------------------------------------------------------------------------------------------------------------
// Accounts (Spirited drives V2): Google sign-in, sessions and synced settings.
// ---------------------------------------------------------------------------------------------------------------

/** GET /api/auth/config. Accounts are off (null client id) when the server has no Google client id or no database. */
export interface AuthConfigResponse {
  googleClientId: string | null;
  /** Local development only: a "Sign in as test user" login that skips Google (never on the Worker). */
  devLogin: boolean;
}

export interface AccountUser {
  id: string;
  email: string;
  name?: string;
}

/** POST /api/auth/google {credential} (and POST /api/auth/dev {email} in local development). */
export interface SignInResponse {
  /** Opaque bearer token for `Authorization: Bearer <token>`. */
  token: string;
  /** Epoch ms. The server extends a session that is used again within its last half. */
  expiresAt: number;
  user: AccountUser;
}

/** The kinds of personal settings that sync with an account (one JSON document each). */
export const SETTINGS_KINDS = ['app', 'owner', 'drivePrefs', 'driveSafety'] as const;
export type SettingsKind = (typeof SETTINGS_KINDS)[number];

export interface SettingsDoc {
  kind: SettingsKind;
  /** The store's own saved shape; the app re-checks it on load exactly like a localStorage save. */
  data: unknown;
  /** Epoch ms of the change on the device that made it. */
  updatedAt: number;
}

/** GET /api/account/settings. */
export interface SettingsResponse {
  settings: SettingsDoc[];
  /** Current session expiry (epoch ms), updated when the server extends a sliding session. */
  expiresAt?: number;
}

/** PUT /api/account/settings/:kind {data, updatedAt}. */
export interface PutSettingsResponse {
  /** False when the account already holds a newer copy: `doc` is that copy, for the device to adopt. */
  applied: boolean;
  doc: SettingsDoc;
}

/** Largest settings document the server stores, bytes of JSON. */
export const MAX_SETTINGS_BYTES = 256 * 1024;

// ----- Saved & driven drives (Spirited drives V2, phase 2) -----

/** Quick tags for "I drove it". */
export const DRIVE_TAGS = ['great-roads', 'scenic', 'too-busy', 'rough-surface', 'police', 'too-many-stops', 'too-much-for-car'] as const;
export type DriveTag = (typeof DRIVE_TAGS)[number];

export interface DriveRating {
  /** 1-5 stars. */
  stars: 1 | 2 | 3 | 4 | 5;
  tags: DriveTag[];
  /** When it was rated, epoch ms. */
  at: number;
}

/** One drive in a user's account: saved, driven, or both. */
export interface MyDrive {
  /** Stable id from the drive's path (driveKey), so the same drive found again matches. */
  id: string;
  /** A copy of the drive as found, with its path thinned (enough to plan it again). */
  drive: SpiritedDrive;
  saved: boolean;
  savedAt?: number;
  /** "I drove it" presses. */
  drivenCount: number;
  lastDrivenAt?: number;
  /** The latest rating. */
  rating?: DriveRating;
  /** Epoch ms of the last change; also the version a change is based on (PUT base). */
  updatedAt: number;
}

/** GET /api/account/drives. */
export interface MyDrivesResponse {
  drives: MyDrive[];
}

/**
 * PUT /api/account/drives/:id {drive: MyDrive, base: number | null}, where base is the updatedAt of the copy the
 * change was made from (null: a new drive). Applied only if that is still the stored copy; otherwise `drive` is the
 * current copy (absent if it was removed) to redo the change on. Also DELETE ?base=N when the copy changed meanwhile.
 */
export interface PutMyDriveResponse {
  applied: boolean;
  drive?: MyDrive;
}

/** Most drives one account keeps (saved or driven). */
export const MAX_MY_DRIVES = 300;
/** Largest stored drive, bytes of JSON (a 1,500-point thinned route is ~150 KB). */
export const MAX_MY_DRIVE_BYTES = 160 * 1024;
/** Total stored drive JSON per account, bytes. */
export const MAX_USER_MY_DRIVES_BYTES = 8 * 1024 * 1024;
