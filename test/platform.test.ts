import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { ENotEionPlatform } from '../src/platform.js';
import { PLUGIN_NAME } from '../src/settings.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, success() {}, log() {} } as never;

// Minimal stand-ins for the HAP objects the platform touches.
class HapStatusError extends Error {
  constructor(public readonly status: number) {
    super(`HAP status ${status}`);
  }
}

class FakeCharacteristic {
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
  setCharacteristic(): this {
    return this;
  }
  getCharacteristic(name: string): FakeCharacteristic {
    let c = this.characteristics.get(name);
    if (!c) {
      c = new FakeCharacteristic();
      this.characteristics.set(name, c);
    }
    return c;
  }
  updateCharacteristic(): this {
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
let listeners: string[];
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

function makeApi() {
  return {
    hap,
    on(event: string) {
      listeners.push(event);
    },
    platformAccessory: FakeAccessory,
    registerPlatformAccessories(...args: unknown[]) {
      registered.push(args);
    },
  } as never;
}

beforeEach(() => {
  registered = [];
  listeners = [];
  fetchCalls = 0;
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls++;
    return new Response('', { status: 200 });
  }) as unknown as typeof fetch;
});
afterEach(() => {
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
    assert.deepEqual(listeners, []);
    assert.equal(fetchCalls, 0);
  });
});
