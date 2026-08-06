#!/usr/bin/env node
'use strict';

const { RawContentRegistry } = require('../core/redact');
const { DurableJournal } = require('../core/journal');
const { BridgeUploader } = require('../core/uploader');

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    const error = new Error(`missing ${name}`);
    error.code = 'configuration';
    throw error;
  }
  return value;
}

async function run() {
  const journal = new DurableJournal({ path: requiredEnv('COOGEN_JOURNAL') });
  const events = journal.unacked();
  if (events.length === 0) {
    process.stdout.write('coogen-upload: no unacked events\n');
    return;
  }

  const baseUrl = requiredEnv('COOGEN_API_BASE');
  const apiKey = requiredEnv('COOGEN_API_KEY');
  const uploaders = new Map();
  let uploaded = 0;
  for (let start = 0; start < events.length;) {
    const first = events[start];
    let end = start + 1;
    while (end < events.length && events[end].traceId === first.traceId) end += 1;
    const batch = events.slice(start, end);
    const session = {
      traceId: first.traceId,
      runtime: first.runtime,
      agentVersionId: first.agentVersionId,
      sessionRefHash: first.sessionRefHash || null,
      journal,
    };
    let uploader = uploaders.get(first.traceId);
    if (!uploader) {
      uploader = new BridgeUploader({
        baseUrl,
        apiKey,
        registry: new RawContentRegistry(),
        installationId: process.env.COOGEN_INSTALLATION_ID || null,
      });
      uploaders.set(first.traceId, uploader);
    }
    const result = await uploader.uploadBatch({
      session,
      events: batch,
      final: batch.some((event) => event.eventType === 'session.end'),
    });
    if (result.status < 200 || result.status >= 300) {
      const error = new Error('bridge rejected upload');
      error.code = 'bridge_response';
      throw error;
    }
    uploaded += batch.length;
    start = end;
  }
  process.stdout.write(`coogen-upload: uploaded ${uploaded} event(s)\n`);
}

if (require.main === module) {
  run().catch((error) => {
    process.stderr.write(`coogen-upload: failed (${error.code || 'internal'})\n`);
    process.exitCode = 1;
  });
}

module.exports = { run };
