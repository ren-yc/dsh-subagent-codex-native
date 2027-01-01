'use strict';

const { TOOL_NAME } = require('./constants.cjs');

function contentText(content) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function cleanTaskText(text) {
  return String(text || '')
    .replace(/^Agent\s+\S+\s+sent a message:\s*/g, '')
    .replace(/Your final answer is delivered automatically if your parent is still online\.[^\n]*\n?/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Select messages that represent actual instructions from the lead, not
 * harness-injected context, repeat reminders, skill catalogs or tool results.
 */
function selectAgentInputs(messages) {
  const out = [];
  if (!Array.isArray(messages)) return out;
  for (const message of messages) {
    if (!message || message.role !== 'user') continue;
    const kind = message.source?.kind;
    if (kind !== undefined && kind !== 'user' && kind !== 'agent-message') continue;
    const text = cleanTaskText(contentText(message.content));
    if (!text) continue;
    out.push({
      id: message.id === undefined ? undefined : String(message.id),
      text,
      kind: kind || 'user',
    });
  }
  return out;
}

function findCallById(messages, callId) {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block?.type === 'tool-call' && block.id === callId) return block;
    }
  }
  return undefined;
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

/**
 * Find the most recent tool result answering `codex_relay_step`, if the loop has
 * not already moved past it with a new instruction or assistant message.
 */
function latestRelayToolResult(messages) {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message) continue;
    if (message.role === 'user') {
      const kind = message.source?.kind;
      if (kind === 'user' || kind === 'agent-message' || kind === undefined) return undefined;
      continue;
    }
    if (message.role === 'tool' && message.source?.kind === 'tool') {
      const call = findCallById(messages, message.source.callId);
      return call && call.name === TOOL_NAME ? { message, call } : undefined;
    }
    if (message.role === 'assistant') return undefined;
  }
  return undefined;
}

function parseRelayToolResult(message) {
  const text = contentText(message?.content);
  try {
    return JSON.parse(text);
  } catch {
    return { status: message?.isError ? 'error' : 'unknown', text };
  }
}

module.exports = {
  contentText,
  cleanTaskText,
  selectAgentInputs,
  findLastRelayCall,
  latestRelayToolResult,
  parseRelayToolResult,
};
