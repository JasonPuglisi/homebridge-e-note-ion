import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { generateSecret, hashSecret, isHash, verifySecret } from '../src/secret.js';

describe('secret', () => {
  it('generates distinct, high-entropy secrets', () => {
    const a = generateSecret();
    const b = generateSecret();
    assert.notEqual(a, b);
    assert.ok(a.length >= 24);
  });

  it('hashSecret produces a scrypt-prefixed, salted hash', () => {
    const h1 = hashSecret('hello');
    const h2 = hashSecret('hello');
    assert.ok(h1.startsWith('scrypt:'));
    assert.notEqual(h1, h2); // different salt each time
  });

  it('verifies the correct secret', async () => {
    const p = generateSecret();
    assert.equal(await verifySecret(p, hashSecret(p)), true);
  });

  it('verifies a hash saved by an earlier version', async () => {
    const saved = 'scrypt:60171c09d2d36d07b4238dc0804421ef:200e5008503bc40006cde84322bc38d31a4a616917e4b74f2e8694869fef049e';
    assert.equal(await verifySecret('saved-secret', saved), true);
  });

  it('lets other work run while it hashes', async () => {
    let ran = false;
    setImmediate(() => (ran = true));
    await verifySecret('x', hashSecret('x'));
    assert.equal(ran, true);
  });

  it('rejects the wrong secret', async () => {
    assert.equal(await verifySecret('wrong', hashSecret('right')), false);
  });

  it('isHash recognizes our hash but not plaintext or the dropped legacy format', () => {
    assert.equal(isHash(hashSecret('x')), true);
    assert.equal(isHash('plaintext'), false);
    assert.equal(isHash('sha256:deadbeef'), false);
  });

  it('rejects malformed hashes without throwing', async () => {
    for (const hash of ['scrypt:onlyonepart', 'scrypt:zz:zz', 'scrypt:aa:bb', 'not-a-hash', '']) {
      assert.equal(await verifySecret('x', hash), false, hash);
    }
  });
});
