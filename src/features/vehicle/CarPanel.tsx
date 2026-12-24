/** The top bar's dropdown for the car: which one it is, and another one without leaving the screen. */
import { useState } from 'react';
import { vehicleDisplayName } from '../../engine/vehicleData/modelNames';
import { carKey } from '../../engine/vehicleData/tuning';
import { Unfold } from '../../shell/Unfold';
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
  const toggle = (which: 'change' | 'update') => setForm(form === which ? undefined : which);
  return (
    <div className="car-drop stack">
      {vehicle ? (
        <>
          <div>
            <h2>
              {vehicleDisplayName(vehicle.selection.year, vehicle.selection.make, vehicle.selection.model)}
            </h2>
            {vehicle.selection.trim && <p className="muted">{vehicle.selection.trim}</p>}
          </div>
          <CarFigures vehicle={vehicle} />
          {editable && (
            <div className="car-drop-actions">
              <button type="button" className="btn" aria-expanded={form === 'change'} onClick={() => toggle('change')}>
                Change car
              </button>
              <button type="button" className="btn" aria-expanded={form === 'update'} onClick={() => toggle('update')}>
                Update your car
              </button>
            </div>
          )}
        </>
      ) : (
        <h2>Choose your car</h2>
      )}
      <Unfold open={form === 'change'}>
        <div className="car-drop-form stack">
          {vehicle && (
            <>
              <hr className="divider" />
              <h3>Change car</h3>
            </>
          )}
          <CarChooser
            vehicle={vehicle}
            onPick={(profile) => {
              setVehicle(profile);
              onDone();
            }}
          />
        </div>
      </Unfold>
      {vehicle && (
        <Unfold open={form === 'update'}>
          <div className="car-drop-form stack">
            <hr className="divider" />
            <h3>Update your car</h3>
            <UpdateCar
              key={carKey(vehicle)}
              vehicle={vehicle}
              onDone={(save) => {
                save();
                onDone();
              }}
            />
          </div>
        </Unfold>
      )}
    </div>
  );
}
