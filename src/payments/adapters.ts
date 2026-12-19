export type PaymentKind = "cash" | "mobile_money" | "card" | "other";
export type PaymentStatus = "recorded" | "pending" | "failed";

export type PaymentMethodConfig = {
  code: string;
  kind: PaymentKind;
  adapterKey: string;
};

export type PaymentRequest = {
  amountMinor: number;
  currency: string;
  idempotencyKey: string;
  providerReference?: string;
};

export type PaymentAdapterResult = {
  status: PaymentStatus;
  providerReference: string | null;
  confirmation: "cash_received" | "staff_recorded" | "provider_pending";
};

export interface PaymentAdapter {
  record(method: PaymentMethodConfig, request: PaymentRequest): Promise<PaymentAdapterResult>;
}

const cashAdapter: PaymentAdapter = {
  async record(_method, request) {
    validateRequest(request);
    return { status: "recorded", providerReference: null, confirmation: "cash_received" };
  },
};

/** Records a wallet/terminal reference entered after staff confirmation; it does not verify with the wallet. */
const manualReferenceAdapter: PaymentAdapter = {
  async record(_method, request) {
    validateRequest(request);
    const reference = request.providerReference?.trim();
    if (!reference) throw new TypeError("providerReference is required for manual mobile money/card recording");
    return { status: "recorded", providerReference: reference, confirmation: "staff_recorded" };
  },
};

function validateRequest(request: PaymentRequest): void {
  if (!Number.isSafeInteger(request.amountMinor) || request.amountMinor <= 0) {
    throw new RangeError("amountMinor must be a positive safe integer");
  }
  if (!request.currency.trim()) throw new TypeError("currency is required");
  if (!request.idempotencyKey.trim()) throw new TypeError("idempotencyKey is required");
}

export function createPaymentAdapterRegistry(
  adapters: Readonly<Record<string, PaymentAdapter>> = {
    cash: cashAdapter,
    manual_reference: manualReferenceAdapter,
  },
) {
  return {
    async record(method: PaymentMethodConfig, request: PaymentRequest): Promise<PaymentAdapterResult> {
      const adapter = adapters[method.adapterKey];
      if (!adapter) throw new Error(`payment adapter '${method.adapterKey}' is not registered`);
      return adapter.record(method, request);
    },
  };
}

export const paymentAdapters = createPaymentAdapterRegistry();
