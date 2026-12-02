export interface StudioBudgetDisplay {
  quota_per_usd: number;
  symbol: string;
  amount_per_usd: string;
}

/** Convert the user-entered decimal ceiling exactly, without rounding a budget up. */
export function studioBudgetUnits(input: string, quotaPerUSD?: number | null, amountPerUSD = '1'): number | null {
  const value = input.trim();
  if (!value || value.length > 28 || !/^\d+(?:\.\d{1,8})?$/.test(value)) return null;
  if (quotaPerUSD != null && (!Number.isSafeInteger(quotaPerUSD) || quotaPerUSD <= 0)) return null;
  if (!quotaPerUSD && value.includes('.')) return null;
  if (!/^\d+(?:\.\d+)?$/.test(amountPerUSD)) return null;
  const [whole, fraction = ''] = value.split('.');
  const [rateWhole, rateFraction = ''] = amountPerUSD.split('.');
  const scale = 10n ** BigInt(fraction.length);
  const divisor = scale * BigInt(rateWhole + rateFraction);
  if (divisor === 0n) return null;
  const product = BigInt(whole + fraction) * BigInt(quotaPerUSD ?? 1) * (10n ** BigInt(rateFraction.length));
  const quota = product / divisor;
  if ((amountPerUSD === '1' && product % divisor !== 0n) || quota > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(quota);
}
