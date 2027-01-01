'use strict';

const { MODEL, PRESET_ID, PROVIDER, TOOL_NAME } = require('./constants.cjs');
const { assertDelegatedChild } = require('./identity.cjs');
const {
  contentText,
  selectAgentInputs,
  latestRelayToolResult,
  parseRelayToolResult,
} = require('./input.cjs');

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error('codex-native-relay request aborted');
  err.name = 'AbortError';
  return err;
}

function lastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === 'user') {
      const kind = message.source?.kind;
      if (kind !== undefined && kind !== 'user' && kind !== 'agent-message') continue;
      const text = contentText(message.content).trim();
      if (text) return text;
    }
  }
  return '';
}

function titleFromRequest(options) {
  const text = lastUserText(options.messages)
    .replace(/\s+/g, ' ')
    .replace(/^Agent\s+\S+\s+sent a message:\s*/i, '')
    .trim();
  if (!text) return 'Codex relay task';
  return Array.from(text).slice(0, 40).join('');
}

function formatToolResultForAdapter(value) {
  return JSON.stringify(value || {});
}

function assertRelayRoute(route, expected) {
  if (route?.provider !== expected.provider || route?.model !== expected.model) {
    throw new Error(`codex-native-relay: unsupported model route "${String(route?.provider)}/${String(route?.model)}"; relay child sessions do not support model switching. Restore "${expected.provider}/${expected.model}" in this child's model selector before continuing.`);
  }
}

function buildFinalText(result) {
  if (result && typeof result.text === 'string' && result.text.length) {
    return result.text;
  }
  if (result?.status === 'failed') {
    return `Codex relay failed: ${result.error || result.text || 'unknown error'}`;
  }
  if (result?.status === 'aborted') {
    return result.text || 'Codex turn was interrupted.';
  }
  return 'Codex relay finished with no output text.';
}

function matchesAuthoritativeResult(result, snapshot) {
  return snapshot && ['threadId', 'turnId', 'status', 'text']
    .every((key) => result?.[key] === snapshot[key]);
}

class RelayLlmAdapter {
  constructor({ broker, provider = PROVIDER, model = MODEL, preset = PRESET_ID, logger }) {
    this.broker = broker;
    this.provider = provider;
    this.model = model;
    this.preset = preset;
    this.logger = logger;
    this.issuedCalls = new Map();
  }

  providerInfo(provider) {
    return { id: provider, name: 'Codex Native Relay' };
  }

  providerRetryPolicy() {
    return {
      mode: 'normal',
      maxRetries: 0,
      retryableCodes: [],
      backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    };
  }

  imageRequestPricing() {
    return undefined;
  }

  imageRequestTarget(_provider, _model, image) {
    return {
      width: image.width,
      height: image.height,
      maxImageBytes: image.bytes,
      imageTargetBytes: image.bytes,
    };
  }

  async listModels(provider) {
    return [{
      provider,
      id: this.model,
      name: 'Codex relay (native app-server)',
      description: 'Deterministic DSH relay route whose worker is a local Codex app-server thread.',
    }];
  }

  async resolveModel(provider, model, signal) {
    if (signal?.aborted) throw abortError(signal);
    assertRelayRoute({ provider, model }, this);
    return {
      provider,
      id: model,
      name: 'Codex relay (native app-server)',
      description: 'Deterministic DSH relay route whose worker is a local Codex app-server thread.',
    };
  }

  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    };
  }

  *yieldText(text) {
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }

  *yieldRelayCall(sessionId) {
    const call = this.broker.nextToolCall(sessionId);
    const runtime = this.broker.getState(sessionId)?.runtime;
    this.issuedCalls.set(sessionId, { id: call.id, session: this.broker.sessionOf(sessionId),
      runtime, controller: runtime?.controller, clientGeneration: runtime?.client?.generation });
    // Passing a distinct monotonic `poll` sequence number ensures DSH's repeat-tool
    // reminder (which keys on identical tool name + arguments) never mistakes
    // normal long-running Codex polling for a stuck loop and injects alarming
    // "repeating tool call" bubbles into the user-visible Session UI.
    const argumentText = JSON.stringify({ poll: call.sequence });
    yield { type: 'block-start', index: 0, blockType: 'tool-call' };
    yield {
      type: 'tool-call-delta',
      index: 0,
      id: call.id,
      name: TOOL_NAME,
      argumentsDelta: argumentText,
    };
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: call.id, name: TOOL_NAME, arguments: argumentText },
    };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  }

  /**
   * Check whether the child Session's `next-turn` inbox currently holds unclaimed
   * messages (e.g. a user pressing plain Enter in Web UI with busyEnter='queue').
   * Because our relay adapter otherwise stays inside ONE DSH turn polling until
   * Codex finishes, `next-turn` messages would not be admitted by DSH loop until
   * then. Replaying inbox splice events gives the exact current `next-turn` list
   * without touching private Agent internals.
   */
  hasPendingNextTurnItems(sessionId, messages) {
    try {
      const session = this.broker.sessionOf(sessionId);
      if (!session) return false;
      const events = typeof session.ownEvents === 'function' ? session.ownEvents() : [];
      let nextTurn = [];
      for (const ev of events) {
        if (ev?.type !== 'agent/inbox/spliced' || ev.data?.target !== 'next-turn') continue;
        const start = Number(ev.data.start) || 0;
        const removed = Number(ev.data.removedCount) || 0;
        const inserted = Array.isArray(ev.data.inserted) ? ev.data.inserted : [];
        nextTurn.splice(start, removed, ...inserted);
      }
      if (!nextTurn.length) return false;
      const knownIds = new Set();
      for (const m of messages || []) if (m?.id !== undefined) knownIds.add(String(m.id));
      return nextTurn.some((m) => {
        if (!m) return false;
        const kind = m.source?.kind;
        if (kind !== undefined && kind !== 'user' && kind !== 'agent-message') return false;
        return !(m.id !== undefined && knownIds.has(String(m.id)));
      });
    } catch {
      return false;
    }
  }

  async *stream(options) {
    const signal = options?.signal;
    if (signal?.aborted) throw abortError(signal);

    if (options?.purpose === 'session-title') {
      yield* this.yieldText(titleFromRequest(options));
      return;
    }
    if (options?.purpose !== undefined) {
      throw new Error(`codex-native-relay: auxiliary purpose "${String(options.purpose)}" is not supported`);
    }

    const sessionId = options?.sessionId === undefined ? undefined : String(options.sessionId);
    if (!sessionId) throw new Error('codex-native-relay: a child session id is required');
    assertRelayRoute(options, this);

    const messages = Array.isArray(options.messages) ? options.messages : [];
    const toolNames = Array.isArray(options.tools) ? options.tools.map((tool) => tool?.name).filter(Boolean) : [];
    const header = this.broker.sessionHeader(sessionId);
    assertDelegatedChild({ sessionId, header, expectedPreset: this.preset });

    if (!toolNames.includes(TOOL_NAME) || toolNames.length !== 1) {
      throw new Error(`codex-native-relay: relay child must only be offered "${TOOL_NAME}" (offered: ${toolNames.join(', ') || 'none'})`);
    }
    this.broker.noteAdapterCall(sessionId, {
      toolNames,
      messageCount: messages.length,
      lastRole: messages[messages.length - 1]?.role,
      header,
    });

    const snapshot = this.broker.adapterSnapshot(sessionId);
    const latestResult = latestRelayToolResult(messages);
    if (latestResult) {
      const parsed = parseRelayToolResult(latestResult.message);
      const issued = this.issuedCalls.get(sessionId);
      const runtime = this.broker.getState(sessionId)?.runtime;
      const receipt = this.broker.getState(sessionId)?.adapterCallReceipt;
      const currentCall = issued?.id === latestResult.call.id
        && issued.session === this.broker.sessionOf(sessionId)
        && (receipt?.id === issued.id && receipt.finished
          ? receipt.session === issued.session && receipt.runtime === runtime
            && receipt.controller === runtime?.controller && receipt.clientGeneration === runtime?.client?.generation
          : issued.runtime === runtime && issued.controller === runtime?.controller
            && issued.clientGeneration === runtime?.client?.generation);
      if (latestResult.message.isError && currentCall) {
        this.issuedCalls.delete(sessionId);
        throw new Error('codex-native-relay: relay step failed: '
          + (contentText(latestResult.message.content) || 'the broker could not recover the Codex worker'));
      }
      if (currentCall && receipt?.finished && matchesAuthoritativeResult(parsed, receipt.operationFailure)) {
        this.issuedCalls.delete(sessionId);
        throw new Error('codex-native-relay: relay step failed: ' + (parsed.text || 'the broker could not verify the Codex worker'));
      }
      // Tool history can outlive the Session object and the worker process.
      // Only the broker can establish a result's current lifecycle and turn.
      if (latestResult.message.isError || !matchesAuthoritativeResult(parsed, snapshot)) {
        yield* this.yieldRelayCall(sessionId);
        return;
      }
      const status = parsed.status;
      if (status === 'running' || status === 'waitingForInput' || status === 'uncertain') {
        // If the user queued a message on `next-turn` (plain Enter in Web UI),
        // finish this DSH turn right now so DSH loop immediately starts the next
        // DSH turn and admits that message into the running Codex turn via steer.
        if (this.hasPendingNextTurnItems(sessionId, messages)) {
          yield* this.yieldText('Yielding this turn to deliver your queued message to the running Codex worker.');
          return;
        }
        yield* this.yieldRelayCall(sessionId);
        return;
      }
      if (status === 'yield-turn') {
        yield* this.yieldText(parsed.text || 'Yielding this turn to deliver your queued message to the Codex worker.');
        return;
      }
      if (status === 'completed' || status === 'failed' || status === 'aborted') {
        yield* this.yieldText(buildFinalText(snapshot));
        return;
      }
      throw new Error(`codex-native-relay: unrecognized relay tool status "${String(status)}"`);
    }

    const inputs = selectAgentInputs(messages);
    if (!inputs.length) {
      if (snapshot && ['completed', 'failed', 'aborted'].includes(snapshot.status)) {
        yield* this.yieldText(buildFinalText(snapshot));
        return;
      }
    }
    yield* this.yieldRelayCall(sessionId);
  }
}

module.exports = { RelayLlmAdapter, assertRelayRoute, contentText, lastUserText, formatToolResultForAdapter };
