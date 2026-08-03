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
 * L3 ZERO-UPLOAD GATE (the hard one): before ANY payload leaves the process it
 * is serialized and full-text-scanned against the RawContentRegistry — every
 * raw string the hooks ever saw. A single hit throws LeakError and ABORTS the
 * upload. This is a belt on top of the structural guarantees (capture only
 * builds hashes; the envelope schema has no L3 content level).
 */

const { LeakError } = require('./redact');

const PLUGIN_NAME = 'coogen-openclaw-plugin';
const PLUGIN_VERSION = '0.1.0';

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
        adapter: PLUGIN_NAME,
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
   * serializeGuarded(envelope) — JSON-serialize and PROVE no raw content is
   * present (full-text scan against everything the hooks observed).
   * @throws {LeakError}
   */
  serializeGuarded(envelope) {
    const serialized = JSON.stringify(envelope);
    this.registry.assertClean(serialized);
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

    const res = await this.fetch(`${this.baseUrl}/api/v1/bridge/episodes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': this.apiKey },
      body: serialized,
    });
    const body = await res.json().catch(() => ({}));
    if (body && body.ack) session.journal.recordAck(body.ack);
    return { status: res.status, body, envelope };
  }
}

module.exports = { BridgeUploader, PLUGIN_NAME, PLUGIN_VERSION, LeakError };
