import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { PushServer } from '../src/pushServer.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, success() {}, log() {} } as never;

let push: PushServer;
let url: string;
let updates: [string, boolean][];
let verify: (secret: string) => Promise<boolean>;

beforeEach(async () => {
  updates = [];
  verify = async (secret) => secret === 'right';
  push = new PushServer(0, (secret) => verify(secret), log, (mode, value) => updates.push([mode, value]));
  push.start();
  const server = (push as unknown as { server: Server }).server;
  await once(server, 'listening');
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterEach(() => push.stop());

const send = (body: string, secret = 'right') =>
  fetch(url, { method: 'POST', headers: { 'X-Webhook-Secret': secret, Connection: 'close' }, body });

describe('PushServer', () => {
  it('applies the updates e-note-ion sends', async () => {
    assert.equal((await send('{"characteristic": "quiet", "value": true}')).status, 200);
    assert.equal((await send('{"characteristic": "public", "value": false}')).status, 200);
    assert.deepEqual(updates, [['quiet', true], ['public', false]]);
  });

  it('rejects a wrong secret', async () => {
    assert.equal((await send('{"characteristic": "quiet", "value": true}', 'wrong')).status, 401);
    assert.deepEqual(updates, []);
  });

  it('survives a bad body and ignores unknown modes', async () => {
    assert.equal((await send('nope')).status, 400);
    assert.equal((await send('{"characteristic": "other", "value": true}')).status, 200);
    assert.deepEqual(updates, []);
  });

  it('rejects a missing secret without checking it', async () => {
    verify = async () => assert.fail('should not be called');
    assert.equal((await send('{"characteristic": "quiet", "value": true}', '')).status, 401);
  });

  it('limits checks, runs them one at a time, and recovers', async () => {
    const hold = Promise.withResolvers<void>();
    let running = 0;
    let most = 0;
    let calls = 0;
    verify = async (secret) => {
      calls++;
      most = Math.max(most, ++running);
      await hold.promise;
      running--;
      if (secret === 'throws') throw new Error('check failed');
      return secret === 'right';
    };
    const statuses: number[] = [];
    const burst = Array.from({ length: 20 }, async (_, i) => {
      statuses.push((await send('{}', i % 2 ? 'wrong' : 'throws')).status);
      // Everything over the limit is answered while the first check is still running.
      if (statuses.length === 16) hold.resolve();
    });
    await Promise.all(burst);
    assert.deepEqual(statuses, [...Array(16).fill(429), ...Array(4).fill(401)]);
    assert.equal(calls, 4);
    assert.equal(most, 1);
    assert.equal((await send('{"characteristic": "quiet", "value": true}')).status, 200);
    assert.deepEqual(updates, [['quiet', true]]);
  });
});
