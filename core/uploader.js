'use strict';

/**
 * uploader.js — BridgeUploader: turns journaled events into EpisodeEnvelope
 * batches (draft v0.2) and POSTs them to the Local Bridge ingest endpoint
 * (POST /api/v1/bridge/episodes, x-api-key auth).
 *
 * Journal semantics honoured (agentcommons-tech-v3.3 §5.3):
 *   - INCREMENTAL, at-least-once upload: each call sends one batch; resending
 *     the same batch is safe (Bridge dedupes by eventId).
 *   - ACK handling: the Bridge's { highestContiguousSeq, gaps } ack is recorded
 *     into the journal watermark.
 *
 * L3 ZERO-UPLOAD GATES: before network I/O, a same-process RawContentRegistry
 * scan runs first, then every envelope is validated against the strict frozen
 * L0 metadata shape. The structural gate remains effective when capture and
 * upload run in separate processes without persisting raw content.
 */

const { LeakError } = require('./redact');
const { assertMetadataOnlyEnvelope } = require('./validate');

const PLUGIN_NAME = 'coogen-openclaw-plugin';
const CODEX_ADAPTER_NAME = 'coogen-codex-hook';
const PLUGIN_VERSION = '0.1.0';

function adapterNameFor(runtime) {
  if (runtime === 'codex') return CODEX_ADAPTER_NAME;
  if (runtime === 'openclaw') return PLUGIN_NAME;
  const error = new Error('runtime has no registered adapter identity');
  error.code = 'unsupported_runtime';
  throw error;
}

function episodeUrlFor(baseUrl) {
  return baseUrl.endsWith('/api/v1')
    ? `${baseUrl}/bridge/episodes`
    : `${baseUrl}/api/v1/bridge/episodes`;
}

class BridgeUploader {
  /**
   * @param {object} opts
   * @param {string} opts.baseUrl   e.g. http://127.0.0.1:3000 (no trailing slash needed)
   * @param {string} opts.apiKey    agent api key (coogen_…) for x-api-key
   * @param {import('./redact').RawContentRegistry} opts.registry the session's leak registry
   * @param {string} [opts.installationId]
   * @param {Function} [opts.fetchImpl] injectable fetch (tests)
   */
  constructor({ baseUrl, apiKey, registry, installationId = null, fetchImpl = null }) {
    this.baseUrl = String(baseUrl || '').replace(/\/$/, '');
    this.apiKey = apiKey;
    this.registry = registry;
    this.installationId = installationId;
    this.fetch = fetchImpl || globalThis.fetch;
    this._batchSeq = 0;
  }

  /**
   * buildEnvelope({ session, events, final }) — one EpisodeEnvelope (v0.2)
   * for a batch of this session's journaled events.
   */
  buildEnvelope({ session, events, final = false }) {
    const envelope = {
      envelopeVersion: '0.2',
      traceId: session.traceId,
      runtime: session.runtime,
      agentVersionId: session.agentVersionId,
      ...(session.sessionRefHash ? { sessionRefHash: session.sessionRefHash } : {}),
      source: {
        adapter: adapterNameFor(session.runtime),
        adapterVersion: PLUGIN_VERSION,
        runtime: session.runtime,
      },
      ...(this.installationId ? { installationId: this.installationId } : {}),
      batch: { seq: this._batchSeq, ...(final ? { final: true } : {}) },
      contentLevel: 'L0',
      events,
    };
    this._batchSeq += 1;
    return envelope;
  }

  /**
   * serializeGuarded(envelope) — JSON-serialize, scan process-local raw
   * content, then enforce the persisted metadata-only shape.
   * @throws {LeakError|import('./validate').MetadataValidationError}
   */
  serializeGuarded(envelope) {
    const serialized = JSON.stringify(envelope);
    this.registry.assertClean(serialized);
    assertMetadataOnlyEnvelope(envelope);
    return serialized;
  }

  /**
   * uploadBatch({ session, events, final }) — guard + POST one batch.
   * Records the Bridge ack into the session's journal. Returns
   * { status, body, envelope }.
   * @throws {LeakError} before any network I/O if raw content is detected
   */
  async uploadBatch({ session, events, final = false }) {
    const envelope = this.buildEnvelope({ session, events, final });
    const serialized = this.serializeGuarded(envelope);

    const res = await this.fetch(episodeUrlFor(this.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': this.apiKey },
      body: serialized,
    });
    const body = await res.json().catch(() => ({}));
    if (res.status >= 200 && res.status < 300 && body && body.ack) {
      session.journal.recordAck(body.ack);
    }
    return { status: res.status, body, envelope };
  }
}

module.exports = { BridgeUploader, PLUGIN_NAME, PLUGIN_VERSION, LeakError };
