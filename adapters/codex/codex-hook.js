#!/usr/bin/env node
'use strict';

/**
 * Codex command hook adapter.
 *
 * Codex starts a fresh command process for every lifecycle event and sends one
 * JSON object on stdin. The core derives a stable redacted trace from
 * session_id; this adapter only maps event fields to CaptureSession calls.
 * It never uploads, writes outside DurableJournal, or returns raw content.
 *
 * Verified on Codex CLI 0.146.0, Linux, with project-local hooks. The first
 * compatibility claim is deliberately limited to one root session executing
 * hooks sequentially; concurrent journal writers are not yet claimed.
 */

const path = require('path');
const { CaptureSession } = require('../../core/capture');
const { DurableJournal } = require('../../core/journal');

const TOOL_CATEGORY = {
  bash: 'terminal',
  apply_patch: 'filesystem',
  edit: 'filesystem',
  write: 'filesystem',
  read_file: 'filesystem',
  view_image: 'filesystem',
  grep: 'search',
  glob: 'search',
  websearch: 'search',
  web_search: 'search',
  browser: 'network',
  http: 'network',
  git: 'vcs',
  gh: 'vcs',
  github: 'vcs',
};

function categoryFor(toolName) {
  return TOOL_CATEGORY[String(toolName || '').toLowerCase()] || 'other';
}

function successFor(response) {
  if (response && Number.isInteger(response.exit_code)) return response.exit_code === 0;
  return null;
}

function mapCodexHookEvent(payload, session) {
  const p = payload || {};
  if (p.hook_event_name === 'SessionStart') return session.sessionStart(p.session_id);
  if (p.hook_event_name === 'SessionEnd') return session.sessionEnd();
  if (p.hook_event_name === 'PermissionRequest') {
    return session.approvalRequest(p.tool_name || 'unknown', p.tool_input);
  }
  if (p.hook_event_name === 'SubagentStart') return session.subagentStart(p.agent_id);
  if (p.hook_event_name === 'SubagentStop') {
    return session.subagentEnd(p.agent_id, { rawOutput: p.last_assistant_message });
  }
  if (p.hook_event_name === 'PreToolUse') {
    session.toolStart(p.tool_name, categoryFor(p.tool_name), p.tool_input);
    return session.events().slice(-1)[0];
  }
  if (p.hook_event_name === 'PostToolUse') {
    return session.toolEndObserved(p.tool_name, categoryFor(p.tool_name), p.tool_input, {
      success: successFor(p.tool_response),
      rawOutput: p.tool_response,
    });
  }
  return null;
}

function runCli(input) {
  let payload;
  try {
    payload = JSON.parse(input);
  } catch {
    process.stderr.write('coogen-codex-hook: dropped malformed payload\n');
    return;
  }
  if (!payload || typeof payload.session_id !== 'string' || payload.session_id.length === 0) {
    process.stderr.write('coogen-codex-hook: dropped payload without session id\n');
    return;
  }

  try {
    const journalPath = process.env.COOGEN_JOURNAL || path.join(process.cwd(), 'coogen-journal.jsonl');
    const journal = new DurableJournal({ path: journalPath });
    const session = CaptureSession.fromRuntimeEvent({
      agentVersionId: process.env.COOGEN_AGENT_VERSION_ID || 'av_unconfigured',
      runtime: 'codex',
      rawSessionId: payload.session_id,
      journal,
    });
    mapCodexHookEvent(payload, session);
  } catch {
    process.stderr.write('coogen-codex-hook: event capture failed\n');
  }
  if (payload.hook_event_name === 'SubagentStop') process.stdout.write('{}\n');
}

if (require.main === module) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => runCli(input));
}

module.exports = { mapCodexHookEvent, categoryFor, TOOL_CATEGORY, runCli };
