#!/usr/bin/env node
'use strict';

/**
 * l3-selfcheck.js — zero-dependency, offline, no-account self-check.
 *
 * Does exactly what Step 3 of the official install instructions does: feeds the
 * hook a sequence of events carrying a SENTINEL raw string, then asserts that
 * (a) the events reached the journal and (b) the sentinel raw string did NOT.
 *
 * Also asserts the outbound guard: an envelope carrying the sentinel is REFUSED
 * by the leak scanner before any network I/O can happen.
 *
 * Run: node test/l3-selfcheck.js      (exit 0 = pass, exit 1 = fail)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { mapHookEvent } = require('../adapters/openclaw/openclaw-hook');
const { CaptureSession } = require('../core/capture');
const { DurableJournal } = require('../core/journal');
const { BridgeUploader } = require('../core/uploader');
const { LeakError } = require('../core/redact');

const SENTINEL = 'RAW-SENTINEL-MUST-NOT-APPEAR-b7f3c1a9';

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failures += 1;
    console.log(`  FAIL ${name}\n       ${e.message}`);
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coogen-selfcheck-'));
const journalPath = path.join(dir, 'journal.jsonl');

const journal = new DurableJournal({ path: journalPath });
const session = new CaptureSession({ agentVersionId: 'av_selfcheck', journal });

const payloads = [
  { hook_event_name: 'SessionStart', session_id: `selfcheck-${SENTINEL}` },
  { hook_event_name: 'PreToolUse', tool_name: 'shell', tool_input: { cmd: `echo ${SENTINEL}` } },
  { hook_event_name: 'PostToolUse', success: true, duration_ms: 5, tool_response: `out: ${SENTINEL}` },
  { hook_event_name: 'FileWrite', content: `file body ${SENTINEL}` },
  { hook_event_name: 'Heartbeat' }, // unknown → dropped
  { hook_event_name: 'SessionEnd' },
];

console.log('coogen-collector — L3 self-check');

for (const p of payloads) mapHookEvent(p, session);

const journalText = fs.readFileSync(journalPath, 'utf8');
const rows = journalText.trim().split('\n').filter(Boolean);

check('events reach the journal (unknown hook dropped)', () => {
  assert(rows.length === 5, `expected 5 journaled events, got ${rows.length}`);
  rows.forEach((r) => JSON.parse(r));
});

check('L3: sentinel raw content is NOT in the journal', () => {
  assert(!journalText.includes(SENTINEL), 'sentinel raw content found in the journal file');
});

check('journal carries hashes instead of raw content', () => {
  assert(/sha256:[0-9a-f]{64}/.test(journalText), 'no sha256 hashes found in the journal');
});

check('outbound guard refuses a payload containing raw content', () => {
  const uploader = new BridgeUploader({
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'unused-in-this-check',
    registry: session.registry,
    fetchImpl: () => { throw new Error('network I/O must not happen — the guard runs first'); },
  });
  // The scanner matches raw strings the hook actually observed — here, the exact
  // tool_input value from the PreToolUse payload above.
  const observedRaw = `echo ${SENTINEL}`;
  let threw = null;
  try {
    uploader.serializeGuarded({ tampered: observedRaw });
  } catch (e) {
    threw = e;
  }
  assert(threw instanceof LeakError, `expected LeakError, got ${threw && threw.name}`);
  assert(!String(threw.message).includes(SENTINEL), 'LeakError message must not echo the raw content');
});

check('a clean envelope passes the guard', () => {
  const events = session.events();
  const uploader = new BridgeUploader({
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'unused-in-this-check',
    registry: session.registry,
    fetchImpl: () => { throw new Error('network I/O must not happen in this check'); },
  });
  const envelope = uploader.buildEnvelope({ session, events, final: true });
  const serialized = uploader.serializeGuarded(envelope);
  assert(!serialized.includes(SENTINEL), 'serialized envelope contains the sentinel');
  assert(envelope.contentLevel === 'L0', `envelope contentLevel must be L0, got ${envelope.contentLevel}`);
});

fs.rmSync(dir, { recursive: true, force: true });

if (failures > 0) {
  console.log(`\nFAILED (${failures})`);
  process.exit(1);
}
console.log('\nPASS — raw content stayed on this machine.');
