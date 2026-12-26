/** The top bar's dropdown for the car: which one it is, and another one without leaving the screen. */
import { useState } from 'react';
import { vehicleDisplayName } from '../../engine/vehicleData/modelNames';
import { carKey } from '../../engine/vehicleData/tuning';
import { CarIcon, PencilIcon } from '../../shell/menuIcons';
import { Unfold } from '../../shell/Unfold';
import { useAppStore } from '../../state/store';
import { CarChooser } from './CarChooser';
import { CarFigures } from './CarFigures';
import { FuelPrices } from './FuelPrices';
import { canUpdateCar, UpdateCar } from './UpdateCar';
import '../../shell/panelParts.css';
import './CarPanel.css';

export function CarPanel({ onDone }: { onDone: () => void }) {
  const vehicle = useAppStore((s) => s.vehicle);
  const setVehicle = useAppStore((s) => s.setVehicle);
  // A car entered by hand can also be corrected.
  const editable = vehicle !== undefined && canUpdateCar(vehicle);
  const [form, setForm] = useState<'change' | 'update' | undefined>(vehicle ? undefined : 'change');
  const toggle = (which: 'change' | 'update') => setForm(form === which ? undefined : which);
  return (
    <div className="car-drop stack">
      {vehicle ? (
        <>
          <h2 className="sr-only">{vehicleDisplayName(vehicle.selection.year, vehicle.selection.make, vehicle.selection.model)}</h2>
          <p className="muted">{[vehicle.selection.trim, vehicle.powertrain === 'electric' ? 'MPGe' : 'miles per gallon'].filter(Boolean).join(', ')}</p>
          <CarFigures vehicle={vehicle} large />
          <hr className="divider" />
          <FuelPrices vehicle={vehicle} />
          <div className="tb-foot">
            <button type="button" aria-expanded={form === 'change'} onClick={() => toggle('change')}>
              <CarIcon /> Change car
            </button>
            {editable && (
              <button type="button" aria-expanded={form === 'update'} onClick={() => toggle('update')}>
                <PencilIcon /> Update your car
              </button>
            )}
          </div>
        </>
      ) : (
        <h2>Choose your car</h2>
      )}
      <Unfold open={form === 'change'}>
        <div className="car-drop-form stack">
          {vehicle && <h3>Change car</h3>}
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
