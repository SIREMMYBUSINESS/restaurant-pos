import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  classifySyncFailure, IndexedDbOrderOutbox, retryDelayMs,
  type CreateOrderPayload, type OrderScope,
} from '../client/offline/order-outbox';

const scope: OrderScope = { businessId: 'biz-a', outletId: 'out-a', deviceId: 'device-a' };
const operationId = '123e4567-e89b-42d3-a456-426614174000';
const payload: CreateOrderPayload = {
  order_type: 'takeaway',
  lines: [{ item_id: 'jollof', quantity: 2, modifiers: [], notes: null }],
};
const instances: IndexedDbOrderOutbox[] = [];
let databaseNumber = 0;
function outbox() {
  const instance = new IndexedDbOrderOutbox(`restaurant-pos-test-${++databaseNumber}`);
  instances.push(instance);
  return instance;
}
afterEach(() => { while (instances.length) instances.pop()!.close(); });

describe('IndexedDB order outbox', () => {
  it('persists the exact payload and reuses an operation ID only for the same payload', async () => {
    const queue = outbox();
    await queue.open();
    const first = await queue.enqueue(scope, payload, 100, operationId);
    const replay = await queue.enqueue(scope, payload, 200, operationId);
    assert.equal(first.operationId, replay.operationId);
    assert.equal(replay.createdAt, 100);
    assert.equal(replay.payloadJson, JSON.stringify(payload));
    await assert.rejects(
      queue.enqueue(scope, { ...payload, notes: 'changed' }, 300, operationId),
      /different payload/,
    );
  });

  it('atomically leases one operation across competing tabs', async () => {
    const databaseName = `restaurant-pos-shared-${++databaseNumber}`;
    const first = new IndexedDbOrderOutbox(databaseName);
    const second = new IndexedDbOrderOutbox(databaseName);
    instances.push(second);
    await Promise.all([first.open(), second.open()]);
    await first.enqueue(scope, payload, 100, operationId);
    const claims = await Promise.all([
      first.claimNext(scope, 'tab-one', 100),
      second.claimNext(scope, 'tab-two', 100),
    ]);
    assert.equal(claims.filter(Boolean).length, 1);
  });

  it('reclaims an expired lease and fences the previous owner', async () => {
    const queue = outbox();
    await queue.open();
    await queue.enqueue(scope, payload, 100, operationId);
    const first = await queue.claimNext(scope, 'old-worker', 100, 1_000);
    assert.ok(first);
    const second = await queue.claimNext(scope, 'new-worker', 1_100, 1_000);
    assert.equal(second?.leaseToken, 'new-worker');
    await assert.rejects(queue.markSucceeded(scope, operationId, 'old-worker', { order_id: 'x' }), /lease/);
    await queue.markSucceeded(scope, operationId, 'new-worker', { order_id: 'server-order' }, 1_101);
    assert.equal((await queue.list(scope))[0].state, 'succeeded');
    assert.equal(await queue.claimNext(scope, 'third-worker', 2_000), null);
  });

  it('schedules transient failures with bounded exponential jitter and Retry-After', async () => {
    assert.equal(retryDelayMs(1, null, 1_000, () => 0.5), 500);
    assert.equal(retryDelayMs(4, null, 1_000, () => 1), 8_000);
    assert.equal(retryDelayMs(99, null, 1_000, () => 1), 300_000);
    assert.equal(retryDelayMs(1, '3', 1_000, () => 0), 3_000);
    assert.equal(retryDelayMs(1, 'invalid', 1_000, () => 0), 0);

    const queue = outbox();
    await queue.open();
    await queue.enqueue(scope, payload, 10_000, operationId);
    await queue.claimNext(scope, 'worker', 10_000);
    const updated = await queue.recordFailure(scope, operationId, 'worker',
      { status: 429, message: 'rate limited', retryAfter: '5' }, 10_000);
    assert.equal(updated.state, 'pending');
    assert.equal(updated.attemptCount, 1);
    assert.equal(updated.nextAttemptAt, 15_000);
  });

  it('blocks conflicts, authentication failures and permanent validation errors', async () => {
    assert.deepEqual(classifySyncFailure({ status: 409, message: 'conflict' }), { action: 'block', reason: 'conflict' });
    assert.deepEqual(classifySyncFailure({ status: 401, message: 'login required' }), { action: 'block', reason: 'authentication_required' });
    assert.deepEqual(classifySyncFailure({ status: 422, message: 'invalid order' }), { action: 'block', reason: 'rejected' });

    const queue = outbox();
    await queue.open();
    await queue.enqueue(scope, payload, 100, operationId);
    await queue.claimNext(scope, 'worker', 100);
    const blocked = await queue.recordFailure(scope, operationId, 'worker',
      { status: 409, message: 'operation payload conflict' }, 100);
    assert.equal(blocked.state, 'blocked');
    assert.equal(blocked.blockReason, 'conflict');
    assert.equal(await queue.claimNext(scope, 'another-worker', 500), null);
    await queue.unblock(scope, operationId, 600);
    assert.equal((await queue.list(scope))[0].state, 'pending');
  });

  it('blocks an operation after the retry ceiling instead of silently dropping it', async () => {
    const queue = outbox();
    await queue.open();
    await queue.enqueue(scope, payload, 0, operationId);
    let now = 0;
    for (let attempt = 0; attempt < 12; attempt++) {
      const claimed = await queue.claimNext(scope, `worker-${attempt}`, now);
      assert.ok(claimed);
      const updated = await queue.recordFailure(scope, operationId, `worker-${attempt}`,
        { status: 503, message: 'service unavailable' }, now, () => 0);
      now = updated.nextAttemptAt;
    }
    const final = (await queue.list(scope))[0];
    assert.equal(final.state, 'blocked');
    assert.equal(final.blockReason, 'retry_limit');
    assert.equal(final.attemptCount, 12);
  });

  it('keeps different outlet/device scopes isolated', async () => {
    const queue = outbox();
    await queue.open();
    await queue.enqueue(scope, payload, 100, operationId);
    const otherScope = { ...scope, outletId: 'out-b' };
    assert.deepEqual(await queue.list(otherScope), []);
    assert.equal(await queue.claimNext(otherScope, 'worker', 100), null);
  });
});
