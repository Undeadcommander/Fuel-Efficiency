/**
 * WORKSTREAM B (Part 2): TomTom call accounting, per UTC day and per anonymous client.
 *
 * The free tier is a budget of TomTom *calls* per day (2,500 routing + search transactions; map tiles have their
 * own larger allowance), not plans: one plan costs 2 routing calls (eco, fastest + alternatives) and a third
 * (thrilling) only for fun-leaning styles; an imported GPX route costs 1; a consumption-model retry or a 429 retry
 * adds one more each. Every HTTP attempt to TomTom is counted here, so the numbers match TomTom's dashboard.
 *
 * Who made a call comes from a request-scoped AsyncLocalStorage context set by `tomtomUsageContext()` (app.ts).
 * It works the same in Node and in Cloudflare Workers (nodejs_compat). Raw IPs are never stored or logged: a client
 * is an HMAC of its IP under `USAGE_HMAC_KEY` (or a random per-process secret in dev), truncated to 10 characters.
 * Memory is bounded (at most MAX_CLIENTS routing/search clients per day plus an overflow "other" bucket, and a
 * separate bounded map for tile-only clients), and counts reset at UTC midnight.
 *
 * Counts live in this process only. On Workers each isolate counts its own share (use `USAGE_HMAC_KEY` if you want
 * identical user ids across isolates when aggregating `[tomtom] call ...` log lines in Workers Logs).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { clientIp } from './rateLimit';

export type TomTomApi = 'routing' | 'search' | 'traffic' | 'tiles';

/** TomTom free tier: 2,500 non-tile transactions (routing + search + traffic incidents) per day. Override with TOMTOM_DAILY_CALL_BUDGET. */
export const DEFAULT_DAILY_CALL_BUDGET = 2500;
export const MAX_CLIENTS = 5000;
const OTHER = 'other';
const UNKNOWN = 'unknown';

interface ClientCounts {
  routing: number;
  search: number;
  /** Traffic Incident Details calls (spirited-drive conditions). */
  traffic: number;
  tiles: number;
}

interface DayState {
  day: string;
  totals: ClientCounts;
  clients: Map<string, ClientCounts>;
  /** Kept separate so tile-only map pans never evict routing/search users past MAX_CLIENTS. */
  tileClients: Map<string, number>;
}

export interface TomTomUsageSummary {
  /** UTC day, YYYY-MM-DD. */
  day: string;
  /** Non-tile (routing + search) calls allowed per day. */
  budget: number;
  /** Non-tile calls so far today. */
  callsToday: number;
  budgetUsedPct: number;
  totals: ClientCounts;
  activeUsers: number;
  /** Most non-tile calls any one user made today. */
  maxUserCalls: number;
  /** Average non-tile calls per active user today. */
  avgUserCalls: number;
  /** Top users by non-tile calls (anonymous ids). */
  callsPerUser: Array<{ user: string; calls: number } & ClientCounts>;
  /** Counts cover this server process (one isolate on Cloudflare Workers). */
  scope: 'process';
}

const ctx = new AsyncLocalStorage<{ user: string }>();
// Created on first use: Cloudflare Workers forbid generating random values in global scope.
let fallbackSecret: Buffer | undefined;
const hmacSecret = () => process.env.USAGE_HMAC_KEY?.trim() || (fallbackSecret ??= randomBytes(32));
let state: DayState = freshDay(utcDay(Date.now()));
let now: () => number = Date.now;

function utcDay(t: number): string {
  return new Date(t).toISOString().slice(0, 10);
}

function freshDay(day: string): DayState {
  return { day, totals: { routing: 0, search: 0, traffic: 0, tiles: 0 }, clients: new Map(), tileClients: new Map() };
}

const nonTile = (c: ClientCounts) => c.routing + c.search + c.traffic;

export function dailyCallBudget(): number {
  const n = Number(process.env.TOMTOM_DAILY_CALL_BUDGET);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_DAILY_CALL_BUDGET;
}

/** Anonymous, stable id for a client address (never reversible to the IP). */
export function anonymizeClient(ip: string | undefined): string {
  if (!ip) return UNKNOWN;
  return createHmac('sha256', hmacSecret()).update(ip).digest('base64url').slice(0, 10);
}

/** Same client address the rate limiter uses (Cloudflare's header only when the Worker build trusts it). */
export function clientAddress(req: Request): string | undefined {
  return clientIp(req);
}

/** Express middleware: tags everything the request does (including TomTom calls) with its anonymous client id. */
export function tomtomUsageContext() {
  return (req: Request, _res: Response, next: NextFunction) => ctx.run({ user: anonymizeClient(clientAddress(req)) }, next);
}

/** Anonymous client id for the active HTTP request (used to scope same-user in-flight deduplication safely). */
export function currentUsageUser(): string | undefined {
  return ctx.getStore()?.user;
}

/** Run `fn` as `user` (tests, or callers outside an HTTP request). */
export function withUsageUser<T>(user: string, fn: () => T): T {
  return ctx.run({ user }, fn);
}

function rollover(t: number): DayState {
  const day = utcDay(t);
  if (state.day !== day) state = freshDay(day);
  return state;
}

/** Counts one TomTom HTTP attempt for the current request's client and logs routing/search calls. */
export function recordTomTomCall(api: TomTomApi): void {
  const t = now();
  const s = rollover(t);
  let user = ctx.getStore()?.user ?? UNKNOWN;
  s.totals[api] += 1;
  // Tiles come in bursts of dozens per map pan and have their own allowance: counted, summarized, not logged per call.
  if (api === 'tiles') {
    if (!s.tileClients.has(user) && s.tileClients.size >= MAX_CLIENTS) user = OTHER;
    s.tileClients.set(user, (s.tileClients.get(user) ?? 0) + 1);
    return;
  }
  if (!s.clients.has(user) && s.clients.size >= MAX_CLIENTS) user = OTHER;
  const c = s.clients.get(user) ?? { routing: 0, search: 0, traffic: 0, tiles: 0 };
  c[api] += 1;
  s.clients.set(user, c);
  const budget = dailyCallBudget();
  const total = nonTile(s.totals);
  console.info(
    `[tomtom] call api=${api} day=${s.day} user=${user} userCallsToday=${nonTile(c)} totalCallsToday=${total} ` +
      `activeUsers=${s.clients.size} budget=${budget} budgetUsedPct=${Math.round((total / budget) * 1000) / 10}`,
  );
}

/** Safe summary for /api/usage: totals and per-user counts under anonymous ids. No IPs, no keys. */
export function tomtomUsageSummary(top = 20): TomTomUsageSummary {
  const s = rollover(now());
  const budget = dailyCallBudget();
  const callsToday = nonTile(s.totals);
  const merged = new Map<string, ClientCounts>();
  for (const [user, c] of s.clients) merged.set(user, { ...c, tiles: s.tileClients.get(user) ?? 0 });
  for (const [user, tiles] of s.tileClients) {
    if (!merged.has(user)) merged.set(user, { routing: 0, search: 0, traffic: 0, tiles });
  }
  const users = [...merged.entries()].map(([user, c]) => ({ user, calls: nonTile(c), ...c }));
  users.sort((a, b) => b.calls - a.calls || b.tiles - a.tiles);
  const active = users.filter((u) => u.calls > 0);
  return {
    day: s.day,
    budget,
    callsToday,
    budgetUsedPct: Math.round((callsToday / budget) * 1000) / 10,
    totals: { ...s.totals },
    activeUsers: active.length,
    maxUserCalls: users[0]?.calls ?? 0,
    avgUserCalls: active.length ? Math.round((callsToday / active.length) * 10) / 10 : 0,
    callsPerUser: users.slice(0, Math.max(0, top)),
    scope: 'process',
  };
}

/** Test hook: clear counts and optionally swap the clock. */
export function resetTomTomUsage(clock: () => number = Date.now): void {
  now = clock;
  state = freshDay(utcDay(now()));
}
