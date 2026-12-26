/** "Choose your car", or corrections to the one entered by hand, as a page inside the card it was opened from. */
import '../../styles/later.css';
import { useEffect, useId, useRef } from 'react';
import type { VehicleProfile } from '../../shared/types';
import { ChevronLeft } from '../../shell/icons';
import { useAppStore } from '../../state/store';
import { CarChooser } from './CarChooser';
import { UpdateCar } from './UpdateCar';

export function CarPane({
  update,
  back,
  onClose,
}: {
  update?: boolean;
  /** What the way back leads to. Left out where the card has its own. */
  back?: string;
  /** `save` puts the picked car in place; left out when the car stays as it is. */
  onClose: (save?: () => void) => void;
}) {
  const vehicle = useAppStore((s) => s.vehicle);
  const setVehicle = useAppStore((s) => s.setVehicle);
  const titleId = useId();
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus({ preventScroll: true }), []);
  const pick = (profile: VehicleProfile) => onClose(() => setVehicle(profile));
  const editing = update && vehicle;
  return (
    <section
      className="car-pane"
      aria-labelledby={titleId}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        onClose();
      }}
    >
      {back && (
        <button type="button" className="ws-back" onClick={() => onClose()}>
          <ChevronLeft size={18} /> {back}
        </button>
      )}
      <div>
        <h2 id={titleId} className="ws-title" tabIndex={-1} ref={title} data-peek>
          {editing ? 'Update your car' : vehicle ? 'Change car' : 'Choose your car'}
        </h2>
        <p className="muted">
          {editing ? 'Correct a detail, or add its real MPG and specs for sharper advice.' : 'Any car, any year. The advice is worked out for its weight, shape and engine.'}
        </p>
      </div>
      {editing ? <UpdateCar vehicle={vehicle} onDone={onClose} /> : <CarChooser vehicle={vehicle} onPick={pick} />}
    </section>
  );
}
