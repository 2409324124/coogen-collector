'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const test = require('node:test');

const { DurableJournal } = require('../core/journal');

function runHook(nodePath, hookPath, env, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn(nodePath, [hookPath], { env, stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`hook exited ${code}: ${stderr}`));
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

function recordAck(nodePath, journalModule, journalPath, value, env) {
  const source = [
    'const { DurableJournal } = require(process.argv[1]);',
    'const journal = new DurableJournal({ path: process.argv[2] });',
    'journal.recordAck({ highestContiguousSeq: Number(process.argv[3]) });',
  ].join(' ');
  return new Promise((resolve, reject) => {
    const child = spawn(nodePath, ['-e', source, journalModule, journalPath, String(value)], {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ack writer exited ${code}: ${stderr}`));
    });
  });
}

test('concurrent Codex hook processes append unique monotonic journal sequences', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coogen-journal-concurrency-'));
  const journalPath = path.join(dir, 'journal.jsonl');
  const hookPath = path.join(__dirname, '..', 'adapters', 'codex', 'codex-hook.js');
  const env = {
    ...process.env,
    COOGEN_JOURNAL: journalPath,
    COOGEN_AGENT_VERSION_ID: 'av_concurrency_test',
  };
  delete env.NODE_TEST_CONTEXT;

  try {
    const count = 24;
    await Promise.all(Array.from({ length: count }, (_, index) => runHook(
      process.execPath,
      hookPath,
      env,
      {
        hook_event_name: 'PreToolUse',
        session_id: 'thr_concurrency_test',
        tool_name: 'Bash',
        tool_input: { command: `printf ${index}` },
      },
    )));

    const rows = fs.readFileSync(journalPath, 'utf8').trim().split('\n').map(JSON.parse);
    const sequences = rows.map((row) => row.seq).sort((a, b) => a - b);
    assert.equal(rows.length, count);
    assert.deepEqual(sequences, Array.from({ length: count }, (_, index) => index));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent ack writers persist the highest Bridge watermark', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coogen-journal-ack-'));
  const journalPath = path.join(dir, 'journal.jsonl');
  const journalModule = path.join(__dirname, '..', 'core', 'journal.js');
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;

  try {
    await Promise.all(Array.from({ length: 16 }, (_, index) => recordAck(
      process.execPath,
      journalModule,
      journalPath,
      index,
      env,
    )));

    const journal = new DurableJournal({ path: journalPath });
    assert.equal(journal.ackedThroughSeq, 15);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sequenced append remains eventId-idempotent', () => {
  const journal = new DurableJournal();
  const event = { eventId: 'trev_idempotent', eventType: 'session.start' };

  const first = journal.appendSequenced(event);
  const replay = journal.appendSequenced(event);
  const next = journal.appendSequenced({ eventId: 'trev_next', eventType: 'session.end' });

  assert.deepEqual(replay, first);
  assert.equal(journal.size, 2);
  assert.equal(next.seq, 1);
});
