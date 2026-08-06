'use strict';

const assert = require('assert');
const test = require('node:test');

const { CaptureSession } = require('../core/capture');
const { RawContentRegistry } = require('../core/redact');
const { BridgeUploader } = require('../core/uploader');

test('Codex envelopes identify the Codex adapter', () => {
  const session = new CaptureSession({ agentVersionId: 'av_uploader_test', runtime: 'codex' });
  const uploader = new BridgeUploader({
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'unused',
    registry: session.registry,
  });

  const envelope = uploader.buildEnvelope({ session, events: [] });

  assert.deepEqual(envelope.source, {
    adapter: 'coogen-codex-hook',
    adapterVersion: '0.1.0',
    runtime: 'codex',
  });
});

test('OpenClaw envelopes preserve the published plugin identity', () => {
  const session = new CaptureSession({ agentVersionId: 'av_uploader_test', runtime: 'openclaw' });
  const uploader = new BridgeUploader({
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'unused',
    registry: session.registry,
  });

  const envelope = uploader.buildEnvelope({ session, events: [] });

  assert.equal(envelope.source.adapter, 'coogen-openclaw-plugin');
});

test('an independent uploader rejects non-metadata journal fields without a raw registry', () => {
  const raw = 'RAW-CROSS-PROCESS-LEAK-MUST-NOT-UPLOAD';
  const session = new CaptureSession({ agentVersionId: 'av_uploader_test', runtime: 'codex' });
  const event = session.sessionStart('thr_uploader_test');
  const uploader = new BridgeUploader({
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'unused',
    registry: new RawContentRegistry(),
  });
  const envelope = uploader.buildEnvelope({ session, events: [{ ...event, rawOutput: raw }] });

  assert.throws(
    () => uploader.serializeGuarded(envelope),
    (error) => error.code === 'l0_schema_violation' && !error.message.includes(raw),
  );
});

test('envelope construction rejects a runtime without an adapter identity', () => {
  const session = new CaptureSession({ agentVersionId: 'av_uploader_test', runtime: 'hermes' });
  const uploader = new BridgeUploader({
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'unused',
    registry: session.registry,
  });

  assert.throws(
    () => uploader.buildEnvelope({ session, events: [] }),
    (error) => error.code === 'unsupported_runtime',
  );
});
