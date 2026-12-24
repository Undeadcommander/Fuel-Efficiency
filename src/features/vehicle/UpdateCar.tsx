/** "Update your car": the owner's own entry again, as they typed it, to correct or complete. */
import { carKey } from '../../engine/vehicleData/tuning';
import type { VehicleProfile } from '../../shared/types';
import { useOwnerData } from '../../state/ownerData';
import { useAppStore } from '../../state/store';
import { manualInputFrom } from './CarChooser';
import { ManualEntry } from './ManualEntry';

/** Only a car entered by hand is the owner's to edit; the others come from the EPA's list. */
export const canUpdateCar = (v: VehicleProfile) => v.selection.source === 'manual';

export function UpdateCar({ vehicle, onDone }: { vehicle: VehicleProfile; onDone: (save: () => void) => void }) {
  return (
    <ManualEntry
      prefill={vehicle.buildInput?.manual ?? manualInputFrom(vehicle)}
      submitLabel="Save changes"
      onPick={(profile) =>
        onDone(() => {
          useAppStore.getState().setVehicle(profile);
          // A corrected name is still the same car: its tuning and fuel log follow.
          useOwnerData.getState().renameCar(carKey(vehicle), carKey(profile));
        })
      }
    />
  );
}
