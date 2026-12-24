/** The top bar's dropdown for the car: which one it is, and another one without leaving the screen. */
import { useState } from 'react';
import { useAppStore } from '../../state/store';
import { CarChooser } from './CarChooser';
import { CarFigures } from './CarFigures';
import { canUpdateCar, UpdateCar } from './UpdateCar';
import './CarPanel.css';

export function CarPanel({ onDone }: { onDone: () => void }) {
  const vehicle = useAppStore((s) => s.vehicle);
  const setVehicle = useAppStore((s) => s.setVehicle);
  // A car entered by hand can also be edited, so there the user says which; any other goes straight to the chooser.
  const editable = vehicle !== undefined && canUpdateCar(vehicle);
  const [form, setForm] = useState<'change' | 'update' | undefined>(editable ? undefined : 'change');
  return (
    <div className="car-drop stack">
      {vehicle ? (
        <>
          <div>
            <h2>
              {vehicle.selection.year} {vehicle.selection.make} {vehicle.selection.model}
            </h2>
            {vehicle.selection.trim && <p className="muted">{vehicle.selection.trim}</p>}
          </div>
          <CarFigures vehicle={vehicle} />
          {editable && (
            <div className="car-drop-actions">
              <button type="button" className="btn" aria-expanded={form === 'change'} onClick={() => setForm(form === 'change' ? undefined : 'change')}>
                Change car
              </button>
              <button type="button" className="btn" aria-expanded={form === 'update'} onClick={() => setForm(form === 'update' ? undefined : 'update')}>
                Update your car
              </button>
            </div>
          )}
          {form && <hr className="divider" />}
          {form && <h3>{form === 'change' ? 'Change car' : 'Update your car'}</h3>}
        </>
      ) : (
        <h2>Choose your car</h2>
      )}
      {form === 'change' && (
        <CarChooser
          vehicle={vehicle}
          onPick={(profile) => {
            setVehicle(profile);
            onDone();
          }}
        />
      )}
      {form === 'update' && vehicle && <UpdateCar vehicle={vehicle} onDone={onDone} />}
    </div>
  );
}
