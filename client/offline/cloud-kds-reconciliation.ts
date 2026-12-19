import type { KitchenStatusEvent } from '../../src/local-kitchen-hub';
import type { CloudKitchenStatusReconciler } from './local-kitchen';

export type CloudKdsReconcilerOptions = {
  apiBaseUrl: string;
  getAccessToken: () => string | null | Promise<string | null>;
  fetcher?: typeof fetch;
};

/** Sends each local kitchen event to the cloud idempotently, without local tokens in the request. */
export class FetchCloudKitchenStatusReconciler implements CloudKitchenStatusReconciler {
  private readonly fetcher: typeof fetch;
  constructor(private readonly options: CloudKdsReconcilerOptions) {
    this.fetcher = options.fetcher ?? fetch;
  }

  async reconcile(input: {
    event: KitchenStatusEvent; orderOperationId: string; cloudTicketIds: string[];
  }): Promise<void> {
    const token = await this.options.getAccessToken();
    if (!token) throw new Error('cloud_authentication_required');
    if (!input.cloudTicketIds.length) throw new Error('cloud_kitchen_ticket_mapping_required');
    const response = await this.fetcher(
      `${this.options.apiBaseUrl.replace(/\\/+$/, '')}/kds/reconcile-local-status`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          event_id: input.event.eventId,
          local_ticket_id: input.event.localTicketId,
          order_operation_id: input.orderOperationId,
          expected_version: input.event.expectedVersion,
          status: input.event.status,
          cloud_ticket_ids: input.cloudTicketIds,
        }),
      },
    );
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) {
      throw new Error(typeof body.error === 'string' ? body.error : `cloud_kds_reconciliation_failed_${response.status}`);
    }
    if (body.event_id !== input.event.eventId || body.status !== input.event.status ||
        typeof body.replayed !== 'boolean') {
      throw new Error('cloud_kds_reconciliation_response_invalid');
    }
  }
}
