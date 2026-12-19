import type { DraftSyncUpdate } from './order-sync';
import type { CloudKitchenStatusReconciler, LocalKitchenCoordinator } from './local-kitchen';

export type AcceptedOrderTicketResolver = (
  orderId: string,
  result: unknown,
) => Promise<string[]>;

/**
 * Bridges successful cloud order acceptance to local-ticket linking and
 * ordered cloud KDS event replay. The resolver must return the authoritative
 * station ticket IDs created in the accepted order transaction.
 */
export class OrderKitchenReconciliationLifecycle {
  constructor(
    private readonly kitchen: LocalKitchenCoordinator,
    private readonly cloud: CloudKitchenStatusReconciler,
    private readonly resolveCloudTicketIds: AcceptedOrderTicketResolver,
  ) {}

  async handleOrderSyncUpdate(update: DraftSyncUpdate): Promise<void> {
    if (update.state !== 'accepted' || !update.operationId || !update.orderId) return;
    const cloudTicketIds = await this.resolveCloudTicketIds(update.orderId, update.result);
    if (!Array.isArray(cloudTicketIds) || cloudTicketIds.length < 1 ||
        cloudTicketIds.length > 10 || cloudTicketIds.some((id) => typeof id !== 'string' || !id)) {
      throw new Error('accepted_order_cloud_ticket_mapping_invalid');
    }
    await this.kitchen.reconcileAcceptedOperation({
      orderOperationId: update.operationId,
      cloudOrderId: update.orderId,
      cloudTicketIds,
    }, this.cloud);
  }

  /** Call after opening IndexedDB and restoring the authenticated session. */
  async resume(): Promise<void> {
    await this.kitchen.resumeCloudStatusEvents(this.cloud);
  }
}

/** Compose without replacing the POS shell's existing order-sync UI callback. */
export function composeOrderSyncUpdateHandler(
  lifecycle: OrderKitchenReconciliationLifecycle,
  onUpdate?: (update: DraftSyncUpdate) => void,
): (update: DraftSyncUpdate) => void {
  return (update) => {
    onUpdate?.(update);
    if (update.state === 'accepted') {
      void lifecycle.handleOrderSyncUpdate(update).catch(() => {
        // Local event records remain durable; lifecycle.resume() retries.
      });
    }
  };
}
