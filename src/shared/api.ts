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

export type TileLayer = 'basemap' | 'basemap-night' | 'traffic-flow' | 'traffic-incidents';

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
export const MAX_DRIVES_PER_SEARCH = 5;
