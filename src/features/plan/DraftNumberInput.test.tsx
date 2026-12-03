// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DraftNumberInput } from './DraftNumberInput';

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('DraftNumberInput', () => {
  it('cancels an unsaved edit on Escape, restores the committed value, and bubbles Escape', () => {
    vi.useFakeTimers();
    const onCommit = vi.fn();
    const onParentKeyDown = vi.fn();

    render(
      <div onKeyDown={onParentKeyDown}>
        <DraftNumberInput aria-label="Test number" value={40} min={0} max={100} debounceMs={700} onCommit={onCommit} />
      </div>,
    );

    const input = screen.getByRole('spinbutton', { name: 'Test number' });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '75' } });
    expect(input).toHaveValue(75);

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue(40);
    expect(onCommit).not.toHaveBeenCalled();
    expect(onParentKeyDown).toHaveBeenCalledTimes(1);

    // Pending debounce timer and subsequent blur must not commit the cancelled edit.
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    fireEvent.blur(input);
    expect(onCommit).not.toHaveBeenCalled();
    expect(input).toHaveValue(40);
  });

  it('commits an unsaved edit on unmount', () => {
    vi.useFakeTimers();
    const onCommit = vi.fn();
    const { unmount } = render(
      <DraftNumberInput aria-label="Test number" value={30} min={0} max={300} debounceMs={700} onCommit={onCommit} />,
    );

    const input = screen.getByRole('spinbutton', { name: 'Test number' });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '85' } });
    expect(onCommit).not.toHaveBeenCalled();

    unmount();
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(85);

    // Advancing timers after unmount does not trigger a duplicate commit.
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it('reverts empty text on blur to the committed value without calling onCommit', () => {
    const onCommit = vi.fn();
    render(<DraftNumberInput aria-label="Test number" value={40} min={0} max={100} onCommit={onCommit} />);

    const input = screen.getByRole('spinbutton', { name: 'Test number' });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '' } });
    expect(input).toHaveValue(null);

    fireEvent.blur(input);
    expect(input).toHaveValue(40);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('does not commit on unmount after empty text was reverted on blur', () => {
    const onCommit = vi.fn();
    const { unmount } = render(<DraftNumberInput aria-label="Test number" value={40} min={0} max={100} onCommit={onCommit} />);

    const input = screen.getByRole('spinbutton', { name: 'Test number' });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    expect(onCommit).not.toHaveBeenCalled();

    unmount();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('clamps out-of-range values to [min, max] on draft, Enter, and blur', () => {
    const onCommit = vi.fn();
    const onDraft = vi.fn();
    render(<DraftNumberInput aria-label="Test number" value={30} min={0} max={300} onCommit={onCommit} onDraft={onDraft} />);

    const input = screen.getByRole('spinbutton', { name: 'Test number' });

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '-25' } });
    expect(onDraft).toHaveBeenLastCalledWith(0);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onCommit).toHaveBeenLastCalledWith(0);
    expect(input).toHaveValue(0);

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: '900' } });
    expect(onDraft).toHaveBeenLastCalledWith(300);
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenLastCalledWith(300);
    expect(input).toHaveValue(300);
  });
});
