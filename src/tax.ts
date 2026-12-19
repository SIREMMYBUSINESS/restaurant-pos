import type { TaxMode } from "./markets";

export type TaxableAmount = {
  amountMinor: number;
  rateBps: number;
  taxName: string;
};

export type TaxBreakdown = {
  taxName: string;
  rateBps: number;
  taxableNetMinor: number;
  taxMinor: number;
};

export type OrderTaxInput = {
  lines: readonly TaxableAmount[];
  taxMode: TaxMode;
  serviceChargeBps?: number;
  serviceChargeTaxable?: boolean;
  serviceChargeTaxRateBps?: number;
  serviceChargeTaxName?: string;
};

function assertMinorAmount(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative safe integer`);
  }
}

function assertRate(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 10000) {
    throw new RangeError(`${field} must be an integer from 0 to 10000 basis points`);
  }
}

// BigInt avoids precision loss when a safe-integer amount is multiplied by basis points.
function roundedRateAmount(amountMinor: number, rateBps: number, denominatorBps = 10000): number {
  const numerator = BigInt(amountMinor) * BigInt(rateBps);
  const denominator = BigInt(denominatorBps);
  const rounded = (numerator + denominator / 2n) / denominator;
  const result = Number(rounded);
  if (!Number.isSafeInteger(result)) throw new RangeError("calculated amount exceeds safe integer range");
  return result;
}

/** Calculate tax by rate/name group using integer minor units and one rounding per group. */
export function calculateOrderTax(input: OrderTaxInput) {
  const serviceChargeBps = input.serviceChargeBps ?? 0;
  assertRate(serviceChargeBps, "serviceChargeBps");
  const serviceChargeTaxRateBps = input.serviceChargeTaxRateBps ?? 0;
  assertRate(serviceChargeTaxRateBps, "serviceChargeTaxRateBps");

  let subtotalMinor = 0;
  const groups = new Map<string, { taxName: string; rateBps: number; grossMinor: number }>();
  for (const line of input.lines) {
    assertMinorAmount(line.amountMinor, "line.amountMinor");
    assertRate(line.rateBps, "line.rateBps");
    if (!line.taxName.trim()) throw new TypeError("line.taxName is required");
    subtotalMinor += line.amountMinor;
    if (!Number.isSafeInteger(subtotalMinor)) throw new RangeError("subtotal exceeds safe integer range");
    const key = `${line.taxName}|${line.rateBps}`;
    const group = groups.get(key) ?? { taxName: line.taxName, rateBps: line.rateBps, grossMinor: 0 };
    group.grossMinor += line.amountMinor;
    groups.set(key, group);
  }

  const serviceChargeMinor = roundedRateAmount(subtotalMinor, serviceChargeBps);
  if (!Number.isSafeInteger(serviceChargeMinor)) throw new RangeError("service charge exceeds safe integer range");
  if (serviceChargeMinor > 0 && input.serviceChargeTaxable) {
    const taxName = input.serviceChargeTaxName ?? "VAT";
    const key = `${taxName}|${serviceChargeTaxRateBps}`;
    const group = groups.get(key) ?? { taxName, rateBps: serviceChargeTaxRateBps, grossMinor: 0 };
    group.grossMinor += serviceChargeMinor;
    groups.set(key, group);
  }

  const breakdown: TaxBreakdown[] = [];
  let taxMinor = 0;
  for (const group of groups.values()) {
    const denominator = input.taxMode === "inclusive" ? 10000 + group.rateBps : 10000;
    const groupTaxMinor = roundedRateAmount(group.grossMinor, group.rateBps, denominator);
    const taxableNetMinor = input.taxMode === "inclusive"
      ? group.grossMinor - groupTaxMinor
      : group.grossMinor;
    taxMinor += groupTaxMinor;
    if (!Number.isSafeInteger(taxMinor)) throw new RangeError("total tax exceeds safe integer range");
    breakdown.push({
      taxName: group.taxName,
      rateBps: group.rateBps,
      taxableNetMinor,
      taxMinor: groupTaxMinor,
    });
  }

  const totalMinor = subtotalMinor + serviceChargeMinor
    + (input.taxMode === "exclusive" ? taxMinor : 0);
  if (!Number.isSafeInteger(totalMinor)) throw new RangeError("order total exceeds safe integer range");
  return { subtotalMinor, serviceChargeMinor, taxMinor, totalMinor, breakdown } as const;
}
