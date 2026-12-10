/** VIN -> NHTSA decode -> matching fueleconomy.gov listings. */
import { useEffect, useId, useMemo, useState } from 'react';
import { api } from '../../api/client';
import { displayModelNames, shortBodyClass } from '../../engine/vehicleData/modelNames';
import { type ManualVehicleInput, buildVehicleProfile } from '../../engine/vehicleProfile';
import type { VehicleOption } from '../../shared/api';
import type { EpaVehicleRecord, VehicleProfile } from '../../shared/types';
import { useRequest } from './useRequest';
import { menuKeys, peekCached, vehicleMenus } from './vehicleApi';
import { manualFromVin, normalizeVinInput, vinProblem } from './vehicleUi';

interface Props {
  onPick: (profile: VehicleProfile) => void;
  /** Switch to manual entry, pre-filled with what the VIN told us. */
  onManual: (prefill: Partial<ManualVehicleInput>) => void;
}

export function VinDecoder({ onPick, onManual }: Props) {
  const inputId = useId();
  const hintId = useId();
  const [vin, setVin] = useState('');
  const [touched, setTouched] = useState(false);
  const [submitted, setSubmitted] = useState<string | undefined>();
  const [chosen, setChosen] = useState<number | undefined>();

  const decode = useRequest(submitted ? `vin|${submitted}` : undefined, (s) => api.decodeVin(submitted!, s));
  const record = useRequest(
    chosen ? `vehicle|${chosen}` : undefined,
    (_s, refresh) => vehicleMenus.vehicle(chosen!, refresh, decode.status === 'ready' ? decode.data.year : undefined),
    () => peekCached<EpaVehicleRecord>(menuKeys.vehicle(String(chosen))),
  );
  const problem = vinProblem(vin);
  // Options from several EPA models need the (tidied, collision-free) model name to tell them apart.
  const modelNames = useMemo(() => {
    if (decode.status !== 'ready') return undefined;
    const models = [...new Set(decode.data.options.map((o) => o.model).filter((m): m is string => !!m))];
    return models.length > 1 ? displayModelNames(decode.data.make ?? '', models) : undefined;
  }, [decode]);
  const optionLabel = (o: VehicleOption) => {
    const name = o.model ? modelNames?.get(o.model) : undefined;
    return name ? `${name} · ${o.label}` : o.label;
  };

  useEffect(() => {
    if (record.status !== 'ready' || !submitted) return;
    // EPA listings carry no horsepower; the VIN decode often does.
    const d = decode.status === 'ready' ? decode.data : undefined;
    const facts = d && { horsepower: d.horsepower, displacementL: d.displacementL, cylinders: d.cylinders, turbo: d.turbo, driveType: d.driveType };
    const profile = buildVehicleProfile(record.data, facts);
    onPick({ ...profile, selection: { ...profile.selection, source: 'vin', vin: submitted } });
    // Only when a new record arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record.status === 'ready' ? record.data.id : undefined]);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (problem) return;
    setChosen(undefined);
    setSubmitted(vin);
  };

  return (
    <div className="stack">
      <form className="vp-vin-form" onSubmit={submit} noValidate>
        <div className="field grow">
          <label htmlFor={inputId}>Vehicle identification number (VIN)</label>
          <input
            id={inputId}
            className="input mono vp-vin-input"
            value={vin}
            onChange={(e) => setVin(normalizeVinInput(e.target.value))}
            onBlur={() => setTouched(true)}
            placeholder="e.g. 1HGCM82633A004352"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            inputMode="text"
            aria-invalid={touched && problem ? true : undefined}
            aria-describedby={hintId}
          />
          <span id={hintId} className={touched && problem ? 'vp-field-error' : 'subtle'}>
            {touched && problem ? problem : 'Find it at the base of the windshield, on the driver door jamb, or on your registration.'}
          </span>
        </div>
        <button type="submit" className="btn primary" disabled={decode.status === 'loading'}>
          {decode.status === 'loading' ? <span className="spinner" aria-hidden /> : null}
          Decode
        </button>
      </form>

      {decode.status === 'loading' && (
        <p className="subtle" role="status">
          Asking NHTSA about this VIN…
        </p>
      )}
      {decode.status === 'error' && (
        <div className="alert danger" role="alert">
          <span className="grow">{decode.error}</span>
          <button type="button" className="btn sm" onClick={decode.retry}>
            Retry
          </button>
        </div>
      )}

      {decode.status === 'ready' && (
        <div className="panel stack">
          <div>
            <div className="eyebrow">Decoded</div>
            <strong className="vp-decoded-name">
              {[decode.data.year, decode.data.make, decode.data.model, decode.data.trim].filter(Boolean).join(' ')}
            </strong>
            <div className="subtle">
              {[
                shortBodyClass(decode.data.bodyClass),
                decode.data.displacementL ? `${decode.data.displacementL.toFixed(1)} L` : undefined,
                decode.data.cylinders ? `${decode.data.cylinders} cyl` : undefined,
                decode.data.horsepower ? `${Math.round(decode.data.horsepower)} hp` : undefined,
                decode.data.fuelType,
                decode.data.driveType,
              ]
                .filter(Boolean)
                .join(' · ')}
            </div>
          </div>
          {decode.data.warnings?.map((w) => (
            <div key={w} className="alert warn">
              {w}
            </div>
          ))}

          {decode.data.options.length > 0 ? (
            <fieldset className="vp-options">
              <legend className="label">Pick the matching EPA listing</legend>
              {decode.data.options.map((o) => (
                <label key={o.id} className={`vp-option ${chosen === o.id ? 'selected' : ''}`}>
                  <input type="radio" name="vin-option" value={o.id} checked={chosen === o.id} onChange={() => setChosen(o.id)} />
                  <span className="grow">{optionLabel(o)}</span>
                  {chosen === o.id && record.status === 'loading' && <span className="spinner" aria-hidden />}
                </label>
              ))}
            </fieldset>
          ) : null}

          {record.status === 'error' && (
            <div className="alert danger" role="alert">
              <span className="grow">Couldn't load that listing: {record.error}</span>
              <button type="button" className="btn sm" onClick={record.retry}>
                Retry
              </button>
            </div>
          )}

          <div className="row wrap gap-sm">
            <button type="button" className="btn" onClick={() => onManual(manualFromVin(decode.data))}>
              {decode.data.options.length ? 'None of these: enter details manually' : 'Enter it manually'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
