import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { API, Logging, PlatformConfig } from 'homebridge';

import { ENotEionPlatform } from '../src/platform.js';

/** Stands in for any Homebridge object: every property access and call returns it again. */
const chain: any = new Proxy(() => chain, { get: () => chain });

/** Minimal fake of the Homebridge API: records the didFinishLaunching and shutdown handlers. */
function fakeApi(configPath: string) {
  const handlers = new Map<string, () => void>();
  const api = {
    hap: { Service: chain, Characteristic: chain, uuid: { generate: (name: string) => name } },
    user: { configPath: () => configPath },
    platformAccessory: class {
      constructor() {
        return chain;
      }
    },
    registerPlatformAccessories() {},
    on(event: string, fn: () => void) {
      handlers.set(event, fn);
    },
  };
  return { api, emit: (event: string) => handlers.get(event)?.() };
}

function fakeLog() {
  const errors: string[] = [];
  const infos: string[] = [];
  const log = Object.assign((message: string) => infos.push(message), {
    info: (message: string) => infos.push(message),
    warn: (message: string) => infos.push(message),
    debug: (message: string) => infos.push(message),
    success: (message: string) => infos.push(message),
    log: (message: string) => infos.push(message),
    error: (message: string) => errors.push(message),
  });
  return { log: log as unknown as Logging, errors };
}

/** Build a platform with the given pushPort and a Homebridge config file at `configPath`. */
function createPlatform(pushPort: unknown, configPath: string) {
  const { api, emit } = fakeApi(configPath);
  const { log, errors } = fakeLog();
  const config = {
    platform: 'ENotEion',
    baseUrl: 'http://127.0.0.1:9',
    pushPort,
    // An explicit secret skips persisting a generated hash into the config file.
    pushSecret: 'test-secret',
  } as unknown as PlatformConfig;
  const platform = new ENotEionPlatform(log, config, api as unknown as API);
  // Keep the poll from touching the network.
  (platform.client as unknown as { getModes: () => Promise<null> }).getModes = async () => null;
  return { platform, emit, errors };
}

test('keeps Homebridge up on an invalid or bridge-owned pushPort', () => {
  const dir = mkdtempSync(join(tmpdir(), 'enotion-platform-'));
  try {
    const configPath = join(dir, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        bridge: { port: 51828 },
        platforms: [{ platform: 'ENotEion', _bridge: { port: 51829 } }],
      }),
    );

    const cases: [string, unknown, RegExp][] = [
      ['out of range (99999)', 99999, /whole number from 1 to 65535/],
      ['negative (-5)', -5, /whole number from 1 to 65535/],
      ['fractional (80.5)', 80.5, /whole number from 1 to 65535/],
      ["the main bridge's port", 51828, /already used by Homebridge/],
      ["a child bridge's port", 51829, /already used by Homebridge/],
    ];

    for (const [label, pushPort, message] of cases) {
      const { platform, emit, errors } = createPlatform(pushPort, configPath);
      try {
        assert.doesNotThrow(() => emit('didFinishLaunching'), `pushPort ${label} must not throw`);
        assert.equal(errors.length, 1, `pushPort ${label} should log exactly one error`);
        assert.match(errors[0], /pushPort/);
        assert.match(errors[0], message);
        assert.equal(
          (platform as unknown as { pushServer?: unknown }).pushServer,
          undefined,
          `pushPort ${label} must not start the push server`,
        );
        assert.ok(
          (platform as unknown as { pollTimer?: unknown }).pollTimer,
          `pushPort ${label} must fall back to polling`,
        );
      } finally {
        emit('shutdown');
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
