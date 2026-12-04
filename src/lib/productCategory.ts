/**
 * One spelling for a product category.
 *
 * The catalogue accumulated two vocabularies: the seed script wrote display
 * names (`Seeds`, `Tools`, `Fertilizer`) while newer callers send the lowercase
 * key the app filters on. That produced both `fertilizer` and `Fertilizer` in
 * the category list, and the app rendered the ones it did not recognise in
 * English. Everything is normalised to the lowercase key here, and the legacy
 * words keep working, so stored rows need no migration.
 */
const ALIASES: Record<string, string> = {
  seed: 'seed',
  seeds: 'seed',
  fertilizer: 'fertilizer',
  pesticide: 'pesticide',
  fungicide: 'fungicide',
  equipment: 'equipment',
  tool: 'equipment',
  tools: 'equipment',
};

export function canonicalProductCategory(raw: string): string {
  const key = (raw ?? '').trim().toLowerCase();
  return ALIASES[key] ?? key;
}
