/**
 * WORKSTREAM A owns src/features/vehicle/**. STUB: replace with the full picker
 * (EPA year/make/model/options cascade, VIN decode, manual entry).
 * Must call useAppStore's setVehicle(profile) when the user picks a car.
 */
import { useAppStore } from '../../state/store';
import { FIXTURE_VEHICLES } from '../../shared/fixtures/vehicles';

export function VehiclePicker() {
  const setVehicle = useAppStore((s) => s.setVehicle);
  return (
    <section className="card">
      <h2>Your car</h2>
      <p className="muted">Stub picker: choose a sample car.</p>
      <div className="row wrap gap-sm">
        {FIXTURE_VEHICLES.map((v) => (
          <button key={v.id} className="btn" onClick={() => setVehicle(v)}>
            {v.label}
          </button>
        ))}
      </div>
    </section>
  );
}
