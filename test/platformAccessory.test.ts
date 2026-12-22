import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { VestaboardAccessory } from '../src/platformAccessory.js';

// Minimal stand-ins for the Homebridge service/accessory API. A FakeAccessory
// outlives the VestaboardAccessory built on it, so building a second one over
// the same object models a Homebridge restart.
class FakeCharacteristic {
  value: unknown = null;
  onGet(): this {
    return this;
  }
  onSet(): this {
    return this;
  }
}

class FakeService {
  readonly characteristics = new Map<string, FakeCharacteristic>();
  readonly optional = new Set<string>();

  constructor(
    readonly type: string,
    readonly subtype?: string,
  ) {}

  addOptionalCharacteristic(name: string): void {
    this.optional.add(name);
  }
  testCharacteristic(name: string): boolean {
    return this.characteristics.has(name);
  }
  getCharacteristic(name: string): FakeCharacteristic {
    let c = this.characteristics.get(name);
    if (!c) {
      c = new FakeCharacteristic();
      this.characteristics.set(name, c);
    }
    return c;
  }
  setCharacteristic(name: string, value: unknown): this {
    this.getCharacteristic(name).value = value;
    return this;
  }
  updateCharacteristic(name: string, value: unknown): this {
    return this.setCharacteristic(name, value);
  }
  value(name: string): unknown {
    return this.characteristics.get(name)?.value;
  }
}

class FakeAccessory {
  readonly services: FakeService[] = [];

  getService(type: string): FakeService | undefined {
    return this.services.find((s) => s.type === type && s.subtype === undefined);
  }
  getServiceById(type: string, subtype: string): FakeService | undefined {
    return this.services.find((s) => s.type === type && s.subtype === subtype);
  }
  addService(type: string, name: string, subtype?: string): FakeService {
    const service = new FakeService(type, subtype);
    service.setCharacteristic('Name', name);
    this.services.push(service);
    return service;
  }
}

const Service = { AccessoryInformation: 'AccessoryInformation', Switch: 'Switch' };
const Characteristic = {
  Manufacturer: 'Manufacturer',
  Model: 'Model',
  SerialNumber: 'SerialNumber',
  On: 'On',
  ConfiguredName: 'ConfiguredName',
};

function platform(): never {
  return {
    Service,
    Characteristic,
    api: { hap: { HapStatusError: class extends Error {}, HAPStatus: {} } },
    client: { setAction: async () => {} },
    log: { error() {}, info() {}, warn() {}, debug() {}, success() {}, log() {} },
  } as never;
}

function startAccessory(accessory: FakeAccessory): void {
  // Constructing the accessory is what Homebridge does on every start.
  new VestaboardAccessory(platform(), accessory as never);
}

function quietSwitch(accessory: FakeAccessory): FakeService {
  const service = accessory.getServiceById(Service.Switch, 'quiet');
  assert.ok(service, 'quiet switch exists');
  return service;
}

describe('VestaboardAccessory switch names', () => {
  it('keeps a renamed switch name across a restart', () => {
    const accessory = new FakeAccessory();
    accessory.addService(Service.AccessoryInformation, 'Info');

    startAccessory(accessory);
    assert.equal(quietSwitch(accessory).value(Characteristic.ConfiguredName), 'Quiet');
    assert.ok(quietSwitch(accessory).optional.has(Characteristic.ConfiguredName));

    // The user renames the switch in Apple Home.
    quietSwitch(accessory).setCharacteristic(Characteristic.ConfiguredName, 'Bedtime');

    // Homebridge restarts and the plugin starts again over the same accessory.
    startAccessory(accessory);
    assert.equal(quietSwitch(accessory).value(Characteristic.ConfiguredName), 'Bedtime');
  });
});
