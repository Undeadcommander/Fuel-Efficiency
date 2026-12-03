/** Live /api/routes candidates (TomTom + OSM controls) saved for regression tests. Test-only data. */
import type { RouteCandidate } from '../../../shared/types';
import freeway from './freeway.json';
import paloAlto from './palo_alto.json';
import ruralVt from './rural_vt.json';
import sfDowntown from './sf_downtown.json';

export const REAL_ROUTES: Record<'sf_downtown' | 'palo_alto' | 'freeway' | 'rural_vt', RouteCandidate> = {
  sf_downtown: sfDowntown as unknown as RouteCandidate,
  palo_alto: paloAlto as unknown as RouteCandidate,
  freeway: freeway as unknown as RouteCandidate,
  rural_vt: ruralVt as unknown as RouteCandidate,
};
