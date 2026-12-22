import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ModeState } from '../src/client.js';
import { ENotEionPlatform } from '../src/platform.js';
import { VestaboardAccessory } from '../src/platformAccessory.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, success() {}, log() {} } as never;

class FakeCharacteristic {
  getter?: () => unknown;
  setter?: (value: unknown) => unknown;
  onGet(fn: () => unknown): this {
    this.getter = fn;
    return this;
  }
  onSet(fn: (value: unknown) => unknown): this {
    this.setter = fn;
    return this;
  }
}

class FakeService {
  readonly on = new FakeCharacteristic();
  readonly updates: unknown[] = [];
  setCharacteristic(): this {
    return this;
  }
  getCharacteristic(): FakeCharacteristic {
    return this.on;
  }
  updateCharacteristic(_characteristic: unknown, value: unknown): this {
    this.updates.push(value);
    return this;
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** Build a real platform with its Vestaboard accessory wired to fake Homebridge services. */
function setup() {
  const api = {
    hap: {
      Service: { AccessoryInformation: 'AccessoryInformation', Switch: 'Switch' },
      Characteristic: {
        Manufacturer: 'Manufacturer',
        Model: 'Model',
        SerialNumber: 'SerialNumber',
        ConfiguredName: 'ConfiguredName',
        On: 'On',
      },
      uuid: { generate: (name: string) => name },
      HapStatusError: class extends Error {},
      HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
    },
    on() {},
  };
  const platform = new ENotEionPlatform(log, { baseUrl: 'http://127.0.0.1:1' }, api as never);
  const services: Record<string, FakeService> = {};
  const accessory = {
    getService: () => new FakeService(),
    getServiceById: () => undefined,
    addService: (_type: unknown, _name: string, subtype: string) => {
      services[subtype] = new FakeService();
      return services[subtype];
    },
  };
  const vestaboard = new VestaboardAccessory(platform, accessory as never);
  const internal = platform as unknown as { vestaboard?: VestaboardAccessory; refresh(): Promise<void> };
  internal.vestaboard = vestaboard;
  const client = platform.client as unknown as {
    getModes: () => Promise<ModeState | null>;
    setAction: (action: string) => Promise<void>;
  };
  client.setAction = async () => {};
  return {
    vestaboard,
    client,
    refresh: () => internal.refresh(),
    quiet: services.quiet,
    publicSwitch: services.public,
  };
}

describe('VestaboardAccessory', () => {
  it('ignores a poll that races a toggle or push', async () => {
    const { vestaboard, client, refresh, quiet, publicSwitch } = setup();

    // A poll that completes normally applies, so Quiet is on from here.
    client.getModes = async () => ({ quiet: true, public: false });
    await refresh();
    assert.equal(quiet.on.getter!(), true);

    // Toggle race: a poll is sent while Quiet is on, then Quiet is switched off
    // before the poll replies. The reply still says Quiet is on.
    const stalePoll = deferred<ModeState | null>();
    client.getModes = () => stalePoll.promise;
    const togglePoll = refresh();
    await quiet.on.setter!(false);
    stalePoll.resolve({ quiet: true, public: false });
    await togglePoll;
    assert.equal(quiet.on.getter!(), false, 'stale poll must not turn Quiet back on');

    // Push race: a poll is sent, then Public is pushed on before the poll replies.
    // The reply still says Public is off.
    const pushPoll = deferred<ModeState | null>();
    client.getModes = () => pushPoll.promise;
    const racedPush = refresh();
    vestaboard.updateMode('public', true);
    pushPoll.resolve({ quiet: false, public: false });
    await racedPush;
    assert.equal(publicSwitch.on.getter!(), true, 'stale poll must not turn Public back off');

    // A poll sent after the changes is applied again.
    client.getModes = async () => ({ quiet: true, public: false });
    await refresh();
    assert.equal(quiet.on.getter!(), true);
    assert.equal(publicSwitch.on.getter!(), false);
  });
});
