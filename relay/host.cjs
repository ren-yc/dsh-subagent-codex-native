'use strict';

const path = require('node:path');
const {
  MODEL,
  PRESET_ID,
  PROVIDER,
  RELAY_TOOLS_SUBPATH,
  SERVICE_NAME,
  TOOL_NAME,
} = require('./constants.cjs');
const { RelayBroker } = require('./broker.cjs');
const { RelayLlmAdapter } = require('./adapter.cjs');

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeRelayConfig(rawConfig) {
  if (rawConfig !== undefined && (rawConfig === null || typeof rawConfig !== 'object' || Array.isArray(rawConfig))) {
    throw new Error('config.relay must be an object');
  }
  const raw = rawConfig || {};
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new Error('config.relay.enabled must be a boolean');
  }
  const enabled = raw.enabled === true;
  const provider = raw.provider === undefined ? PROVIDER : raw.provider;
  const model = raw.model === undefined ? MODEL : raw.model;
  const preset = raw.preset === undefined ? PRESET_ID : raw.preset;
  if (!nonEmptyString(provider)) throw new Error('config.relay.provider must be a non-empty string');
  if (!nonEmptyString(model)) throw new Error('config.relay.model must be a non-empty string');
  if (!nonEmptyString(preset)) throw new Error('config.relay.preset must be a non-empty string');
  let waitSliceMs = 2000;
  if (raw.waitSliceMs !== undefined) {
    if (typeof raw.waitSliceMs !== 'number' || !Number.isFinite(raw.waitSliceMs) || raw.waitSliceMs <= 0) {
      throw new Error('config.relay.waitSliceMs must be a positive finite number');
    }
    waitSliceMs = raw.waitSliceMs;
  }
  let stateDir;
  if (raw.stateDir !== undefined) {
    if (!nonEmptyString(raw.stateDir) || !path.isAbsolute(raw.stateDir)) {
      throw new Error('config.relay.stateDir must be an absolute path');
    }
    stateDir = path.resolve(raw.stateDir);
  }
  return {
    enabled,
    provider,
    model,
    preset,
    waitSliceMs,
    stateDir,
  };
}

function relayPresetDefinition(relay) {
  return {
    id: relay.preset,
    name: 'Codex Native Relay',
    description: 'DSH shell for a native Codex app-server worker; only the relay step tool is exposed.',
    order: 900,
    plugins: [
      {
        id: 'codex-native-relay-tool-registry',
        name: '@deepseek-ai/dsh-tool-registry-native',
        config: { allow: [TOOL_NAME] },
      },
      {
        id: 'codex-native-relay-tools',
        name: RELAY_TOOLS_SUBPATH,
      },
    ],
  };
}

/**
 * Register the relay host pieces on the Host plugin fiber.
 * Registers the deterministic adapter, relay preset, and Codex app-server broker.
 */
function applyRelayHost(ctx, config, options = {}) {
  const relay = config.relay;
  if (!relay?.enabled) return;
  const logger = ctx.logger;
  const deps = options.deps || options;
  const shareAux = typeof options.shareAux === 'function' ? options.shareAux : undefined;
  const broker = new RelayBroker({ config, baseConfig: config, deps, logger, ctx, shareAux });
  ctx.provide(SERVICE_NAME, broker);
  ctx.effect(() => () => broker.dispose(), 'codex-native-relay.broker');

  const runtimes = new Set();
  const originalEnsure = broker.ensureRuntime.bind(broker);
  broker.ensureRuntime = (sessionId) => {
    const runtime = originalEnsure(sessionId);
    runtimes.add(runtime);
    return runtime;
  };

  const adapter = new RelayLlmAdapter({
    broker,
    provider: relay.provider,
    model: relay.model,
    preset: relay.preset,
    logger,
  });

  ctx.inject(['llm', 'agentPresets'], (child) => {
    child.effect(async () => {
      let disposeAdapter;
      let disposePreset;
      try {
        disposeAdapter = child.llm.registerAdapter([relay.provider], adapter);
        disposePreset = await child.agentPresets.register(relayPresetDefinition(relay));
        broker.notePreset({ registered: true, error: undefined });
        logger?.info?.(`codex-native-relay: adapter ${relay.provider}/${relay.model} and preset ${relay.preset} registered`);
      } catch (err) {
        const message = String(err?.message || err);
        broker.notePreset({ registered: false, error: message });
        logger?.warn?.(`codex-native-relay: host setup failed: ${message}`);
        if (disposePreset) {
          try { await disposePreset(); } catch {}
        }
        try { disposeAdapter?.(); } catch {}
        throw err;
      }
      return async () => {
        if (disposePreset) {
          try { await disposePreset(); } catch {}
        }
        try { disposeAdapter?.(); } catch {}
      };
    }, 'codex-native-relay.host');
  });

  return {
    broker,
    shareAuxToWorkers() {
      if (typeof shareAux !== 'function') return;
      for (const runtime of runtimes) {
        try { shareAux(runtime.controller); } catch {}
      }
    },
  };
}

module.exports = {
  normalizeRelayConfig,
  relayPresetDefinition,
  applyRelayHost,
};
