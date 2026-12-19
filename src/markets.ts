export type TaxMode = "inclusive" | "exclusive";
export type PaymentKind = "cash" | "mobile_money" | "card" | "other";

export type MarketPaymentMethod = {
  code: string;
  label: string;
  kind: PaymentKind;
  adapterKey: string;
};

export type MarketPack = {
  countryCode: string;
  countryName: string;
  currency: string;
  currencyDecimals: number;
  version: string;
  tax: {
    name: string;
    standardRateBps: number;
    defaultMode: TaxMode;
    registrationRequiredToCollect: boolean;
  };
  paymentMethods: readonly MarketPaymentMethod[];
};

const CASH: MarketPaymentMethod = {
  code: "cash", label: "Cash", kind: "cash", adapterKey: "cash",
};
const MANUAL_CARD: MarketPaymentMethod = {
  code: "card", label: "Card", kind: "card", adapterKey: "manual_reference",
};

export const MARKET_PACKS: Readonly<Record<string, MarketPack>> = {
  GM: {
    countryCode: "GM",
    countryName: "The Gambia",
    currency: "GMD",
    currencyDecimals: 2,
    version: "2026-12-01",
    tax: {
      name: "VAT",
      standardRateBps: 1500,
      defaultMode: "inclusive",
      registrationRequiredToCollect: true,
    },
    paymentMethods: [
      CASH,
      { code: "wave", label: "Wave", kind: "mobile_money", adapterKey: "manual_reference" },
      { code: "qmoney", label: "QMoney", kind: "mobile_money", adapterKey: "manual_reference" },
      { code: "afrimoney", label: "AfriMoney", kind: "mobile_money", adapterKey: "manual_reference" },
      MANUAL_CARD,
    ],
  },
  XX: {
    countryCode: "XX",
    countryName: "Unconfigured market",
    currency: "USD",
    currencyDecimals: 2,
    version: "1",
    tax: {
      name: "Tax",
      standardRateBps: 0,
      defaultMode: "exclusive",
      registrationRequiredToCollect: false,
    },
    paymentMethods: [CASH, MANUAL_CARD],
  },
};

export function resolveMarketPack(countryCode: string | null | undefined): MarketPack {
  const code = (countryCode ?? "XX").trim().toUpperCase();
  return MARKET_PACKS[code] ?? MARKET_PACKS.XX;
}

/** Tax collection is enabled only when the outlet is explicitly registered and has a number. */
export function marketOutletDefaults(
  pack: MarketPack,
  taxRegistered: boolean,
  taxRegistrationNumber?: string | null,
) {
  const registrationNumber = taxRegistrationNumber?.trim() ?? "";
  const registered = taxRegistered && registrationNumber.length > 0;
  const canCollect = !pack.tax.registrationRequiredToCollect || registered;
  return {
    currency: pack.currency,
    currencyDecimals: pack.currencyDecimals,
    taxMode: pack.tax.defaultMode,
    taxName: pack.tax.name,
    defaultTaxRateBps: canCollect ? pack.tax.standardRateBps : 0,
    taxRegistered: registered,
    taxRegistrationNumber: registered ? registrationNumber : null,
  } as const;
}
