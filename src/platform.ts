import { readFileSync } from 'node:fs';

import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';

import { ENotEionClient } from './client.js';
import { VestaboardAccessory } from './platformAccessory.js';
import { PushServer } from './pushServer.js';
import { generateSecret, hashSecret, isHash, persistHashToConfig, verifySecret } from './secret.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

/**
 * Dynamic platform that publishes a single "Vestaboard" accessory and keeps its
 * Quiet/Public switches in sync via polling GET /state and (optionally) an
 * inbound push receiver fed by e-note-ion's [homebridge] notifier.
 */
export class ENotEionPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;
  public readonly client: ENotEionClient;

  private readonly cachedAccessories: PlatformAccessory[] = [];
  private vestaboard?: VestaboardAccessory;
  private pollTimer?: NodeJS.Timeout;
  private pushServer?: PushServer;
  private pushSecretHash = '';

  constructor(
    public readonly log: Logging,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    const baseUrl = String(config.baseUrl || '').replace(/\/+$/, '');
    this.client = new ENotEionClient(
      baseUrl,
      String(config.schedulerSecret || ''),
      String(config.stateSecret || ''),
      log,
    );

    // Stay inert until configured: with no baseUrl the platform registers
    // nothing and does no work, so installing it without configuration cannot
    // affect Homebridge.
    if (!baseUrl) {
      this.log.error('No "baseUrl" configured — add the e-note-ion webhook URL to the plugin config; the platform will not start until then.');
      return;
    }

    this.api.on('didFinishLaunching', () => {
      // Each step is guarded on its own so one failure cannot stop the others,
      // and nothing here can throw into Homebridge.
      this.guard('set up the Vestaboard accessory', () => this.setupAccessory());
      this.guard('resolve the push secret', () => this.resolvePushSecret());
      this.guard('start polling', () => this.startPolling());
      this.guard('start the push server', () => this.startPushServer());
    });

    this.api.on('shutdown', () => {
      if (this.pollTimer) {
        clearInterval(this.pollTimer);
      }
      this.pushServer?.stop();
    });
  }

  /** Restore accessories cached by Homebridge across restarts. */
  configureAccessory(accessory: PlatformAccessory): void {
    this.cachedAccessories.push(accessory);
  }

  /** Run one startup step, logging rather than throwing if it fails. */
  private guard(step: string, fn: () => void): void {
    try {
      fn();
    } catch (e) {
      this.log.error(`Failed to ${step}: ${(e as Error).message}`);
    }
  }

  private setupAccessory(): void {
    const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:vestaboard`);
    let accessory = this.cachedAccessories.find((a) => a.UUID === uuid);
    if (!accessory) {
      accessory = new this.api.platformAccessory('Vestaboard', uuid);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.log.info('Registered the Vestaboard accessory');
    }
    this.vestaboard = new VestaboardAccessory(this, accessory);
  }

  private async refresh(): Promise<void> {
    try {
      const modes = await this.client.getModes();
      if (modes && this.vestaboard) {
        this.vestaboard.updateMode('quiet', modes.quiet);
        this.vestaboard.updateMode('public', modes.public);
      }
    } catch (e) {
      this.log.debug(`Poll of /state failed: ${(e as Error).message}`);
    }
  }

  private startPolling(): void {
    const seconds = Math.max(15, Number(this.config.pollInterval) || 300);
    void this.refresh();
    this.pollTimer = setInterval(() => void this.refresh(), seconds * 1000);
  }

  /**
   * Resolve the push secret used to authenticate inbound push updates.
   *
   * Runs regardless of whether push is enabled. If `pushSecret` is blank, a new
   * secret is generated, its plaintext logged once (copy it into e-note-ion's
   * [homebridge].secret), and its hash persisted back to config.json. Clear the
   * field to rotate. An explicit value is used as-is: an existing hash is reused,
   * any other value is treated as a user-supplied plaintext.
   */
  private resolvePushSecret(): void {
    const configured = String(this.config.pushSecret || '').trim();
    if (configured) {
      this.pushSecretHash = isHash(configured) ? configured : hashSecret(configured);
      return;
    }
    const plaintext = generateSecret();
    this.pushSecretHash = hashSecret(plaintext);
    persistHashToConfig(this.api, PLATFORM_NAME, this.pushSecretHash, this.log);
    this.log.info(`Generated push secret — copy this into e-note-ion [homebridge].secret: ${plaintext}`);
  }

  private startPushServer(): void {
    if (!this.config.pushPort) {
      return;
    }
    const port = Number(this.config.pushPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      this.log.error(`"pushPort" must be a whole number from 1 to 65535 (got ${String(this.config.pushPort)}); push updates are disabled and polling continues.`);
      return;
    }
    if (this.bridgePorts().has(port)) {
      this.log.error(`"pushPort" ${port} is already used by Homebridge (a bridge or child bridge port); choose another. Push updates are disabled and polling continues.`);
      return;
    }
    this.pushServer = new PushServer(
      port,
      (provided) => verifySecret(provided, this.pushSecretHash),
      this.log,
      (characteristic, value) => this.vestaboard?.updateMode(characteristic, value),
    );
    this.pushServer.start();
  }

  /**
   * Ports Homebridge itself listens on: the main bridge and every child bridge
   * in config.json (`bridge.port`, and `_bridge.port` on each platform or
   * accessory entry, including this one). Unreadable config yields an empty set.
   */
  private bridgePorts(): Set<number> {
    const ports = new Set<number>();
    const add = (value: unknown) => {
      const port = Number(value);
      if (Number.isInteger(port)) {
        ports.add(port);
      }
    };
    add((this.config as { _bridge?: { port?: unknown } })._bridge?.port);
    try {
      const file = JSON.parse(readFileSync(this.api.user.configPath(), 'utf8')) as {
        bridge?: { port?: unknown };
        platforms?: { _bridge?: { port?: unknown } }[];
        accessories?: { _bridge?: { port?: unknown } }[];
      };
      add(file.bridge?.port);
      for (const entry of [...(file.platforms ?? []), ...(file.accessories ?? [])]) {
        add(entry?._bridge?.port);
      }
    } catch (e) {
      this.log.debug(`Could not read Homebridge config to check bridge ports: ${(e as Error).message}`);
    }
    return ports;
  }
}
