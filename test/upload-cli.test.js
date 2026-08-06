'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const test = require('node:test');

const { CaptureSession } = require('../core/capture');
const { DurableJournal } = require('../core/journal');

function runCli(nodePath, cliPath, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(nodePath, [cliPath], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('upload CLI sends a guarded Codex EpisodeEnvelope to a simulated Bridge', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coogen-upload-cli-'));
  const journalPath = path.join(dir, 'journal.jsonl');
  const journal = new DurableJournal({ path: journalPath });
  const session = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_upload_cli_test',
    runtime: 'codex',
    rawSessionId: 'thr_upload_cli_test',
    journal,
  });
  const raw = 'RAW-UPLOAD-CLI-MUST-NOT-APPEAR';
  session.sessionStart('thr_upload_cli_test');
  session.toolStart('Bash', 'terminal', { command: `printf ${raw}` });

  let request = null;
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      request = { url: req.url, headers: req.headers, body };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ack: { highestContiguousSeq: 1, gaps: [] } }));
    });
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const cliPath = path.join(__dirname, '..', 'bin', 'coogen-upload.js');
    const env = {
      ...process.env,
      COOGEN_JOURNAL: journalPath,
      COOGEN_API_BASE: `http://127.0.0.1:${address.port}/api/v1`,
      COOGEN_API_KEY: 'coogen_test_key',
      COOGEN_INSTALLATION_ID: 'inst_upload_cli_test',
    };
    delete env.NODE_TEST_CONTEXT;

    const result = await runCli(process.execPath, cliPath, env);

    assert.equal(result.code, 0, result.stderr);
    assert.equal(request.url, '/api/v1/bridge/episodes');
    assert.equal(request.headers['x-api-key'], 'coogen_test_key');
    const envelope = JSON.parse(request.body);
    assert.equal(envelope.runtime, 'codex');
    assert.equal(envelope.source.adapter, 'coogen-codex-hook');
    assert.equal(envelope.installationId, 'inst_upload_cli_test');
    assert.deepEqual(envelope.events.map((event) => event.seq), [0, 1]);
    assert.doesNotMatch(request.body, /RAW-UPLOAD-CLI-MUST-NOT-APPEAR/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upload CLI does not resend events acknowledged by the Bridge', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coogen-upload-ack-'));
  const journalPath = path.join(dir, 'journal.jsonl');
  const session = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_upload_ack_test',
    runtime: 'codex',
    rawSessionId: 'thr_upload_ack_test',
    journal: new DurableJournal({ path: journalPath }),
  });
  session.sessionStart('thr_upload_ack_test');

  let requests = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ack: { highestContiguousSeq: 0, gaps: [] } }));
    });
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const env = {
      ...process.env,
      COOGEN_JOURNAL: journalPath,
      COOGEN_API_BASE: `http://127.0.0.1:${address.port}/api/v1`,
      COOGEN_API_KEY: 'coogen_test_key',
    };
    delete env.NODE_TEST_CONTEXT;
    const cliPath = path.join(__dirname, '..', 'bin', 'coogen-upload.js');

    const first = await runCli(process.execPath, cliPath, env);
    const second = await runCli(process.execPath, cliPath, env);

    assert.equal(first.code, 0, first.stderr);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(requests, 1);
    assert.match(second.stdout, /no unacked events/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upload CLI preserves global sequence order across multiple traces', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coogen-upload-traces-'));
  const journalPath = path.join(dir, 'journal.jsonl');
  const first = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_upload_traces_test',
    runtime: 'codex',
    rawSessionId: 'thr_upload_first',
    journal: new DurableJournal({ path: journalPath }),
  });
  first.sessionStart('thr_upload_first');
  const second = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_upload_traces_test',
    runtime: 'codex',
    rawSessionId: 'thr_upload_second',
    journal: new DurableJournal({ path: journalPath }),
  });
  second.sessionStart('thr_upload_second');

  const envelopes = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const envelope = JSON.parse(body);
      envelopes.push(envelope);
      const highest = envelope.events[envelope.events.length - 1].seq;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ack: { highestContiguousSeq: highest, gaps: [] } }));
    });
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const env = {
      ...process.env,
      COOGEN_JOURNAL: journalPath,
      COOGEN_API_BASE: `http://127.0.0.1:${address.port}/api/v1`,
      COOGEN_API_KEY: 'coogen_test_key',
    };
    delete env.NODE_TEST_CONTEXT;
    const cliPath = path.join(__dirname, '..', 'bin', 'coogen-upload.js');

    const result = await runCli(process.execPath, cliPath, env);

    assert.equal(result.code, 0, result.stderr);
    assert.equal(envelopes.length, 2);
    assert.deepEqual(envelopes.flatMap((envelope) => envelope.events.map((event) => event.seq)), [0, 1]);
    for (const envelope of envelopes) {
      assert(envelope.events.every((event) => event.traceId === envelope.traceId));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upload CLI retries events after a non-success Bridge response', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coogen-upload-retry-'));
  const journalPath = path.join(dir, 'journal.jsonl');
  const session = CaptureSession.fromRuntimeEvent({
    agentVersionId: 'av_upload_retry_test',
    runtime: 'codex',
    rawSessionId: 'thr_upload_retry_test',
    journal: new DurableJournal({ path: journalPath }),
  });
  session.sessionStart('thr_upload_retry_test');

  let requests = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests += 1;
      const status = requests === 1 ? 500 : 200;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ack: { highestContiguousSeq: 0, gaps: [] } }));
    });
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const env = {
      ...process.env,
      COOGEN_JOURNAL: journalPath,
      COOGEN_API_BASE: `http://127.0.0.1:${address.port}/api/v1`,
      COOGEN_API_KEY: 'coogen_test_key',
    };
    delete env.NODE_TEST_CONTEXT;
    const cliPath = path.join(__dirname, '..', 'bin', 'coogen-upload.js');

    const first = await runCli(process.execPath, cliPath, env);
    const second = await runCli(process.execPath, cliPath, env);

    assert.equal(first.code, 1);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(requests, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
