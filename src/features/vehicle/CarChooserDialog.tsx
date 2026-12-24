/** "Choose your car", or corrections to the one entered by hand, over any screen. */
import { Dialog } from '../../shell/Dialog';
import { useAppStore } from '../../state/store';
import { CarChooser } from './CarChooser';
import { UpdateCar } from './UpdateCar';

export function CarChooserDialog({ update, onClose }: { update?: boolean; onClose: () => void }) {
  const vehicle = useAppStore((s) => s.vehicle);
  const setVehicle = useAppStore((s) => s.setVehicle);
  if (update && vehicle)
    return (
      <Dialog title="Update your car" intro="Correct a detail, or add its real MPG and specs for sharper advice." wide onClose={onClose}>
        <UpdateCar vehicle={vehicle} onDone={onClose} />
      </Dialog>
    );
  return (
    <Dialog title={vehicle ? 'Change car' : 'Choose your car'} intro="Any car, any year. The advice is worked out for its weight, shape and engine." wide onClose={onClose}>
      <CarChooser
        vehicle={vehicle}
        onPick={(profile) => {
          setVehicle(profile);
          onClose();
        }}
      />
    </Dialog>
  );
}
