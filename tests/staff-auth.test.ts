import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hashStaffPin, verifyStaffPin } from '../src/auth';

describe('staff PIN hashing', () => {
  it('stores a salted PBKDF2 digest and verifies only the matching PIN', async () => {
    const encoded = await hashStaffPin('481592', '00112233445566778899aabbccddeeff');
    assert.match(encoded, /^pbkdf2-sha256\$600000\$/);
    assert.equal(await verifyStaffPin('481592', encoded), true);
    assert.equal(await verifyStaffPin('481593', encoded), false);
  });
  it('rejects short PINs and malformed/unsupported hashes', async () => {
    await assert.rejects(() => hashStaffPin('1234'));
    assert.equal(await verifyStaffPin('123456', 'sha256$1$00$00'), false);
    assert.equal(await verifyStaffPin('123456', 'not-a-hash'), false);
  });
});
