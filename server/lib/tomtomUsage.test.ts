import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import {
  anonymizeClient,
  DEFAULT_DAILY_CALL_BUDGET,
  MAX_CLIENTS,
  recordTomTomCall,
  resetTomTomUsage,
  tomtomUsageContext,
  tomtomUsageSummary,
  withUsageUser,
} from './tomtomUsage';

describe('tomtomUsage', () => {
  let infoSpy: ReturnType<typeof vi.spyOn>;
  const prevBudget = process.env.TOMTOM_DAILY_CALL_BUDGET;

  beforeEach(() => {
    resetTomTomUsage();
    infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    infoSpy.mockRestore();
    if (prevBudget === undefined) delete process.env.TOMTOM_DAILY_CALL_BUDGET;
    else process.env.TOMTOM_DAILY_CALL_BUDGET = prevBudget;
  });

  it('counts calls per user per UTC day', () => {
    withUsageUser('u1', () => {
      recordTomTomCall('routing');
      recordTomTomCall('routing');
      recordTomTomCall('routing');
    });
    withUsageUser('u2', () => {
      recordTomTomCall('routing');
      recordTomTomCall('search');
    });

    const summary = tomtomUsageSummary();
    expect(summary.callsToday).toBe(5);
    expect(summary.activeUsers).toBe(2);
    expect(summary.maxUserCalls).toBe(3);
    expect(summary.callsPerUser[0]).toEqual({
      user: 'u1',
      calls: 3,
      routing: 3,
      search: 0,
      traffic: 0,
      tiles: 0,
    });
    expect(summary.totals).toEqual({ routing: 4, search: 1, traffic: 0, tiles: 0 });
    expect(summary.avgUserCalls).toBe(2.5);
    expect(summary.budget).toBe(2500);
    expect(summary.budgetUsedPct).toBe(0.2);
  });

  it('counts tiles in totals and per user without incrementing callsToday or logging, while logging routing/search', () => {
    withUsageUser('u1', () => recordTomTomCall('tiles'));

    expect(infoSpy).not.toHaveBeenCalled();
    let summary = tomtomUsageSummary();
    expect(summary.totals.tiles).toBe(1);
    expect(summary.callsToday).toBe(0);
    expect(summary.callsPerUser[0]).toEqual({
      user: 'u1',
      calls: 0,
      routing: 0,
      search: 0,
      traffic: 0,
      tiles: 1,
    });

    withUsageUser('u1', () => recordTomTomCall('routing'));
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy.mock.calls[0]?.[0]).toMatch(
      /^\[tomtom\] call api=routing day=\d{4}-\d{2}-\d{2} user=u1 userCallsToday=1 totalCallsToday=1 activeUsers=1 budget=2500 budgetUsedPct=0/,
    );

    withUsageUser('u1', () => recordTomTomCall('search'));
    expect(infoSpy).toHaveBeenCalledTimes(2);
    expect(infoSpy.mock.calls[1]?.[0]).toMatch(
      /^\[tomtom\] call api=search day=\d{4}-\d{2}-\d{2} user=u1 userCallsToday=2 totalCallsToday=2 activeUsers=1 budget=2500 budgetUsedPct=0\.1/,
    );

    summary = tomtomUsageSummary();
    expect(summary.callsToday).toBe(2);
    expect(summary.totals).toEqual({ routing: 1, search: 1, traffic: 0, tiles: 1 });
  });

  it('resets counts on UTC day rollover', () => {
    let clock = Date.parse('2026-12-04T23:59:00Z');
    resetTomTomUsage(() => clock);

    withUsageUser('u1', () => {
      recordTomTomCall('routing');
      recordTomTomCall('search');
    });
    expect(tomtomUsageSummary().day).toBe('2026-12-04');
    expect(tomtomUsageSummary().callsToday).toBe(2);

    clock = Date.parse('2026-12-05T00:01:00Z');
    const summary = tomtomUsageSummary();
    expect(summary.day).toBe('2026-12-05');
    expect(summary.callsToday).toBe(0);
  });

  it('respects TOMTOM_DAILY_CALL_BUDGET and falls back to 2500 on invalid values', () => {
    process.env.TOMTOM_DAILY_CALL_BUDGET = '1000';
    expect(tomtomUsageSummary().budget).toBe(1000);

    process.env.TOMTOM_DAILY_CALL_BUDGET = 'abc';
    expect(tomtomUsageSummary().budget).toBe(DEFAULT_DAILY_CALL_BUDGET);
    expect(tomtomUsageSummary().budget).toBe(2500);
  });

  it('bounds client memory at MAX_CLIENTS and pools extra users under other', () => {
    for (let i = 0; i < MAX_CLIENTS + 50; i++) {
      withUsageUser(`user-${i}`, () => recordTomTomCall('routing'));
    }

    const summary = tomtomUsageSummary(MAX_CLIENTS + 10);
    expect(summary.activeUsers).toBe(MAX_CLIENTS + 1);
    const other = summary.callsPerUser.find((u) => u.user === 'other');
    expect(other).toBeDefined();
    expect(other?.calls).toBe(50);
  });

  it('keeps tile-only clients from evicting routing/search users or inflating activeUsers', () => {
    for (let i = 0; i < MAX_CLIENTS + 20; i++) {
      withUsageUser(`tile-only-${i}`, () => recordTomTomCall('tiles'));
    }
    withUsageUser('router-1', () => recordTomTomCall('routing'));

    const summary = tomtomUsageSummary();
    expect(summary.activeUsers).toBe(1);
    expect(summary.callsToday).toBe(1);
    expect(summary.totals.tiles).toBe(MAX_CLIENTS + 20);
    expect(summary.callsPerUser[0]).toEqual({ user: 'router-1', calls: 1, routing: 1, search: 0, traffic: 0, tiles: 0 });
  });

  it('attributes calls outside any request context to unknown', () => {
    recordTomTomCall('routing');
    const summary = tomtomUsageSummary();
    expect(summary.callsPerUser).toHaveLength(1);
    expect(summary.callsPerUser[0]?.user).toBe('unknown');
  });

  it('anonymizeClient produces deterministic 10-char ids without leaking IPs', () => {
    const id1a = anonymizeClient('203.0.113.10');
    const id1b = anonymizeClient('203.0.113.10');
    const id2 = anonymizeClient('203.0.113.11');

    expect(id1a).toBe(id1b);
    expect(id1a).not.toBe(id2);
    expect(id1a).toHaveLength(10);
    expect(id2).toHaveLength(10);
    expect(id1a).not.toContain('203.0.113.10');
    expect(anonymizeClient(undefined)).toBe('unknown');
  });

  it('serves GET /api/usage with no-store and never exposes raw IPs', async () => {
    const helperApp = express();
    helperApp.use(tomtomUsageContext());
    helperApp.get('/trigger', (_req, res) => {
      recordTomTomCall('search');
      res.json({ ok: true });
    });

    const helperServer = helperApp.listen(0);
    await new Promise<void>((r) => helperServer.once('listening', () => r()));
    const helperBase = `http://127.0.0.1:${(helperServer.address() as AddressInfo).port}`;

    const appServer = createApp().listen(0);
    await new Promise<void>((r) => appServer.once('listening', () => r()));
    const appBase = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;

    try {
      const triggerRes = await fetch(`${helperBase}/trigger`);
      expect(triggerRes.status).toBe(200);

      const directSummary = tomtomUsageSummary();
      expect(directSummary.callsPerUser).toHaveLength(1);
      const recordedUser = directSummary.callsPerUser[0]?.user ?? '';
      expect(recordedUser).toHaveLength(10);
      expect(recordedUser).not.toContain('127.0.0.1');
      expect(recordedUser).not.toContain('::1');
      expect(recordedUser).not.toContain('::ffff:');

      const usageRes = await fetch(`${appBase}/api/usage`);
      expect(usageRes.status).toBe(200);
      expect(usageRes.headers.get('cache-control')).toBe('no-store');
      expect(usageRes.headers.get('content-type')).toMatch(/json/);

      const rawText = await usageRes.text();
      expect(rawText).not.toContain('127.0.0.1');
      expect(rawText).not.toContain('::1');
      expect(rawText).not.toContain('::ffff:');

      const body = JSON.parse(rawText);
      expect(body).toEqual(
        expect.objectContaining({
          day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
          budget: 2500,
          callsToday: 1,
          scope: 'process',
        }),
      );
      expect(Array.isArray(body.callsPerUser)).toBe(true);
    } finally {
      await new Promise<void>((r) => helperServer.close(() => r()));
      await new Promise<void>((r) => appServer.close(() => r()));
    }
  });
});
