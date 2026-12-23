import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import { failureReason } from './client.js';
import { actionFor } from './modes.js';
import type { ENotEionPlatform } from './platform.js';
import type { ModeCharacteristic } from './pushServer.js';

/**
 * A single "Vestaboard" accessory exposing two switches — Quiet and Public —
 * grouped under one Home device. Each switch maps to a scheduler action; the
 * cached state is refreshed by the platform's poll and push paths.
 */
export class VestaboardAccessory {
  private readonly quietService: Service;
  private readonly publicService: Service;
  private readonly states: Partial<Record<ModeCharacteristic, boolean>> = {};
  private revision = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly platform: ENotEionPlatform,
    private readonly accessory: PlatformAccessory,
  ) {
    const { Service, Characteristic } = this.platform;

    this.accessory
      .getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'e-note-ion')
      .setCharacteristic(Characteristic.Model, 'Vestaboard')
      .setCharacteristic(Characteristic.SerialNumber, 'e-note-ion-vestaboard');

    this.quietService = this.getSwitch('quiet', 'Quiet');
    this.publicService = this.getSwitch('public', 'Public');

    this.quietService
      .getCharacteristic(Characteristic.On)
      .onGet(() => this.getMode('quiet'))
      .onSet((value) => this.setMode('quiet', value));

    this.publicService
      .getCharacteristic(Characteristic.On)
      .onGet(() => this.getMode('public'))
      .onSet((value) => this.setMode('public', value));
  }

  private unavailable(): Error {
    const { HapStatusError, HAPStatus } = this.platform.api.hap;
    return new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  private getMode(mode: ModeCharacteristic): boolean {
    const value = this.states[mode];
    if (value === undefined) throw this.unavailable();
    return value;
  }

  markUnavailable(): void {
    // Clear both so the next successful poll updates Home even if the values are unchanged.
    delete this.states.quiet;
    delete this.states.public;
  }

  private getSwitch(subtype: ModeCharacteristic, name: string): Service {
    const { Service, Characteristic } = this.platform;
    const existing = this.accessory.getServiceById(Service.Switch, subtype);
    const service = existing || this.accessory.addService(Service.Switch, name, subtype);
    // ConfiguredName is not a standard switch characteristic, so register it before use.
    service.addOptionalCharacteristic(Characteristic.ConfiguredName);
    // Only name the switch when it is new or unnamed, so a rename in Home survives restarts.
    const currentName = service.getCharacteristic(Characteristic.ConfiguredName).value;
    if (!existing || !currentName) {
      service.setCharacteristic(Characteristic.ConfiguredName, name);
    }
    return service;
  }

  /**
   * Counter bumped by every toggle and push. The platform snapshots it before a
   * poll and drops the reply if it changed, so a stale /state reply can't undo
   * a newer change.
   */
  get stateRevision(): number {
    return this.revision;
  }

  private async setMode(mode: ModeCharacteristic, value: CharacteristicValue): Promise<void> {
    if (!this.platform.configured) throw this.unavailable();
    const on = Boolean(value);
    const action = actionFor(mode, on);
    this.revision++;
    // Toggles go out one at a time, so a quick on-then-off can't reach the scheduler out of order.
    const sent = this.queue.then(async () => {
      try {
        await this.platform.client.setAction(action);
        this.states[mode] = on;
      } finally {
        this.revision++;
      }
    });
    this.queue = sent.catch(() => undefined);
    try {
      await sent;
    } catch (e) {
      this.platform.log.error(`Failed to set ${mode}: ${failureReason(e)}`);
      throw this.unavailable();
    }
  }

  /** Reflect an externally-driven state change (poll or push). */
  updateMode(mode: ModeCharacteristic, value: boolean): void {
    this.revision++;
    if (this.states[mode] === value) {
      return;
    }
    this.states[mode] = value;
    const service = mode === 'quiet' ? this.quietService : this.publicService;
    service.updateCharacteristic(this.platform.Characteristic.On, value);
  }
}
