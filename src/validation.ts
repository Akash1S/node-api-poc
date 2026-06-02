export const PG_INT_MAX = 2_147_483_647;

export function parsePositiveInt(value: unknown, max = PG_INT_MAX): number | null {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 1 || value > max) return null;
    return value;
  }

  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) return null;
  return parsed;
}

export function parseBoolean(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  if (/^(true|1)$/i.test(value)) return true;
  if (/^(false|0)$/i.test(value)) return false;
  return undefined;
}
