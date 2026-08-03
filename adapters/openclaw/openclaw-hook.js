#!/usr/bin/env node
'use strict';

/**
 * openclaw-hook.js — the INSTALLABLE hook entry of the Coogen OpenClaw plugin.
 *
 * OpenClaw invokes lifecycle hooks with a JSON payload; this script maps each
 * payload to exactly one frozen NormalizedTraceEvent (or drops it) per the
 * frozen mapping table packages/coogen-schema/docs/openclaw-event-map.md, and
 * appends it to the local Durable Observation Journal (JSONL file). Upload to
 * the Local Bridge is a separate step (uploader / driver) — hooks must stay
 * fast and offline-safe (§5.3: local append first, sync later).
 *
 * ── HONESTY (verification boundary) ─────────────────────────────────────────
 * This script is written against the documented OpenClaw hook lifecycle names
 * (mapHookEvent below). It is exercised by a replay of a real team task's tool
 * sequence through the same mapHookEvent() code path, and by test/l3-selfcheck.js
 * in this repo. Wiring it into a live OpenClaw installation has NOT been verified
 * by the maintainers on a real runtime — see the compatibility matrix in
 * README.md. Everything downstream of mapHookEvent — journal, redaction,
 * envelope, upload guard — is real and covered.
 *
 * ── Install (see README.md compatibility matrix before running) ─────────────
 *   openclaw hooks add --event 'session:*,tool:*,artifact:*,approval:*,subagent:*' \
 *     --command "node <checkout>/adapters/openclaw/openclaw-hook.js"
 *   env: COOGEN_JOURNAL   path of the JSONL journal (default ./coogen-journal.jsonl)
 *        COOGEN_AGENT_VERSION_ID   av_… identity of the running agent version
 *
 * Reads one JSON payload per stdin line (JSONL) — OpenClaw hook convention of
 * one process per event ALSO works (single line). Raw fields in the payload
 * (tool_input, tool_response, content, session_id) are hashed/dropped at this
 * boundary; they never reach the journal.
 */

const path = require('path');
const { CaptureSession } = require('../../core/capture');
const { DurableJournal } = require('../../core/journal');

// Minimal OpenClaw tool name → frozen `tool.category` mapping. Unknown → 'other'.
const TOOL_CATEGORY = {
  shell: 'terminal', bash: 'terminal', exec: 'terminal',
  read_file: 'filesystem', write_file: 'filesystem', edit_file: 'filesystem', apply_patch: 'filesystem',
  grep: 'search', glob: 'search', search: 'search',
  http: 'network', web_fetch: 'network', browser: 'network',
  git: 'vcs', gh: 'vcs',
};

function categoryFor(toolName) {
  return TOOL_CATEGORY[String(toolName || '').toLowerCase()] || 'other';
}

/**
 * mapHookEvent(payload, session) — one OpenClaw hook payload → capture call(s).
 * Returns the emitted NormalizedTraceEvent, or null when the payload is noise
 * (heartbeats, unknown hooks — the frozen map's "drop → null" row).
 *
 * Payload shape (documented hook interface):
 *   { hook_event_name, session_id?, tool_name?, tool_input?, tool_response?,
 *     success?, duration_ms?, content?, permission?, decision?, subagent_id?,
 *     error_class? }
 */
function mapHookEvent(payload, session) {
  const p = payload || {};
  switch (p.hook_event_name) {
    case 'SessionStart':
      return session.sessionStart(p.session_id || 'unknown-session');
    case 'ModelRequestStart':
      return session.modelStart();
    case 'ModelRequestEnd':
      return session.modelEnd({ durationMs: Number.isInteger(p.duration_ms) ? p.duration_ms : undefined });
    case 'PreToolUse': {
      // Raw tool_input is registered for the leak scan + reduced to callHash
      // inside toolStart; it never reaches the journal.
      session.toolStart(p.tool_name, categoryFor(p.tool_name), p.tool_input);
      return session.events().slice(-1)[0];
    }
    case 'PostToolUse': {
      // Pair by LIFO (the plugin's open-call stack); rawOutput is dropped at
      // this boundary (registered for the leak scan, never journaled).
      return session.toolEnd(null, {
        success: typeof p.success === 'boolean' ? p.success : null,
        durationMs: Number.isInteger(p.duration_ms) ? p.duration_ms : null,
        rawOutput: p.tool_response,
      });
    }
    case 'FileWrite':
      return session.artifactWrite(p.content != null ? p.content : '');
    case 'PermissionRequest':
      return session.approvalRequest(p.permission || 'unknown');
    case 'PermissionDecision':
      return session.approvalResolve(p.decision || 'unknown');
    case 'SubagentStart':
      return session.subagentStart(p.subagent_id || 'unknown-subagent');
    case 'SubagentStop':
      return session.subagentEnd(p.subagent_id || 'unknown-subagent', {
        success: typeof p.success === 'boolean' ? p.success : null,
      });
    case 'HookError':
      return session.error(p.error_class || 'internal');
    case 'SessionEnd':
      return session.sessionEnd();
    default:
      return null; // heartbeat / unknown / disabled-collection → drop (frozen map)
  }
}

// ── CLI main: stdin JSONL → journal file ────────────────────────────────────
if (require.main === module) {
  const journalPath = process.env.COOGEN_JOURNAL || path.join(process.cwd(), 'coogen-journal.jsonl');
  const agentVersionId = process.env.COOGEN_AGENT_VERSION_ID || 'av_unconfigured';
  const journal = new DurableJournal({ path: journalPath });
  const session = new CaptureSession({
    agentVersionId,
    journal,
    traceId: process.env.COOGEN_TRACE_ID || null,
  });

  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try {
        mapHookEvent(JSON.parse(line), session);
      } catch (e) {
        // Hooks must never crash the host runtime: journal an error event.
        try { session.error('validation'); } catch { /* last resort: drop */ }
        process.stderr.write(`coogen-openclaw-hook: dropped malformed payload (${e.message})\n`);
      }
    }
  });
  process.stdin.on('end', () => {
    if (buffer.trim()) {
      try { mapHookEvent(JSON.parse(buffer.trim()), session); } catch { /* trailing junk */ }
    }
    process.stderr.write(`coogen-openclaw-hook: journaled ${session.events().length} event(s) → ${journalPath}\n`);
  });
}

module.exports = { mapHookEvent, categoryFor, TOOL_CATEGORY };
