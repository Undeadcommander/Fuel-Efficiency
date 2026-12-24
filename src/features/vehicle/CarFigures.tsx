/** The car's rated city, highway and combined figures. */
import { ratingSource } from '../../engine/vehicleData/confidence';
import type { VehicleProfile } from '../../shared/types';
import './CarFigures.css';

export function CarFigures({ vehicle, large }: { vehicle: VehicleProfile; large?: boolean }) {
  const source = ratingSource(vehicle);
  const rated = source === 'epa' ? 'EPA' : source === 'owner' ? 'Your' : 'Est.';
  return (
    <dl className={`car-figures ${large ? 'is-large' : ''}`}>
      {([['city', vehicle.ratedCityMpg], ['highway', vehicle.ratedHighwayMpg], ['combined', vehicle.ratedCombinedMpg]] as const).map(([name, value]) => (
        <div key={name}>
          <dt>
            {rated} {name}
          </dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}
