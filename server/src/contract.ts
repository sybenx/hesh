// Validation straight from the contract: the request schemas are compiled
// from schema/openapi.yaml (copied to src/generated/openapi.json by
// `npm run gen`), so the server checks exactly what the contract says.
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsImport from 'ajv-formats';
import contractDoc from './generated/openapi.json' with { type: 'json' };
import type { components } from './generated/api.js';

const doc = contractDoc as unknown as { info: { version: string } };

export const API_VERSION: string = doc.info.version;

export type S = components['schemas'];
export type Rider = S['Rider'];
export type RiderLevel = S['RiderLevel'];
export type Note = S['Note'];
export type NoteIn = S['NoteIn'];
export type FarReport = S['FarReport'];
export type Heading = S['Heading'];
export type NearPlace = S['NearPlace'];
export type Spot = S['Spot'];
export type AtSpot = S['AtSpot'];
export type SkiDay = S['SkiDay'];
export type Drive = S['Drive'];
export type Group = S['Group'];
export type PhoneHealth = S['PhoneHealth'];
export type GroupPhone = S['GroupPhone'];
export type Trip = S['Trip'];
export type ResortSummary = S['ResortSummary'];
export type Tunables = S['Tunables'];
export type Point = S['Point'];
export type LivePing = S['LivePing'];
export type PressureReading = S['PressureReading'];
export type EventIn = S['EventIn'];
export type Event = S['Event'];
export type LastSeen = S['LastSeen'];
export type LiveActivity = S['LiveActivity'];
export type Day = S['Day'];
export type Track = S['Track'];
export type Segment = S['Segment'];
export type DayStats = S['DayStats'];
export type DayCompare = S['DayCompare'];
export type Moment = S['Moment'];
export type BatchResult = S['BatchResult'];
export type StreamEvent = S['StreamEvent'];
export type ResortPackage = S['ResortPackage'];
export type ErrorCode = S['Error']['error'];
export type TrackerState = S['TrackerState'];
export type StopReason = S['StopReason'];
export type GeoJsonPolygon = S['GeoJsonPolygon'];

// ajv-formats is CommonJS with a default export.
const addFormats = ((addFormatsImport as unknown as { default?: unknown }).default ?? addFormatsImport) as (a: Ajv2020) => Ajv2020;

const ajv = new Ajv2020({ strict: false, allErrors: true, validateSchema: false });
addFormats(ajv);
ajv.addFormat('int64', { type: 'number', validate: (n: number) => Number.isSafeInteger(n) });
ajv.addFormat('binary', true);
ajv.addSchema(doc as object, 'contract');

const cache = new Map<string, ValidateFunction>();

export function validator(schema: string): ValidateFunction {
  let v = cache.get(schema);
  if (!v) {
    const got = ajv.getSchema(`contract#/components/schemas/${schema}`);
    if (!got) throw new Error(`no schema ${schema} in contract`);
    v = got;
    cache.set(schema, v);
  }
  return v;
}

/** Ajv errors as the `details` map of the contract's `Error`. */
export function errorDetails(errors: ErrorObject[] | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of errors ?? []) {
    let field = e.instancePath.replace(/^\//, '').replace(/\//g, '.');
    if (e.keyword === 'required') {
      const missing = (e.params as { missingProperty?: string }).missingProperty;
      if (missing) field = field ? `${field}.${missing}` : missing;
    }
    if (e.keyword === 'if') continue;
    if (!field) field = 'body';
    if (!out[field]) out[field] = e.message ?? 'invalid';
  }
  return out;
}

export const TUNABLE_DEFAULTS: Tunables = (() => {
  const props = (doc as unknown as { components: { schemas: { Tunables: { properties: Record<string, { default: number }> } } } })
    .components.schemas.Tunables.properties;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(props)) out[k] = v.default;
  return out as unknown as Tunables;
})();
