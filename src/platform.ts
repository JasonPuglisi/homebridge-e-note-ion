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

import { ENotEionClient, failureReason, SchedulerError } from './client.js';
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

  public readonly configured: boolean;
  private failedPolls = 0;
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

    const baseUrl = String(config.baseUrl || '').trim().replace(/\/+$/, '');
    this.configured = /^https?:\/\//i.test(baseUrl) && URL.canParse(baseUrl);
    this.client = new ENotEionClient(
      baseUrl,
      String(config.schedulerSecret || ''),
      String(config.stateSecret || ''),
    );

    if (!this.configured) {
      this.log.error('Set "baseUrl" to the scheduler HTTP or HTTPS URL. The platform will stay inactive.');
      return;
    }
    for (const key of ['stateSecret', 'schedulerSecret']) {
      if (!String(config[key] || '').trim()) this.log.warn(`"${key}" is blank. Check the scheduler credentials.`);
    }

    this.api.on('didFinishLaunching', () => {
      this.guard('set up the Vestaboard accessory', () => this.setupAccessory());
      this.guard('start polling', () => this.startPolling());
      this.guard('configure push updates', () => this.startPushServer());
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
    if (!this.configured && accessory.UUID === this.api.hap.uuid.generate(`${PLUGIN_NAME}:vestaboard`)) {
      // Keep room assignments and automations while misconfigured, but fail reads and writes.
      this.guard('restore cached switches', () => new VestaboardAccessory(this, accessory));
    }
  }

  /** Run one startup step, logging rather than throwing if it fails. */
  private guard(step: string, fn: () => void): void {
    try {
      fn();
    } catch {
      this.log.error(`Failed to ${step}.`);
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
    // Snapshot before the request: a toggle or push that lands while it is in
    // flight makes this reply older than the cached state, so it is dropped.
    const revision = this.vestaboard?.stateRevision;
    try {
      const modes = await this.client.getModes();
      if (!this.vestaboard || this.vestaboard.stateRevision !== revision) return;
      if (!modes) throw new SchedulerError('Missing or invalid modes');
      this.vestaboard.updateMode('quiet', modes.quiet);
      this.vestaboard.updateMode('public', modes.public);
      if (this.failedPolls) this.log.info('Polling /state recovered.');
      this.failedPolls = 0;
    } catch (error) {
      if (this.vestaboard?.stateRevision !== revision) return;
      if (++this.failedPolls === 1) this.log.warn(`Poll of /state failed: ${failureReason(error)}`);
      if (this.failedPolls >= 2) this.vestaboard?.markUnavailable();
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
   * Runs only once push has a usable port, so polling never changes config.json.
   * If `pushSecret` is blank, a new secret is generated, its plaintext logged once
   * (copy it into e-note-ion's [homebridge].secret), and its hash persisted back
   * to config.json. Clear the field to rotate. An explicit value is used as-is:
   * an existing hash is reused, any other value is treated as a user-supplied
   * plaintext.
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
    if (this.config.pushPort == null || this.config.pushPort === '') {
      return;
    }
    const port = typeof this.config.pushPort === 'string' ? Number(this.config.pushPort) : this.config.pushPort;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      this.log.error(`"pushPort" must be a whole number from 1 to 65535; push updates are disabled and polling continues.`);
      return;
    }
    const reserved = this.bridgePorts();
    if (!reserved) return;
    if (reserved.has(port)) {
      this.log.error(`"pushPort" ${port} is already used by Homebridge (a bridge or child bridge port); choose another. Push updates are disabled and polling continues.`);
      return;
    }
    this.resolvePushSecret();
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
   * accessory entry, including this one). Skip push if the ports cannot be checked.
   */
  private bridgePorts(): Set<number> | undefined {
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
    } catch {
      this.log.error('Cannot check bridge ports in config.json. Push updates are disabled and polling continues.');
      return undefined;
    }
    return ports;
  }
}
