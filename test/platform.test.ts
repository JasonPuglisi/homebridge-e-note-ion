import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { ENotEionPlatform } from '../src/platform.js';
import { PLUGIN_NAME } from '../src/settings.js';

const messages: string[] = [];
const record = (message: string) => messages.push(message);
const log = { info: record, warn: record, error: record, debug: record } as never;

// Minimal stand-ins for the HAP objects the platform touches.
class HapStatusError extends Error {
  constructor(public readonly status: number) {
    super(`HAP status ${status}`);
  }
}

class FakeCharacteristic {
  value?: unknown;
  updates = 0;
  get?: () => unknown;
  set?: (value: unknown) => unknown;
  onGet(fn: () => unknown): this {
    this.get = fn;
    return this;
  }
  onSet(fn: (value: unknown) => unknown): this {
    this.set = fn;
    return this;
  }
}

class FakeService {
  readonly characteristics = new Map<string, FakeCharacteristic>();
  constructor(public readonly subtype?: string) {}
  optional = new Set<string>();
  addOptionalCharacteristic(name: string) {
    this.optional.add(name);
  }
  setCharacteristic(name: string, value: unknown): this {
    this.getCharacteristic(name).value = value;
    return this;
  }
  getCharacteristic(name: string): FakeCharacteristic {
    if (name === 'ConfiguredName') assert.ok(this.optional.has(name));
    let c = this.characteristics.get(name);
    if (!c) {
      c = new FakeCharacteristic();
      this.characteristics.set(name, c);
    }
    return c;
  }
  updateCharacteristic(name: string, value: unknown): this {
    const c = this.getCharacteristic(name);
    c.value = value;
    c.updates++;
    return this;
  }
}

class FakeAccessory {
  readonly services: FakeService[] = [];
  constructor(public readonly UUID: string) {}
  getService(): FakeService {
    return new FakeService();
  }
  getServiceById(_type: string, subtype: string): FakeService | undefined {
    return this.services.find((s) => s.subtype === subtype);
  }
  addService(_type: string, _name: string, subtype: string): FakeService {
    const service = new FakeService(subtype);
    this.services.push(service);
    return service;
  }
  switch(subtype: string): FakeCharacteristic {
    const service = this.services.find((s) => s.subtype === subtype);
    if (!service) throw new Error(`no ${subtype} switch`);
    return service.getCharacteristic('On');
  }
}

let registered: unknown[];
let listeners: Map<string, () => void>;
let fetchCalls: number;
let originalFetch: typeof fetch;

const hap = {
  Service: { AccessoryInformation: 'AccessoryInformation', Switch: 'Switch' },
  Characteristic: {
    Manufacturer: 'Manufacturer',
    Model: 'Model',
    SerialNumber: 'SerialNumber',
    ConfiguredName: 'ConfiguredName',
    On: 'On',
  },
  uuid: { generate: (seed: string) => `uuid:${seed}` },
  HapStatusError,
  HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
};

function makeApi(path = '') {
  return {
    hap,
    user: { configPath: () => path },
    on(event: string, fn: () => void) {
      listeners.set(event, fn);
    },
    platformAccessory: FakeAccessory,
    registerPlatformAccessories(...args: unknown[]) {
      registered.push(args);
    },
  } as never;
}

beforeEach(() => {
  registered = [];
  messages.length = 0;
  listeners = new Map();
  fetchCalls = 0;
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls++;
    return new Response('', { status: 200 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
  listeners.get('shutdown')?.();
  globalThis.fetch = originalFetch;
});

describe('ENotEionPlatform without baseUrl', () => {
  it('unconfigured platform fails reads and writes on a remembered accessory', async () => {
    const platform = new ENotEionPlatform(log, {} as never, makeApi());
    const accessory = new FakeAccessory(`uuid:${PLUGIN_NAME}:vestaboard`);
    // Switches as Homebridge restored them from its cache.
    accessory.addService('Switch', 'Quiet', 'quiet');
    accessory.addService('Switch', 'Public', 'public');

    platform.configureAccessory(accessory as never);

    // Reads fail rather than returning a stale state.
    assert.throws(() => accessory.switch('quiet').get!(), HapStatusError);
    assert.throws(() => accessory.switch('public').get!(), HapStatusError);

    // Writes fail rather than appearing to succeed.
    await assert.rejects(accessory.switch('quiet').set!(true), HapStatusError);
    await assert.rejects(accessory.switch('public').set!(false), HapStatusError);

    // Nothing was sent to e-note-ion, and the accessory was not removed or re-registered.
    assert.equal(fetchCalls, 0);
    assert.deepEqual(registered, []);
    assert.equal(platform.configured, false);
  });

  it('a fresh install with no config registers nothing', () => {
    new ENotEionPlatform(log, {} as never, makeApi());

    assert.deepEqual(registered, []);
    assert.equal(listeners.size, 0);
    assert.equal(fetchCalls, 0);
  });
});

function start(overrides = {}, path = '', accessory = new FakeAccessory(`uuid:${PLUGIN_NAME}:vestaboard`)) {
  const platform = new ENotEionPlatform(log, {
    platform: 'ENotEion', baseUrl: 'https://board', pushSecret: 'scrypt:test',
    schedulerSecret: 'dummy', stateSecret: 'dummy', ...overrides,
  }, makeApi(path));
  platform.configureAccessory(accessory as never);
  listeners.get('didFinishLaunching')?.();
  return { platform, accessory, quiet: accessory.switch('quiet') };
}

const modes = { quiet: true, public: false };

it('rejects invalid and bridge-owned ports while polling continues', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({
    bridge: { port: 51826 }, platforms: [{ _bridge: { port: 51827 } }], accessories: [{ _bridge: { port: 51828 } }],
  }));
  globalThis.fetch = async () => Response.json({ modes });
  for (const pushPort of [0, -5, 99999, 80.5, true, 'abc', 51826, 51827, 51828]) {
    messages.length = 0;
    const { platform, quiet } = start({ pushPort }, path);
    try {
      await tick();
      assert.equal(quiet.get!(), true);
      assert.equal(platform['pushServer'], undefined);
      assert.equal(messages.length, 1);
      assert.match(messages[0], /pushPort/);
    } finally {
      listeners.get('shutdown')?.();
    }
  }
});

it('keeps the name chosen in Home on restart', () => {
  const { accessory } = start();
  const service = accessory.getServiceById('Switch', 'quiet')!;
  assert.equal(service.getCharacteristic('ConfiguredName').value, 'Quiet');
  service.setCharacteristic('ConfiguredName', 'Do not disturb');
  listeners.get('shutdown')?.();
  start({}, '', accessory);
  assert.equal(service.getCharacteristic('ConfiguredName').value, 'Do not disturb');
});

it('fails reads before a good poll and after two consecutive failures, then refreshes unchanged values', async () => {
  globalThis.fetch = async () => Response.json({ modes });
  const { platform, quiet } = start();
  assert.throws(() => quiet.get!(), HapStatusError);
  await tick();
  assert.equal(quiet.get!(), true);
  globalThis.fetch = async () => Response.json({ modes: { quiet: 'false' } });
  await platform['refresh']();
  assert.equal(quiet.get!(), true);
  await platform['refresh']();
  assert.throws(() => quiet.get!(), HapStatusError);
  await platform['refresh']();
  globalThis.fetch = async () => Response.json({ modes });
  await platform['refresh']();
  await platform['refresh']();
  assert.equal(quiet.get!(), true);
  assert.equal(quiet.updates, 2);
  assert.equal(messages.filter(m => m.includes('failed')).length, 1);
  assert.equal(messages.filter(m => m.includes('recovered')).length, 1);
});

it('disables malformed URLs and warns about blank credentials', () => {
  const { quiet } = start({ baseUrl: 'board.local' });
  assert.throws(() => quiet.get!(), HapStatusError);
  assert.equal(fetchCalls, 0);
  start({ schedulerSecret: '', stateSecret: ' ' });
  assert.match(messages.join(' '), /baseUrl.*stateSecret.*schedulerSecret/);
});

it('keeps malformed credentials and raw network errors out of logs', async () => {
  const { quiet, platform } = start({ stateSecret: 'example-part\nsecond-part' });
  await tick();
  globalThis.fetch = async () => { throw new Error('network error with example-part'); };
  await assert.rejects(quiet.set!(true), HapStatusError);
  await platform['refresh']();
  assert.match(messages.join(' '), /line break/);
  assert.doesNotMatch(messages.join(' '), /example-part|second-part/);
});

for (const source of ['toggle', 'push']) {
  it(`ignores a poll started before a ${source}`, async () => {
    const poll = Promise.withResolvers<Response>();
    globalThis.fetch = () => poll.promise;
    const { platform, quiet } = start();
    if (source === 'toggle') {
      platform.client.setAction = async () => {};
      await quiet.set!(false);
    } else {
      platform['vestaboard']!.updateMode('quiet', false);
    }
    poll.resolve(Response.json({ modes }));
    globalThis.fetch = async () => Response.json({ modes });
    await tick();
    assert.equal(quiet.get!(), false);
    await platform['refresh']();
    assert.equal(quiet.get!(), true);
  });
}

it('serializes rapid toggles and continues after an error', async () => {
  const pending = Promise.withResolvers<void>();
  const actions: string[] = [];
  const { platform, quiet } = start();
  platform.client.setAction = async (action) => {
    actions.push(action);
    if (actions.length === 1) await pending.promise;
  };
  const first = quiet.set!(true) as Promise<void>;
  const second = quiet.set!(false);
  await tick();
  assert.deepEqual(actions, ['quiet']);
  pending.reject(new Error('request failed'));
  await assert.rejects(first, HapStatusError);
  await second;
  assert.deepEqual(actions, ['quiet', 'wake']);
  assert.equal(quiet.get!(), false);
});
