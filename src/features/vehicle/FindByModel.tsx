/** Year -> Make -> Model -> Option over fueleconomy.gov, one list after the other. */
import { useEffect, useMemo, useState } from 'react';
import { buildVehicleProfile } from '../../engine/vehicleProfile';
import { displayModelName, displayModelNames } from '../../engine/vehicleData/modelNames';
import type { VehicleOption } from '../../shared/api';
import type { EpaVehicleRecord, ManualVehicleInput, VehicleProfile } from '../../shared/types';
import { type PickItem, PickRow } from './PickRow';
import { useRequest } from './useRequest';
import { menuKeys, peekCached, prefetch, vehicleMenus } from './vehicleApi';

interface Props {
  /** Pre-fill from the current car when it came from the EPA list. */
  initial?: VehicleProfile['selection'];
  onPick: (profile: VehicleProfile) => void;
  /** Switch to manual entry (offered when a fueleconomy.gov lookup fails), pre-filled with what was chosen so far. */
  onManual?: (prefill: Partial<ManualVehicleInput>) => void;
}

type Row = 'year' | 'make' | 'model' | 'version';

/** EPA's "Auto (S8), 4 cyl, 2.5 L" on two lines, the engine first: it is what tells most versions apart. */
export function versionItem(o: VehicleOption): PickItem {
  const cut = /^(?:Auto|Man)\b/i.test(o.label) ? o.label.indexOf(', ') : -1;
  return cut < 0
    ? { value: String(o.id), label: o.label }
    : { value: String(o.id), label: o.label.slice(cut + 2), note: o.label.slice(0, cut) };
}

export function FindByModel({ initial, onPick, onManual }: Props) {
  const fromEpa = initial?.source === 'epa' ? initial : undefined;
  const [year, setYear] = useState<string>(fromEpa ? String(fromEpa.year) : '');
  const [make, setMake] = useState<string>(fromEpa?.make ?? '');
  const [model, setModel] = useState<string>(fromEpa?.epaModel ?? fromEpa?.model ?? '');
  const [optionId, setOptionId] = useState<string>(fromEpa?.epaId ? String(fromEpa.epaId) : '');
  const [loadId, setLoadId] = useState<string | undefined>();
  /** The one list that is unfolded. Each pick opens the next. */
  const [open, setOpen] = useState<Row | undefined>(fromEpa ? undefined : 'year');
  /** The list that takes the keyboard once it has loaded: only after a pick, never on its own. */
  const [focusOn, setFocusOn] = useState<Row>();
  const next = (row: Row) => {
    setOpen(row);
    setFocusOn(row);
  };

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
      setOpen(undefined);
    }
  }, [options, optionId]);

  useEffect(() => {
    if (record.status === 'ready') onPick(buildVehicleProfile(record.data));
    // Only when a newly fetched record arrives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record.status === 'ready' ? record.data.id : undefined]);

  const enterManually = onManual
    ? () => {
        const prefill: Partial<ManualVehicleInput> = {};
        if (year) prefill.year = Number(year);
        if (make) prefill.make = make;
        if (model) prefill.model = selectedModelLabel;
        onManual(prefill);
      }
    : undefined;

  const rowProps = (row: Row) => ({
    open: open === row,
    onToggle: () => setOpen((o) => (o === row ? undefined : row)),
    takeFocus: focusOn === row,
    onFocused: () => setFocusOn(undefined),
    onManual: enterManually,
  });

  return (
    <div className="stack">
      <div className="pick-rows">
        <PickRow
          {...rowProps('year')}
          label="Year"
          value={year}
          placeholder="Model year"
          state={years}
          items={(years.status === 'ready' ? years.data : []).map((y) => ({ value: String(y), label: String(y) }))}
          grid
          onPick={(v) => {
            next('make');
            if (v === year) return;
            setYear(v);
            setMake('');
            setModel('');
            setOptionId('');
            setLoadId(undefined);
          }}
        />
        <PickRow
          {...rowProps('make')}
          label="Make"
          value={make}
          placeholder={year ? 'Choose a make' : 'Pick a year first'}
          state={makes}
          disabled={!year}
          emptyText={`fueleconomy.gov lists no makes for ${year}.`}
          items={(makes.status === 'ready' ? makes.data : []).map((m) => ({ value: m, label: m }))}
          onPick={(v) => {
            next('model');
            if (v === make) return;
            setMake(v);
            setModel('');
            setOptionId('');
            setLoadId(undefined);
          }}
        />
        <PickRow
          {...rowProps('model')}
          label="Model"
          value={model}
          placeholder={make ? 'Choose a model' : 'Pick a make first'}
          state={models}
          disabled={!make}
          emptyText={`No ${year} ${make} models are listed. Try "Enter manually".`}
          items={modelItems}
          valueLabel={model ? selectedModelLabel : undefined}
          onPick={(v) => {
            next('version');
            if (v === model) return;
            setModel(v);
            setOptionId('');
            setLoadId(undefined);
          }}
        />
        <PickRow
          {...rowProps('version')}
          label="Engine & transmission"
          value={optionId}
          valueLabel={options.status === 'loading' ? 'Loading…' : fromEpa?.trim || 'Choose a version'}
          placeholder={model ? 'Choose a version' : 'Pick a model first'}
          state={options}
          disabled={!model}
          emptyText="No versions listed for this model. Try another model name or enter it manually."
          items={(options.status === 'ready' ? options.data : []).map(versionItem)}
          onPick={(id) => {
            setOpen(undefined);
            setOptionId(id);
            setLoadId(id);
          }}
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
