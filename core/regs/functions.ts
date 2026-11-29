/**
 * Lamp function of a regulation file, derived from its id (e.g. "UNR148-R0A5-stop-S1" → "Stop lamp").
 * Used to group the regulation list. Ids that match nothing fall under "Other".
 */
const FUNCTIONS: Array<[RegExp, string]> = [
  [/passing-beam/, 'Passing beam'],
  [/driving-beam/, 'Driving beam'],
  [/front-fog/, 'Front fog lamp'],
  [/daytime-running/, 'Daytime running lamp'],
  [/front-position/, 'Front position lamp'],
  [/direction-indicator/, 'Direction indicator'],
  [/parking/, 'Parking lamp'],
  [/side-marker/, 'Side marker lamp'],
  [/rear-position/, 'Rear position lamp'],
  [/stop/, 'Stop lamp'],
  [/rear-fog/, 'Rear fog lamp'],
  [/reversing/, 'Reversing lamp'],
];
export const OTHER_FUNCTION = 'Other';

export function lampFunction(id: string): string {
  return FUNCTIONS.find(([re]) => re.test(id))?.[1] ?? OTHER_FUNCTION;
}

/** Functions in display order (as listed above, "Other" last), keeping only those present. */
export function functionOrder(present: Iterable<string>): string[] {
  const set = new Set(present);
  return [...FUNCTIONS.map(([, f]) => f), OTHER_FUNCTION].filter((f) => set.has(f));
}
