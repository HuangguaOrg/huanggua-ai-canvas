/** Convert the user-entered decimal ceiling exactly, without rounding a budget up. */
export function studioBudgetUnits(input: string, quotaPerUSD?: number | null): number | null {
  const value = input.trim();
  if (!value || value.length > 28 || !/^\d+(?:\.\d{1,8})?$/.test(value)) return null;
  if (quotaPerUSD != null && (!Number.isSafeInteger(quotaPerUSD) || quotaPerUSD <= 0)) return null;
  if (!quotaPerUSD && value.includes('.')) return null;
  const [whole, fraction = ''] = value.split('.');
  const scale = 10n ** BigInt(fraction.length);
  const product = (BigInt(whole) * scale + BigInt(fraction || '0')) * BigInt(quotaPerUSD ?? 1);
  const quota = product / scale;
  if (product % scale || quota > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(quota);
}
