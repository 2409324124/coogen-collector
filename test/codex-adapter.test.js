'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const test = require('node:test');

const { CaptureSession } = require('../core/capture');
const { DurableJournal } = require('../core/journal');

test('separate Codex hook processes share a stable redacted trace', () => {
  const rawSessionId = 'thr_RAW-SESSION-MUST-NOT-APPEAR';
  const first = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_codex_test',
    runtime: 'codex',
    rawSessionId,
    journal: new DurableJournal(),
  });
  const second = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_codex_test',
    runtime: 'codex',
    rawSessionId,
    journal: new DurableJournal(),
  });

  const start = first.sessionStart(rawSessionId);
  const end = second.sessionEnd();

  assert.equal(start.traceId, end.traceId);
  assert.equal(start.sessionRefHash, end.sessionRefHash);
  assert.match(start.traceId, /^tr_[a-f0-9]{32}$/);
  assert.doesNotMatch(JSON.stringify([start, end]), /RAW-SESSION-MUST-NOT-APPEAR/);
});

test('PostToolUse reconstructs a complete tool end without an in-memory handle', () => {
  const rawArgs = { command: 'echo RAW-ARGS-MUST-NOT-APPEAR' };
  const first = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_codex_test',
    runtime: 'codex',
    rawSessionId: 'thr_tool_pair',
    journal: new DurableJournal(),
  });
  const second = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_codex_test',
    runtime: 'codex',
    rawSessionId: 'thr_tool_pair',
    journal: new DurableJournal(),
  });

  first.toolStart('Bash', 'terminal', rawArgs);
  const start = first.events()[0];
  const end = second.toolEndObserved('Bash', 'terminal', rawArgs, {
    success: true,
    durationMs: 7,
    rawOutput: 'RAW-OUTPUT-MUST-NOT-APPEAR',
  });

  assert.equal(start.traceId, end.traceId);
  assert.equal(start.tool.callHash, end.tool.callHash);
  assert.deepEqual(end.tool, {
    name: 'Bash',
    category: 'terminal',
    callHash: start.tool.callHash,
    success: true,
    durationMs: 7,
  });
  assert.doesNotMatch(JSON.stringify(end), /RAW-(ARGS|OUTPUT)-MUST-NOT-APPEAR/);
});

test('Codex PreToolUse records a redacted terminal tool start', () => {
  const { mapCodexHookEvent } = require('../adapters/codex/codex-hook');
  const session = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_codex_test',
    runtime: 'codex',
    rawSessionId: 'thr_pre_tool',
    journal: new DurableJournal(),
  });

  const event = mapCodexHookEvent({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'echo RAW-PRETOOL-MUST-NOT-APPEAR' },
  }, session);

  assert.equal(event.eventType, 'tool.start');
  assert.equal(event.tool.name, 'Bash');
  assert.equal(event.tool.category, 'terminal');
  assert.match(event.tool.callHash, /^sha256:[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(event), /RAW-PRETOOL-MUST-NOT-APPEAR/);
});

test('Codex PostToolUse records a complete tool end across processes', () => {
  const { mapCodexHookEvent } = require('../adapters/codex/codex-hook');
  const rawArgs = { command: 'printf RAW-CODEX-ARGS-MUST-NOT-APPEAR' };
  const first = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_codex_test', runtime: 'codex', rawSessionId: 'thr_codex_tool', journal: new DurableJournal(),
  });
  const second = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_codex_test', runtime: 'codex', rawSessionId: 'thr_codex_tool', journal: new DurableJournal(),
  });
  const start = mapCodexHookEvent({
    hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: rawArgs,
  }, first);
  const end = mapCodexHookEvent({
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: rawArgs,
    tool_response: { exit_code: 0, output: 'RAW-CODEX-OUTPUT-MUST-NOT-APPEAR' },
  }, second);

  assert.equal(end.eventType, 'tool.end');
  assert.equal(end.traceId, start.traceId);
  assert.equal(end.tool.callHash, start.tool.callHash);
  assert.equal(end.tool.name, 'Bash');
  assert.equal(end.tool.category, 'terminal');
  assert.equal(end.tool.success, true);
  assert.doesNotMatch(JSON.stringify(end), /RAW-CODEX-(ARGS|OUTPUT)-MUST-NOT-APPEAR/);
});

test('Codex session lifecycle maps to one stable trace', () => {
  const { mapCodexHookEvent } = require('../adapters/codex/codex-hook');
  const first = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_codex_test', runtime: 'codex', rawSessionId: 'thr_lifecycle', journal: new DurableJournal(),
  });
  const second = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_codex_test', runtime: 'codex', rawSessionId: 'thr_lifecycle', journal: new DurableJournal(),
  });

  const start = mapCodexHookEvent({ hook_event_name: 'SessionStart', session_id: 'thr_lifecycle' }, first);
  const end = mapCodexHookEvent({ hook_event_name: 'SessionEnd', session_id: 'thr_lifecycle' }, second);

  assert.equal(start.eventType, 'session.start');
  assert.equal(end.eventType, 'session.end');
  assert.equal(start.traceId, end.traceId);
});

test('Codex permission hooks record only the requested tool name', () => {
  const { mapCodexHookEvent } = require('../adapters/codex/codex-hook');
  const session = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_codex_test', runtime: 'codex', rawSessionId: 'thr_permission', journal: new DurableJournal(),
  });

  const event = mapCodexHookEvent({
    hook_event_name: 'PermissionRequest',
    tool_name: 'Bash',
    tool_input: { description: 'RAW-APPROVAL-REASON-MUST-NOT-APPEAR' },
  }, session);

  assert.equal(event.eventType, 'approval.request');
  assert.equal(event.extensions.permission, 'Bash');
  assert.doesNotMatch(JSON.stringify(event), /RAW-APPROVAL-REASON-MUST-NOT-APPEAR/);
});

test('Codex subagent lifecycle hashes the child agent id', () => {
  const { mapCodexHookEvent } = require('../adapters/codex/codex-hook');
  const rawAgentId = 'agent_RAW-CHILD-ID-MUST-NOT-APPEAR';
  const first = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_codex_test', runtime: 'codex', rawSessionId: 'thr_subagent', journal: new DurableJournal(),
  });
  const second = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_codex_test', runtime: 'codex', rawSessionId: 'thr_subagent', journal: new DurableJournal(),
  });

  const start = mapCodexHookEvent({ hook_event_name: 'SubagentStart', agent_id: rawAgentId }, first);
  const end = mapCodexHookEvent({
    hook_event_name: 'SubagentStop',
    agent_id: rawAgentId,
    last_assistant_message: 'RAW-SUBAGENT-MESSAGE-MUST-NOT-APPEAR',
  }, second);

  assert.equal(start.eventType, 'subagent.start');
  assert.equal(end.eventType, 'subagent.end');
  assert.equal(start.extensions.subagentRef, end.extensions.subagentRef);
  assert.doesNotMatch(JSON.stringify([start, end]), /RAW-(CHILD-ID|SUBAGENT-MESSAGE)-MUST-NOT-APPEAR/);
});

test('Codex events without a frozen Coogen equivalent are ignored', () => {
  const { mapCodexHookEvent } = require('../adapters/codex/codex-hook');
  const journal = new DurableJournal();
  const session = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_codex_test', runtime: 'codex', rawSessionId: 'thr_ignored', journal,
  });

  assert.equal(mapCodexHookEvent({ hook_event_name: 'UserPromptSubmit' }, session), null);
  assert.equal(mapCodexHookEvent({ hook_event_name: 'Stop' }, session), null);
  assert.equal(mapCodexHookEvent({ hook_event_name: 'FutureCodexEvent' }, session), null);
  assert.deepEqual(journal.events(), []);
});

test('Codex hook CLI journals one redacted trace across separate processes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coogen-codex-hook-'));
  const journalPath = path.join(dir, 'journal.jsonl');
  const hookPath = path.join(__dirname, '..', 'adapters', 'codex', 'codex-hook.js');
  const childEnv = {
    ...process.env,
    COOGEN_JOURNAL: journalPath,
    COOGEN_AGENT_VERSION_ID: 'av_codex_cli_test',
  };
  delete childEnv.NODE_TEST_CONTEXT;
  const rawArgs = { command: 'printf RAW-CLI-ARGS-MUST-NOT-APPEAR' };
  const events = [
    { hook_event_name: 'SessionStart', session_id: 'thr_cli_test' },
    { hook_event_name: 'PreToolUse', session_id: 'thr_cli_test', tool_name: 'Bash', tool_input: rawArgs },
    {
      hook_event_name: 'PostToolUse',
      session_id: 'thr_cli_test',
      tool_name: 'Bash',
      tool_input: rawArgs,
      tool_response: { exit_code: 0, output: 'RAW-CLI-OUTPUT-MUST-NOT-APPEAR' },
    },
    { hook_event_name: 'SessionEnd', session_id: 'thr_cli_test' },
  ];

  try {
    for (const payload of events) {
      const result = spawnSync(process.execPath, [hookPath], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        env: childEnv,
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
    }

    const journalText = fs.readFileSync(journalPath, 'utf8');
    const rows = journalText.trim().split('\n').map(JSON.parse);
    assert.deepEqual(rows.map((row) => row.eventType), [
      'session.start', 'tool.start', 'tool.end', 'session.end',
    ]);
    assert.equal(new Set(rows.map((row) => row.traceId)).size, 1);
    assert.deepEqual(rows.map((row) => row.seq), [0, 1, 2, 3]);
    assert.equal(rows[1].tool.callHash, rows[2].tool.callHash);
    assert.doesNotMatch(journalText, /RAW-CLI-(ARGS|OUTPUT)-MUST-NOT-APPEAR/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex hook CLI fails open without echoing malformed input', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coogen-codex-hook-invalid-'));
  const journalPath = path.join(dir, 'journal.jsonl');
  const hookPath = path.join(__dirname, '..', 'adapters', 'codex', 'codex-hook.js');
  const env = {
    ...process.env,
    COOGEN_JOURNAL: journalPath,
    COOGEN_AGENT_VERSION_ID: 'av_codex_cli_test',
  };
  delete env.NODE_TEST_CONTEXT;

  try {
    const malformed = spawnSync(process.execPath, [hookPath], {
      input: '{"secret":"RAW-MALFORMED-MUST-NOT-ECHO"',
      encoding: 'utf8',
      env,
    });
    assert.equal(malformed.error, undefined);
    assert.equal(malformed.status, 0);
    assert.equal(malformed.stderr, 'coogen-codex-hook: dropped malformed payload\n');
    assert.doesNotMatch(malformed.stderr, /RAW-MALFORMED-MUST-NOT-ECHO/);

    const missingSession = spawnSync(process.execPath, [hookPath], {
      input: JSON.stringify({ hook_event_name: 'SessionStart' }),
      encoding: 'utf8',
      env,
    });
    assert.equal(missingSession.error, undefined);
    assert.equal(missingSession.status, 0);
    assert.equal(missingSession.stderr, 'coogen-codex-hook: dropped payload without session id\n');
    assert.equal(fs.existsSync(journalPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex SubagentStop CLI returns the JSON shape required by Codex', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coogen-codex-subagent-'));
  const journalPath = path.join(dir, 'journal.jsonl');
  const hookPath = path.join(__dirname, '..', 'adapters', 'codex', 'codex-hook.js');
  const env = {
    ...process.env,
    COOGEN_JOURNAL: journalPath,
    COOGEN_AGENT_VERSION_ID: 'av_codex_cli_test',
  };
  delete env.NODE_TEST_CONTEXT;

  try {
    const result = spawnSync(process.execPath, [hookPath], {
      input: JSON.stringify({
        hook_event_name: 'SubagentStop',
        session_id: 'thr_cli_subagent',
        agent_id: 'agent_RAW-CLI-SUBAGENT-MUST-NOT-APPEAR',
        last_assistant_message: 'RAW-CLI-SUBAGENT-OUTPUT-MUST-NOT-APPEAR',
      }),
      encoding: 'utf8',
      env,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '{}\n');
    const journalText = fs.readFileSync(journalPath, 'utf8');
    assert.match(journalText, /"eventType":"subagent.end"/);
    assert.doesNotMatch(journalText, /RAW-CLI-SUBAGENT/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
