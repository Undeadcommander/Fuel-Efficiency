// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { F150_2019, MX5_2020 } from '../../../shared/fixtures/vehicles';
import { useAppStore } from '../../../state/store';
import { usePreferencesStore } from '../preferencesStore';
import { SafetyWeights } from './SafetyWeights';
import { SAFETY_STORAGE_KEY, useSafetyStore } from './safetyStore';

const bar = () => screen.getByRole('img', { name: /Safety weights:/ });

beforeEach(() => {
  window.localStorage.clear();
  usePreferencesStore.getState().setPreset('balanced');
  useSafetyStore.getState().resetImportance();
  useSafetyStore.getState().setHideHighRisk(false);
  useAppStore.setState({ vehicle: MX5_2020, setStep: vi.fn() });
});
afterEach(cleanup);

describe('SafetyWeights', () => {
  it("shows the preset's split in the bar and says where it came from", () => {
    render(<SafetyWeights />);
    expect(bar()).toHaveAccessibleName('Safety weights: Weather 35%, Traffic 25%, Light 20%, Road & car 20%');
    expect(screen.getByText('From Balanced preset')).toBeInTheDocument();
  });

  it('loads a different split when the drive preset changes', () => {
    render(<SafetyWeights />);
    act(() => {
      useSafetyStore.getState().setImportance('weather', 4);
      usePreferencesStore.getState().setPreset('twisties');
    });
    expect(screen.getByText('From Twisties preset')).toBeInTheDocument();
    expect(bar()).toHaveAccessibleName('Safety weights: Weather 35%, Traffic 15%, Light 20%, Road & car 30%');
  });

  it('re-weights live when a step changes (keyboard-operable radios), and resets', () => {
    render(<SafetyWeights />);
    const weather = screen.getByRole('group', { name: /Weather · 35%/ });
    fireEvent.click(within(weather).getByRole('radio', { name: 'Top' }));
    expect(screen.getByText('Adjusted')).toBeInTheDocument();
    expect(bar().getAttribute('aria-label')).toMatch(/Weather 56%/);
    expect(JSON.parse(window.localStorage.getItem(SAFETY_STORAGE_KEY)!).importance.weather).toBe(4);
    fireEvent.click(screen.getByRole('button', { name: 'Reset to Balanced' }));
    expect(bar()).toHaveAccessibleName('Safety weights: Weather 35%, Traffic 25%, Light 20%, Road & car 20%');
  });

  it('warns when every category is ignored', () => {
    render(<SafetyWeights />);
    for (const name of [/Weather ·/, /Traffic ·/, /Light ·/, /Road & car ·/]) {
      fireEvent.click(within(screen.getByRole('group', { name })).getByRole('radio', { name: 'Ignore' }));
    }
    expect(screen.getByText(/only flag severe hazards/)).toBeInTheDocument();
  });

  it('toggles hiding high-risk drives', () => {
    render(<SafetyWeights />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Hide high-risk drives' }));
    expect(useSafetyStore.getState().hideHighRisk).toBe(true);
  });

  it('says tires matter most and which tires it assumes', () => {
    const { rerender } = render(<SafetyWeights />);
    expect(screen.getByText(/Tires matter more than anything else for grip/)).toBeInTheDocument();
    expect(screen.getByText(/Stock tires: performance \(summer\), typical for a sports car/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Set your tires' }));
    expect(useAppStore.getState().setStep).toHaveBeenCalledWith('vehicle');
    useAppStore.setState({ vehicle: F150_2019 });
    rerender(<SafetyWeights />);
    expect(screen.getByText(/Stock tires: all-season/)).toBeInTheDocument();
  });
});
