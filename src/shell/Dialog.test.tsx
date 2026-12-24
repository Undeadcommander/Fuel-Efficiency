// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { Dialog } from './Dialog';

afterEach(cleanup);

it('lies over the whole page, not inside the card it was opened from', () => {
  // A floating card is its own layer: inside it, the dialog would lie under the top bar and move with the card.
  const { unmount } = render(
    <aside className="ws-panel">
      <Dialog title="Rate this drive" onClose={() => undefined}>
        Text
      </Dialog>
    </aside>,
  );
  const dialog = screen.getByRole('dialog');
  expect(dialog.closest('.ws-panel')).toBeNull();
  expect(dialog.closest('.dlg-scrim')!.parentElement).toBe(document.body);
  unmount();
  expect(screen.queryByRole('dialog')).toBeNull();
});
