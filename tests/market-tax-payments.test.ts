import test from "node:test";
import assert from "node:assert/strict";
import { MARKET_PACKS, marketOutletDefaults, resolveMarketPack } from "../src/markets";
import { calculateOrderTax } from "../src/tax";
import { createPaymentAdapterRegistry } from "../src/payments/adapters";

const line = (amountMinor: number, rateBps: number, taxName = "VAT") => ({ amountMinor, rateBps, taxName });

test("Gambia pack uses GMD, two decimals, inclusive VAT and mobile money first", () => {
  const pack = resolveMarketPack("gm");
  assert.equal(pack.currency, "GMD");
  assert.equal(pack.currencyDecimals, 2);
  assert.equal(pack.tax.defaultMode, "inclusive");
  assert.equal(pack.tax.standardRateBps, 1500);
  assert.deepEqual(pack.paymentMethods.filter((m) => m.kind === "mobile_money").map((m) => m.code), ["wave", "qmoney", "afrimoney"]);
  assert.equal(MARKET_PACKS.GM.countryName, "The Gambia");
});

test("unregistered outlet does not collect Gambia VAT", () => {
  const defaults = marketOutletDefaults(resolveMarketPack("GM"), false, null);
  assert.equal(defaults.defaultTaxRateBps, 0);
  assert.equal(defaults.taxRegistrationNumber, null);
  assert.equal(defaults.currency, "GMD");
});

test("registered outlet applies the standard Gambia VAT rate only with a number", () => {
  assert.equal(marketOutletDefaults(resolveMarketPack("GM"), true, " GRA-123 ").defaultTaxRateBps, 1500);
  assert.equal(marketOutletDefaults(resolveMarketPack("GM"), true, " ").defaultTaxRateBps, 0);
});

test("inclusive 15% VAT is extracted from the shelf price", () => {
  const result = calculateOrderTax({ lines: [line(1150, 1500)], taxMode: "inclusive" });
  assert.equal(result.taxMinor, 150);
  assert.equal(result.breakdown[0]?.taxableNetMinor, 1000);
  assert.equal(result.totalMinor, 1150);
});

test("exclusive 15% VAT is added to the shelf price", () => {
  const result = calculateOrderTax({ lines: [line(1000, 1500)], taxMode: "exclusive" });
  assert.equal(result.taxMinor, 150);
  assert.equal(result.totalMinor, 1150);
});

test("multiple rates are grouped and rounded independently", () => {
  const result = calculateOrderTax({
    lines: [line(1150, 1500), line(1050, 500, "Reduced VAT")],
    taxMode: "inclusive",
  });
  assert.equal(result.taxMinor, 200);
  assert.equal(result.totalMinor, 2200);
  assert.deepEqual(result.breakdown.map((x) => x.taxMinor), [150, 50]);
});

test("zero-rated lines retain a zero tax breakdown", () => {
  const result = calculateOrderTax({ lines: [line(999, 0, "Zero-rated")], taxMode: "inclusive" });
  assert.equal(result.taxMinor, 0);
  assert.equal(result.totalMinor, 999);
  assert.equal(result.breakdown[0]?.taxableNetMinor, 999);
});

test("service charge is calculated separately and may be taxable", () => {
  const taxable = calculateOrderTax({
    lines: [line(1000, 1500)], taxMode: "inclusive", serviceChargeBps: 1000,
    serviceChargeTaxable: true, serviceChargeTaxRateBps: 1500,
  });
  assert.equal(taxable.serviceChargeMinor, 100);
  assert.equal(taxable.taxMinor, 143);
  assert.equal(taxable.totalMinor, 1100);

  const exempt = calculateOrderTax({
    lines: [line(1000, 1500)], taxMode: "inclusive", serviceChargeBps: 1000,
    serviceChargeTaxable: false, serviceChargeTaxRateBps: 1500,
  });
  assert.equal(exempt.taxMinor, 130);
  assert.equal(exempt.totalMinor, 1100);
});

test("large safe-integer amounts retain exact rounded tax arithmetic", () => {
  const amount = Number.MAX_SAFE_INTEGER;
  const result = calculateOrderTax({ lines: [line(amount, 10000)], taxMode: "inclusive" });
  assert.equal(result.totalMinor, amount);
  assert.equal(result.taxMinor, Math.round(amount / 2));
});

test("tax rejects unsafe amounts and invalid rates", () => {
  assert.throws(() => calculateOrderTax({ lines: [line(-1, 1500)], taxMode: "inclusive" }), RangeError);
  assert.throws(() => calculateOrderTax({ lines: [line(100, 10001)], taxMode: "inclusive" }), RangeError);
});

test("cash adapter records cash without a provider reference", async () => {
  const registry = createPaymentAdapterRegistry();
  const result = await registry.record(
    { code: "cash", kind: "cash", adapterKey: "cash" },
    { amountMinor: 500, currency: "GMD", idempotencyKey: "cash-1" },
  );
  assert.equal(result.status, "recorded");
  assert.equal(result.confirmation, "cash_received");
});

test("manual mobile money adapter requires and preserves staff-entered reference", async () => {
  const registry = createPaymentAdapterRegistry();
  const method = { code: "wave", kind: "mobile_money" as const, adapterKey: "manual_reference" };
  await assert.rejects(
    registry.record(method, { amountMinor: 500, currency: "GMD", idempotencyKey: "wave-1" }),
    /providerReference is required/,
  );
  const result = await registry.record(method, {
    amountMinor: 500, currency: "GMD", idempotencyKey: "wave-1", providerReference: " WAVE-TXN-9 ",
  });
  assert.equal(result.status, "recorded");
  assert.equal(result.providerReference, "WAVE-TXN-9");
  assert.equal(result.confirmation, "staff_recorded");
});

test("adapter registry fails closed for an unregistered provider", async () => {
  const registry = createPaymentAdapterRegistry();
  await assert.rejects(
    registry.record({ code: "wave", kind: "mobile_money", adapterKey: "modem_pay" }, {
      amountMinor: 500, currency: "GMD", idempotencyKey: "wave-2", providerReference: "x",
    }),
    /not registered/,
  );
});
