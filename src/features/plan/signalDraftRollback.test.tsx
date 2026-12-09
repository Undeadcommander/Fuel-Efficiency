// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useAppStore } from '../../state/store';
import { SignalSettingsPanel } from './SignalSettingsPanel';

const initialStore = useAppStore.getState();
beforeEach(() => useAppStore.setState(initialStore, true));
afterEach(cleanup);

function setup() {
  render(<SignalSettingsPanel />);
  const num = screen.getByRole('spinbutton', { name: 'Lights are red percentage' });
  const slider = screen.getByRole('slider', { name: /Lights are red when I arrive/i });
  return { num, slider };
}

describe('SignalSettingsPanel: an abandoned number edit rolls back to the committed value', () => {
  it('Escape after clearing the field restores field, slider and label to the plan value', () => {
    const { num, slider } = setup();
    expect(useAppStore.getState().signals.redChance).toBe(0.4);
    fireEvent.focus(num);
    fireEvent.change(num, { target: { value: '8' } });
    expect(slider).toHaveValue('8');
    fireEvent.change(num, { target: { value: '' } });
    fireEvent.keyDown(num, { key: 'Escape' });
    expect(num).toHaveValue(40);
    expect(slider).toHaveValue('40');
    expect(screen.getByText('40%')).toBeInTheDocument();
    expect(useAppStore.getState().signals.redChance).toBe(0.4);
  });

  it('blurring an emptied field restores field, slider and label to the plan value', () => {
    const { num, slider } = setup();
    fireEvent.focus(num);
    fireEvent.change(num, { target: { value: '8' } });
    fireEvent.change(num, { target: { value: '' } });
    fireEvent.blur(num);
    expect(num).toHaveValue(40);
    expect(slider).toHaveValue('40');
    expect(screen.getByText('40%')).toBeInTheDocument();
    expect(useAppStore.getState().signals.redChance).toBe(0.4);
  });
});
