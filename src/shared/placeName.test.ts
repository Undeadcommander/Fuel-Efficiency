import { describe, expect, it } from 'vitest';
import { shortPlace } from './placeName';

describe('shortPlace', () => {
  it('names a street address by its town and a place by its own name', () => {
    expect(shortPlace('123 Main St, Los Gatos, CA 95030')).toBe('Los Gatos');
    expect(shortPlace('Santa Cruz, CA')).toBe('Santa Cruz');
    expect(shortPlace('Alice’s Restaurant, Woodside, CA')).toBe('Alice’s Restaurant');
  });
  it('drops the detail in parentheses and keeps coordinates whole', () => {
    expect(shortPlace('Current location (Main St, Los Gatos)')).toBe('Current location');
    expect(shortPlace('37.22, -121.98')).toBe('37.22, -121.98');
    expect(shortPlace(undefined)).toBe('');
  });
});
