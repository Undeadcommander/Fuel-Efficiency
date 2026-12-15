import { describe, expect, it } from 'vitest';
import { DRIVE_PRESETS } from '../../engine/drives/preferences';
import { DEFAULT_IMPORTANCE } from '../../engine/drives/safety/weights';
import { changedSettingsCount } from './prefsDiff';

const twisties = DRIVE_PRESETS.find((p) => p.id === 'twisties')!.prefs;

describe('changedSettingsCount', () => {
  it('is zero on an untouched preset', () => {
    expect(changedSettingsCount(twisties, 'twisties', DEFAULT_IMPORTANCE)).toBe(0);
  });

  it('counts each road setting and safety category moved off the preset', () => {
    const prefs = { ...twisties, hills: 'flat' as const, maxMinutes: 60 };
    expect(changedSettingsCount(prefs, 'twisties', DEFAULT_IMPORTANCE)).toBe(2);
    expect(changedSettingsCount(prefs, 'twisties', { ...DEFAULT_IMPORTANCE, weather: 4, light: 0 })).toBe(4);
  });

  it('compares with the base preset, not the default one', () => {
    expect(changedSettingsCount(twisties, 'balanced', DEFAULT_IMPORTANCE)).toBeGreaterThan(0);
  });
});
