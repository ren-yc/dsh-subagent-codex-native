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
  const raw = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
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
 * Registers the deterministic adapter and the relay preset; the Codex
 * app-server broker will be added while the same service seam stays in place.
 */
function applyRelayHost(ctx, config) {
  const relay = config.relay;
  if (!relay?.enabled) return;
  const logger = ctx.logger;
  const broker = new RelayBroker({ config, logger, ctx });
  ctx.provide(SERVICE_NAME, broker);
  ctx.effect(() => () => broker.dispose(), 'codex-native-relay.broker');

  const adapter = new RelayLlmAdapter({
    broker,
    provider: relay.provider,
    model: relay.model,
    logger,
  });

  ctx.inject(['llm', 'agentPresets'], async (child) => {
    try {
      const disposeAdapter = child.llm.registerAdapter([relay.provider], adapter);
      child.effect(() => () => {
        try { disposeAdapter(); } catch {}
      }, 'codex-native-relay.adapter');

      const definition = relayPresetDefinition(relay);
      const disposePreset = await child.agentPresets.register(definition);
      broker.notePreset({ registered: true, error: undefined });
      child.effect(() => () => disposePreset(), 'codex-native-relay.preset');
      logger?.info?.(`codex-native-relay: adapter ${relay.provider}/${relay.model} and preset ${relay.preset} registered`);
    } catch (err) {
      const message = String(err?.message || err);
      broker.notePreset({ registered: false, error: message });
      logger?.warn?.(`codex-native-relay: host setup failed: ${message}`);
      throw err;
    }
  });
}

module.exports = {
  normalizeRelayConfig,
  relayPresetDefinition,
  applyRelayHost,
};
