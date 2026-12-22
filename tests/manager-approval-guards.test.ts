import test from 'node:test';
import assert from 'node:assert/strict';
import { hasMatchingApprovalRevision, isValidStaffPin } from '../client/manager-approval-guards';

test('staff PIN validation accepts only 6–12 numeric digits', () => {
  assert.equal(isValidStaffPin('123456'), true);
  assert.equal(isValidStaffPin('123456789012'), true);
  assert.equal(isValidStaffPin('12345'), false);
  assert.equal(isValidStaffPin('1234567890123'), false);
  assert.equal(isValidStaffPin('12a456'), false);
  assert.equal(isValidStaffPin('123 456'), false);
  assert.equal(isValidStaffPin('\\\\d12345'), false);
});

test('manager approval requires the loaded order revision to match the proposal', () => {
  assert.equal(hasMatchingApprovalRevision(4, 4), true);
  assert.equal(hasMatchingApprovalRevision(4, 5), false);
  assert.equal(hasMatchingApprovalRevision(4, undefined), false);
  assert.equal(hasMatchingApprovalRevision(0, 0), false);
  assert.equal(hasMatchingApprovalRevision(Number.NaN, 1), false);
});
