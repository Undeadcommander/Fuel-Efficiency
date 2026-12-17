/** Year -> Make -> Model -> Option cascade over fueleconomy.gov. */
import { useEffect, useId, useMemo, useState } from 'react';
import { buildVehicleProfile } from '../../engine/vehicleProfile';
import { displayModelName, displayModelNames } from '../../engine/vehicleData/modelNames';
import type { VehicleOption } from '../../shared/api';
import type { EpaVehicleRecord, ManualVehicleInput, VehicleProfile } from '../../shared/types';
import { type RequestState, useRequest } from './useRequest';
import { menuKeys, peekCached, prefetch, vehicleMenus } from './vehicleApi';

interface Props {
  /** Pre-fill from the current car when it came from the EPA list. */
  initial?: VehicleProfile['selection'];
  onPick: (profile: VehicleProfile) => void;
  /** Switch to manual entry (offered when a fueleconomy.gov lookup fails), pre-filled with what was chosen so far. */
  onManual?: (prefill: Partial<ManualVehicleInput>) => void;
}

export function FindByModel({ initial, onPick, onManual }: Props) {
  const fromEpa = initial?.source === 'epa' ? initial : undefined;
  const [year, setYear] = useState<string>(fromEpa ? String(fromEpa.year) : '');
  const [make, setMake] = useState<string>(fromEpa?.make ?? '');
  const [model, setModel] = useState<string>(fromEpa?.epaModel ?? fromEpa?.model ?? '');
  const [optionId, setOptionId] = useState<string>(fromEpa?.epaId ? String(fromEpa.epaId) : '');
  const [loadId, setLoadId] = useState<string | undefined>();

  const years = useRequest(
    'years',
    (_s, refresh) => vehicleMenus.years(refresh),
    () => peekCached<number[]>(menuKeys.years()),
  );
  const makes = useRequest(
    year ? `makes|${year}` : undefined,
    (_s, refresh) => vehicleMenus.makes(Number(year), refresh),
    () => peekCached<string[]>(menuKeys.makes(year)),
  );
  const models = useRequest(
    year && make ? `models|${year}|${make}` : undefined,
    (_s, refresh) => vehicleMenus.models(Number(year), make, refresh),
    () => peekCached<string[]>(menuKeys.models(year, make)),
  );
  const options = useRequest(
    year && make && model ? `options|${year}|${make}|${model}` : undefined,
    (_s, refresh) => vehicleMenus.options(Number(year), make, model, refresh),
    () => peekCached<VehicleOption[]>(menuKeys.options(year, make, model)),
  );
  const record = useRequest(
    loadId,
    (_s, refresh) => vehicleMenus.vehicle(Number(loadId), refresh, year ? Number(year) : undefined),
    () => peekCached<EpaVehicleRecord>(menuKeys.vehicle(String(loadId))),
  );

  // Warm the next menu in the cascade so the next dropdown opens instantly.
  useEffect(() => {
    if (year) prefetch(() => vehicleMenus.makes(Number(year)));
  }, [year]);
  useEffect(() => {
    if (year && make) prefetch(() => vehicleMenus.models(Number(year), make));
  }, [year, make]);
  // Menus, caches and lookups keep the raw EPA model; only the label is tidied.
  const modelItems = useMemo(() => {
    if (models.status !== 'ready') return [];
    const labels = displayModelNames(make, models.data, year ? vehicleMenus.modelClasses(Number(year), make) : undefined);
    return models.data.map((m) => ({ value: m, label: labels.get(m) ?? m }));
  }, [models, make, year]);
  // The menu's label, or once the record loads, one built from its EPA class (so a new SUV nameplate the name-based
  // guess doesn't know never shows as a "Sedan").
  const selectedModelLabel = useMemo(() => {
    if (record.status === 'ready' && record.data.make === make && record.data.model === model) {
      return displayModelName(make, model, record.data.vehicleClass);
    }
    return modelItems.find((i) => i.value === model)?.label ?? displayModelName(make, model);
  }, [record, make, model, modelItems]);
  const onlyModel = models.status === 'ready' && models.data.length === 1 ? models.data[0] : undefined;
  const onlyOptionId = options.status === 'ready' && options.data.length === 1 ? options.data[0].id : undefined;
  useEffect(() => {
    // A make with one model: its versions are the next thing the user needs.
    if (year && make && onlyModel) prefetch(() => vehicleMenus.options(Number(year), make, onlyModel));
  }, [year, make, onlyModel]);
  useEffect(() => {
    if (onlyOptionId) prefetch(() => vehicleMenus.vehicle(onlyOptionId, undefined, year ? Number(year) : undefined));
  }, [onlyOptionId, year]);

  // One listing only: pick it for the user.
  useEffect(() => {
    if (options.status === 'ready' && options.data.length === 1 && !optionId) {
      const only = String(options.data[0].id);
      setOptionId(only);
      setLoadId(only);
    }
  }, [options, optionId]);

  useEffect(() => {
    if (record.status === 'ready') onPick(buildVehicleProfile(record.data));
    // Only when a newly fetched record arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record.status === 'ready' ? record.data.id : undefined]);

  const chooseOption = (id: string) => {
    setOptionId(id);
    setLoadId(id || undefined);
  };

  const enterManually = onManual
    ? () => {
        const prefill: Partial<ManualVehicleInput> = {};
        if (year) prefill.year = Number(year);
        if (make) prefill.make = make;
        if (model) prefill.model = selectedModelLabel;
        onManual(prefill);
      }
    : undefined;

  return (
    <div className="stack">
      <div className="vp-cascade">
        <CascadeSelect
          label="Year"
          value={year}
          placeholder="Model year"
          state={years}
          onManual={enterManually}
          items={(years.status === 'ready' ? years.data : []).map((y) => ({ value: String(y), label: String(y) }))}
          onChange={(v) => {
            setYear(v);
            setMake('');
            setModel('');
            setOptionId('');
            setLoadId(undefined);
          }}
        />
        <CascadeSelect
          label="Make"
          value={make}
          placeholder={year ? 'Choose a make' : 'Pick a year first'}
          state={makes}
          onManual={enterManually}
          disabled={!year}
          emptyText={`fueleconomy.gov lists no makes for ${year}.`}
          items={(makes.status === 'ready' ? makes.data : []).map((m) => ({ value: m, label: m }))}
          onChange={(v) => {
            setMake(v);
            setModel('');
            setOptionId('');
            setLoadId(undefined);
          }}
        />
        <CascadeSelect
          label="Model"
          value={model}
          placeholder={make ? 'Choose a model' : 'Pick a make first'}
          state={models}
          onManual={enterManually}
          disabled={!make}
          emptyText={`No ${year} ${make} models are listed. Try "Enter manually".`}
          items={modelItems}
          valueLabel={model ? selectedModelLabel : undefined}
          onChange={(v) => {
            setModel(v);
            setOptionId('');
            setLoadId(undefined);
          }}
        />
        <CascadeSelect
          label="Engine & transmission"
          value={optionId}
          placeholder={model ? 'Choose a version' : 'Pick a model first'}
          state={options}
          onManual={enterManually}
          disabled={!model}
          emptyText="No versions listed for this model. Try another model name or enter it manually."
          items={(options.status === 'ready' ? options.data : []).map((o: VehicleOption) => ({ value: String(o.id), label: o.label }))}
          onChange={chooseOption}
        />
      </div>

      {record.status === 'loading' && (
        <div className="row gap-sm subtle" role="status">
          <span className="spinner" aria-hidden /> Loading the EPA record and modeling your car…
        </div>
      )}
      {record.status === 'error' && (
        <div className="alert danger" role="alert">
          <span className="grow">Couldn't load that car: {record.error}</span>
          <button type="button" className="btn sm" onClick={record.retry}>
            Retry
          </button>
          {enterManually && (
            <button type="button" className="btn sm" onClick={enterManually}>
              Enter manually
            </button>
          )}
        </div>
      )}
      <p className="subtle">
        Data from fueleconomy.gov covers US-market cars from 1984 on. Model names are tidied from the EPA listing; for
        example EPA's “3 5-Door” is the Mazda3 Hatchback.
      </p>
    </div>
  );
}

interface CascadeSelectProps {
  label: string;
  value: string;
  placeholder: string;
  state: RequestState<unknown> & { retry: () => void };
  items: Array<{ value: string; label: string }>;
  /** Label for a pre-filled value whose list has not loaded yet (defaults to the value). */
  valueLabel?: string;
  disabled?: boolean;
  emptyText?: string;
  /** Offered beside Retry when the list fails to load. */
  onManual?: () => void;
  onChange: (value: string) => void;
}

function CascadeSelect({ label, value, placeholder, state, items, valueLabel, disabled, emptyText, onManual, onChange }: CascadeSelectProps) {
  const id = useId();
  const loading = state.status === 'loading';
  const empty = state.status === 'ready' && items.length === 0;
  // Keep a pre-filled value visible while its list loads.
  const showValueOnly = value && !items.some((i) => i.value === value);
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="vp-select-wrap">
        <select
          id={id}
          className="select"
          value={value}
          disabled={disabled || loading || empty || state.status === 'error'}
          aria-busy={loading || undefined}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">{loading ? 'Loading…' : empty ? 'None listed' : placeholder}</option>
          {showValueOnly && <option value={value}>{valueLabel ?? value}</option>}
          {items.map((i) => (
            <option key={i.value} value={i.value}>
              {i.label}
            </option>
          ))}
        </select>
        {loading && <span className="spinner vp-select-spinner" aria-hidden />}
      </div>
      {state.status === 'error' && (
        <span className="vp-field-error" role="alert">
          {state.error}{' '}
          <button type="button" className="btn ghost sm" onClick={state.retry}>
            Retry
          </button>
          {onManual && (
            <button type="button" className="btn ghost sm" onClick={onManual}>
              Enter manually
            </button>
          )}
        </span>
      )}
      {empty && emptyText && <span className="subtle">{emptyText}</span>}
    </div>
  );
}
