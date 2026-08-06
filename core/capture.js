'use strict';

/**
 * capture.js — CaptureSession: the hook-facing API of the Coogen OpenClaw
 * plugin. Each hook callback hands the session RAW runtime data (tool name +
 * raw args, raw output, file content, session id); the session immediately
 * reduces it to frozen NormalizedTraceEvent metadata (v1.0 §6.1 — the FROZEN
 * contract, consumed as-is, zero schema changes) and appends it to the
 * Durable Observation Journal.
 *
 * REDACTION INVARIANT (the L3 posture, openclaw-event-map.md):
 *   raw args      -> tool.callHash        (sha256, computed here, args dropped)
 *   raw output    -> tool.success/durationMs only (output dropped)
 *   file content  -> artifactRefs: ["artifact:sha256:…"] (content dropped)
 *   session id    -> sessionRefHash (hash)
 *   subagent id   -> extensions.subagentRef (hash)
 *   prompts/model -> model.start/model.end carry NO text at all
 *
 * Raw values are additionally registered in a process-local RawContentRegistry
 * for same-process outbound scans. Independent uploaders revalidate the frozen
 * metadata-only event structure because raw values are deliberately not
 * persisted across hook processes.
 */

const crypto = require('crypto');
const {
  sha256hex,
  hashArgs,
  artifactRef,
  sessionRefHash,
  subagentRef,
  RawContentRegistry,
} = require('./redact');
const { DurableJournal } = require('./journal');

function rid(prefix) {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

class CaptureSession {
  static fromRuntimeEvent({ agentVersionId, runtime, rawSessionId, journal = null, registry = null, installationId = null }) {
    if (rawSessionId == null) throw new Error('fromRuntimeEvent requires rawSessionId');
    const rawRegistry = registry || new RawContentRegistry();
    rawRegistry.register(String(rawSessionId));
    const traceId = `tr_${sha256hex(`${runtime}\0${agentVersionId}\0${rawSessionId}`).slice(0, 32)}`;
    const session = new CaptureSession({
      agentVersionId,
      runtime,
      traceId,
      journal,
      registry: rawRegistry,
      installationId,
    });
    session.sessionRefHash = sessionRefHash(rawSessionId);
    return session;
  }

  /**
   * @param {object} opts
   * @param {string} opts.agentVersionId  frozen av_… id of the executing agent version
   * @param {string} [opts.runtime]       'openclaw' (P0)
   * @param {string} [opts.traceId]       tr_… (generated when absent)
   * @param {DurableJournal} [opts.journal]
   * @param {RawContentRegistry} [opts.registry]
   * @param {string} [opts.installationId] inst_… (envelope-level, additive v0.2)
   */
  constructor({ agentVersionId, runtime = 'openclaw', traceId = null, journal = null, registry = null, installationId = null }) {
    if (!agentVersionId || !/^av_[A-Za-z0-9_-]+$/.test(agentVersionId)) {
      throw new Error('CaptureSession requires a frozen-shape agentVersionId (av_…)');
    }
    this.agentVersionId = agentVersionId;
    this.runtime = runtime;
    this.traceId = traceId || rid('tr');
    this.installationId = installationId;
    this.journal = journal || new DurableJournal();
    this.registry = registry || new RawContentRegistry();
    this.sessionRefHash = null;
    /** open tool calls, LIFO — lets toolEnd() find its start (callHash pairing) */
    this._openCalls = [];
  }

  /** Build + journal one frozen NormalizedTraceEvent. Metadata fields only. */
  _emit(eventType, fields = {}) {
    const event = {
      schemaVersion: '1.0',
      traceId: this.traceId,
      eventId: rid('trev'),
      timestamp: new Date().toISOString(),
      runtime: this.runtime,
      agentVersionId: this.agentVersionId,
      eventType,
      sensitivity: 'metadata-only',
      sourceTrust: 'runtime-hook',
      ...(this.sessionRefHash ? { sessionRefHash: this.sessionRefHash } : {}),
      ...fields,
    };
    return this.journal.appendSequenced(event);
  }

  /** session opened — the raw session id is hashed, never kept. */
  sessionStart(rawSessionId) {
    this.registry.register(String(rawSessionId));
    this.sessionRefHash = sessionRefHash(rawSessionId);
    return this._emit('session.start');
  }

  /** model call begin — NO prompt is accepted, by signature. */
  modelStart() {
    return this._emit('model.start');
  }

  /** model call end — duration only; no completion text is accepted. */
  modelEnd({ durationMs } = {}) {
    return this._emit('model.end', Number.isInteger(durationMs) ? { extensions: { durationMs } } : {});
  }

  /**
   * tool invoked — rawArgs are registered (leak guard) then reduced to
   * callHash. Returns a handle for toolEnd pairing.
   */
  toolStart(name, category, rawArgs) {
    this.registry.register(rawArgs);
    const callHash = hashArgs(rawArgs);
    const handle = { name, category, callHash, startedAt: Date.now() };
    this._openCalls.push(handle);
    this._emit('tool.start', { tool: { name, category, callHash } });
    return handle;
  }

  /**
   * tool returned — rawOutput is registered (leak guard) and DROPPED; only
   * success/durationMs travel. `handle` may be omitted (LIFO pairing).
   */
  toolEnd(handle, { success = null, durationMs = null, rawOutput = undefined, artifactContents = [] } = {}) {
    if (rawOutput !== undefined) this.registry.register(rawOutput);
    let h = handle;
    if (!h) h = this._openCalls[this._openCalls.length - 1] || null;
    if (h) {
      const i = this._openCalls.indexOf(h);
      if (i !== -1) this._openCalls.splice(i, 1);
    }
    const refs = [];
    for (const content of artifactContents || []) {
      this.registry.register(content);
      refs.push(artifactRef(content));
    }
    const tool = {
      ...(h ? { name: h.name, category: h.category, callHash: h.callHash } : {}),
      ...(typeof success === 'boolean' ? { success } : {}),
      ...(Number.isInteger(durationMs) ? { durationMs } : {}),
    };
    return this._emit('tool.end', {
      tool,
      ...(refs.length ? { artifactRefs: refs } : {}),
    });
  }

  /** Complete a tool observation when the runtime invokes each hook in a separate process. */
  toolEndObserved(name, category, rawArgs, { success = null, durationMs = null, rawOutput = undefined } = {}) {
    this.registry.register(rawArgs);
    if (rawOutput !== undefined) this.registry.register(rawOutput);
    return this._emit('tool.end', {
      tool: {
        name,
        category,
        callHash: hashArgs(rawArgs),
        ...(typeof success === 'boolean' ? { success } : {}),
        ...(Number.isInteger(durationMs) ? { durationMs } : {}),
      },
    });
  }

  /** file written to the workspace — content is hashed, never carried. */
  artifactWrite(rawContent) {
    this.registry.register(rawContent);
    return this._emit('artifact.write', { artifactRefs: [artifactRef(rawContent)] });
  }

  /** approval prompt shown — permission verb only (§15 vocabulary). */
  approvalRequest(permission, rawRequest = undefined) {
    if (rawRequest !== undefined) this.registry.register(rawRequest);
    return this._emit('approval.request', { extensions: { permission } });
  }

  /** approval resolved — decision only (§15.3). */
  approvalResolve(decision) {
    return this._emit('approval.resolve', { extensions: { decision } });
  }

  /** subagent spawned — raw id hashed into extensions.subagentRef. */
  subagentStart(rawSubagentId) {
    this.registry.register(String(rawSubagentId));
    return this._emit('subagent.start', { extensions: { subagentRef: subagentRef(rawSubagentId) } });
  }

  /** subagent finished. */
  subagentEnd(rawSubagentId, { success = null, rawOutput = undefined } = {}) {
    this.registry.register(String(rawSubagentId));
    if (rawOutput !== undefined) this.registry.register(rawOutput);
    return this._emit('subagent.end', {
      ...(typeof success === 'boolean' ? { tool: { success } } : {}),
      extensions: { subagentRef: subagentRef(rawSubagentId) },
    });
  }

  /** hook/plugin failure — error CLASS only, never a message/stack. */
  error(errorClass) {
    return this._emit('error', { extensions: { errorClass } });
  }

  /** session closed. */
  sessionEnd() {
    return this._emit('session.end');
  }

  /** All journaled events for this session's trace. */
  events() {
    return this.journal.events().filter((e) => e.traceId === this.traceId);
  }
}

module.exports = { CaptureSession, rid };
