'use strict';

const { MODEL, PRESET_ID, PROVIDER, TOOL_NAME } = require('./constants.cjs');
const { assertDelegatedChild } = require('./identity.cjs');

function contentText(content) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function lastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === 'user') {
      const kind = message.source?.kind;
      if (kind !== undefined && kind !== 'user' && kind !== 'agent-message' && kind !== 'subagent-settled') continue;
      const text = contentText(message.content).trim();
      if (text) return text;
    }
  }
  return '';
}

function findLastRelayCall(messages) {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (let j = message.content.length - 1; j >= 0; j -= 1) {
      const block = message.content[j];
      if (block?.type === 'tool-call' && block.name === TOOL_NAME) return block;
    }
  }
  return undefined;
}

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error('codex-native-relay request aborted');
  err.name = 'AbortError';
  return err;
}

function titleFromRequest(options) {
  const text = lastUserText(options.messages)
    .replace(/\s+/g, ' ')
    .replace(/^Agent\s+\S+\s+sent a message:\s*/i, '')
    .trim();
  if (!text) return 'Codex relay task';
  return Array.from(text).slice(0, 40).join('');
}

class RelayLlmAdapter {
  constructor({ broker, provider = PROVIDER, model = MODEL, preset = PRESET_ID, logger }) {
    this.broker = broker;
    this.provider = provider;
    this.model = model;
    this.preset = preset;
    this.logger = logger;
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
    if (model !== this.model) {
      throw new Error(`codex-native-relay: unsupported model "${model}" (expected "${this.model}")`);
    }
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

  async *stream(options) {
    const signal = options?.signal;
    if (signal?.aborted) throw abortError(signal);

    if (options?.purpose === 'session-title') {
      const title = titleFromRequest(options);
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: title };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: title } };
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }
    if (options?.purpose !== undefined) {
      throw new Error(`codex-native-relay: auxiliary purpose "${String(options.purpose)}" is not supported`);
    }

    const sessionId = options?.sessionId === undefined ? undefined : String(options.sessionId);
    if (!sessionId) throw new Error('codex-native-relay: a child session id is required');
    if (options?.provider !== this.provider) throw new Error(`codex-native-relay: unexpected provider route "${String(options?.provider)}"`);

    const messages = Array.isArray(options.messages) ? options.messages : [];
    const toolNames = Array.isArray(options.tools) ? options.tools.map((tool) => tool?.name).filter(Boolean) : [];
    const header = this.broker.sessionHeader(sessionId);
    assertDelegatedChild({ sessionId, header, expectedPreset: this.preset });

    if (!toolNames.includes(TOOL_NAME)) {
      throw new Error(`codex-native-relay: the relay preset did not offer the required tool "${TOOL_NAME}"`);
    }
    this.broker.noteAdapterCall(sessionId, {
      toolNames,
      messageCount: messages.length,
      lastRole: messages[messages.length - 1]?.role,
      header,
    });

    const lastMessage = messages[messages.length - 1];
    const lastCall = findLastRelayCall(messages);
    const toolResult = lastMessage?.role === 'tool'
      && lastMessage.source?.kind === 'tool'
      && lastCall !== undefined
      && lastMessage.source.callId === lastCall.id
      ? lastMessage
      : undefined;

    if (toolResult !== undefined) {
      if (toolResult.isError) {
        throw new Error(`codex_relay_step failed: ${contentText(toolResult.content) || 'unknown tool error'}`);
      }
      const resultText = contentText(toolResult.content);
      const task = lastUserText(messages);
      const finalText = [
        'RELAY_PROBE_OK',
        `child_session=${sessionId}`,
        `task=${task.replace(/\s+/g, ' ').slice(0, 160)}`,
        `tool_result=${resultText.replace(/\s+/g, ' ').slice(0, 400)}`,
      ].join('\n');
      this.broker.recordFinal(sessionId, finalText);
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: finalText };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: finalText } };
      yield { type: 'finish', reason: { kind: 'stop' } };
      return;
    }

    const call = this.broker.nextToolCall(sessionId);
    const args = { action: 'advance' };
    const argumentText = JSON.stringify(args);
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
}

module.exports = { RelayLlmAdapter, contentText, lastUserText, findLastRelayCall };
