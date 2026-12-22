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

beforeEach(async () => {
  updates = [];
  push = new PushServer(0, (secret) => secret === 'right', log, (mode, value) => updates.push([mode, value]));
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
});
