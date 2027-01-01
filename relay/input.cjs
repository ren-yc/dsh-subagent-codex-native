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
  return typeof text === 'string' ? text : String(text ?? '');
}

const RESULT_DELIVERY_GUIDANCE = 'Your final answer is delivered automatically if your '
  + 'parent is still online. Include the result and relevant evidence in that answer; the parent does not '
  + 'receive your full transcript, tool output, or reasoning. If your last action is a message to your '
  + 'parent, the completion notice omits your final answer; include the result and relevant evidence in that message.';

function taskText(message, initialInput) {
  const blocks = Array.isArray(message.content) ? message.content : [];
  const source = message.source;
  const attribution = blocks[0];
  const knownRelay = source?.kind === 'agent-message' && source.form === 'relay'
    && typeof source.senderSessionId === 'string' && source.senderSessionId.length > 0;
  const hasAttribution = knownRelay && blocks.length >= 2
    && attribution?.type === 'text' && typeof attribution.text === 'string'
    && /^Agent [^\r\n]+ sent a message: $/.test(attribution.text);
  if (!hasAttribution) return cleanTaskText(contentText(blocks));

  // Only standalone blocks from the attributed relay form prove the wrapper.
  // Historical merged blocks and matching literals inside the body stay intact.
  let end = blocks.length;
  if (initialInput && blocks.length >= 3 && blocks[end - 1]?.type === 'text'
    && blocks[end - 1].text === RESULT_DELIVERY_GUIDANCE) end -= 1;
  return cleanTaskText(contentText(blocks.slice(1, end)));
}

/**
 * Select messages that represent actual instructions from the lead, not
 * harness-injected context, repeat reminders, skill catalogs or tool results.
 */
function selectAgentInputs(messages) {
  const out = [];
  if (!Array.isArray(messages)) return out;
  let initialInput = true;
  for (const message of messages) {
    if (!message || message.role !== 'user') continue;
    const kind = message.source?.kind;
    if (kind !== undefined && kind !== 'user' && kind !== 'agent-message') continue;
    const text = taskText(message, initialInput);
    initialInput = false;
    if (!text.trim()) continue;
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

/**
 * Extract the structured relay JSON from a tool result. Accepts either raw JSON
 * (for programmatic callers/tests) or the human-readable summary + fenced JSON
 * block rendered by relay/tools.cjs for Web UI cards.
 */
function parseRelayToolResult(message) {
  const text = contentText(message?.content);
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try { return JSON.parse(trimmed); } catch {}
  }
  const fenceRe = /```(?:json)?\s*\n([\s\S]*?)\n```/g;
  let match;
  let lastBlock = null;
  while ((match = fenceRe.exec(text)) !== null) lastBlock = match[1];
  const candidates = lastBlock ? [lastBlock, text] : [text];
  for (const candidate of candidates) {
    const idx = candidate.lastIndexOf('\n{');
    const probe = idx >= 0 ? candidate.slice(idx + 1) : candidate;
    try { return JSON.parse(probe.trim()); } catch {}
  }
  return { status: message?.isError ? 'error' : 'unknown', text };
}

module.exports = {
  contentText,
  cleanTaskText,
  selectAgentInputs,
  findLastRelayCall,
  latestRelayToolResult,
  parseRelayToolResult,
};
