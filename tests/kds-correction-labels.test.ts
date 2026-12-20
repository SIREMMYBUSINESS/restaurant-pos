import assert from 'node:assert/strict';
import testCase from 'node:test';
import { kitchenCorrectionLabel } from '../src/kds';

testCase('KDS correction labels distinguish cancellation from edits and additions', () => {
  assert.equal(kitchenCorrectionLabel('line_added'), 'ADDED');
  assert.equal(kitchenCorrectionLabel('line_removed'), 'CANCELLED');
  assert.equal(kitchenCorrectionLabel('quantity_changed'), 'EDITED / CORRECTED');
  assert.equal(kitchenCorrectionLabel('modifiers_changed'), 'EDITED / CORRECTED');
  assert.equal(kitchenCorrectionLabel('line_note_changed'), 'EDITED / CORRECTED');
  assert.equal(kitchenCorrectionLabel('order_details_changed'), 'ORDER UPDATED');
});
