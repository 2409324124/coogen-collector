'use strict';

/**
 * redact.js — the plugin's redaction primitives. EVERYTHING the hook sees that
 * is raw content (tool args, tool output, file content, session ids, prompts)
 * is reduced to a sha256 hash AT THE CAPTURE BOUNDARY — the raw value is never
 * stored in an event, a journal line, or an envelope. This is the frozen
 * NormalizedTraceEvent posture (packages/coogen-schema/docs/openclaw-event-map.md):
 * only tool name/category/callHash/timing/artifact hashes travel.
 *
 * RawContentRegistry is the in-process L3 zero-upload instrument: it remembers
 * raw strings seen by this process so a same-process uploader can scan its
 * payload. Command-hook runtimes may use one process per event, so an
 * independent uploader also applies the strict persisted L0 schema validator;
 * raw values are never persisted just to extend this registry across processes.
 */

const crypto = require('crypto');

function sha256hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/** Deterministic stringify (sorted keys) so equal args hash equally. */
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

/** Raw tool args -> frozen `tool.callHash` shape (hash of args, never args). */
function hashArgs(rawArgs) {
  return 'sha256:' + sha256hex(stableStringify(rawArgs === undefined ? null : rawArgs));
}

/** Raw produced content -> frozen `artifactRefs` entry (hash, never content). */
function artifactRef(rawContent) {
  return 'artifact:sha256:' + sha256hex(String(rawContent));
}

/** Raw session id -> frozen `sessionRefHash` (hash, never the id). */
function sessionRefHash(rawSessionId) {
  return 'sha256:' + sha256hex(String(rawSessionId));
}

/** Raw subagent id -> `extensions.subagentRef` (hash). */
function subagentRef(rawSubagentId) {
  return 'sha256:' + sha256hex(String(rawSubagentId));
}

// Strings shorter than this are not scanned for: tiny fragments ("git", "ok")
// collide with legitimate metadata (tool names, enum values) and would make
// the leak scan cry wolf. Real prompts/args/content/secrets are longer.
const MIN_SCAN_LENGTH = 8;

class LeakError extends Error {
  /** @param {Array<{hash:string,length:number}>} leaks redacted descriptors — NEVER the raw content */
  constructor(leaks) {
    super(
      `L3 zero-upload violation: ${leaks.length} raw content value(s) found in an outbound payload ` +
      `[${leaks.map((l) => `sha256:${l.hash.slice(0, 12)}… len=${l.length}`).join(', ')}]`
    );
    this.name = 'LeakError';
    this.code = 'l3_leak_detected';
    this.leaks = leaks;
  }
}

class RawContentRegistry {
  constructor() {
    /** @type {Set<string>} raw strings the hooks observed — LOCAL ONLY */
    this.raw = new Set();
  }

  /** Recursively register every string in a raw value (args object, content, id). */
  register(value) {
    if (value == null) return;
    if (typeof value === 'string') {
      if (value.length >= MIN_SCAN_LENGTH) this.raw.add(value);
      return;
    }
    if (Array.isArray(value)) { value.forEach((v) => this.register(v)); return; }
    if (typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) {
        if (k.length >= MIN_SCAN_LENGTH) this.raw.add(k); // raw keys can be content too (e.g. file paths)
        this.register(v);
      }
    }
  }

  /**
   * scan(serialized) — full-text scan of an outbound payload for ANY
   * registered raw string. Checks BOTH the raw form and its JSON-escaped form
   * (a value containing backslashes/quotes/newlines appears escaped inside a
   * serialized payload — e.g. a Windows path C:\x serializes as C:\\x, which a
   * naive substring scan would miss). Returns redacted descriptors of the
   * leaks found (hash + length — deliberately not the content itself).
   */
  scan(serialized) {
    const leaks = [];
    for (const raw of this.raw) {
      const jsonEscaped = JSON.stringify(raw).slice(1, -1); // strip the quotes
      if (serialized.includes(raw) || serialized.includes(jsonEscaped)) {
        leaks.push({ hash: sha256hex(raw), length: raw.length });
      }
    }
    return leaks;
  }

  /** assertClean(serialized) — throw LeakError if any raw content is present. */
  assertClean(serialized) {
    const leaks = this.scan(serialized);
    if (leaks.length > 0) throw new LeakError(leaks);
  }

  get size() { return this.raw.size; }
}

module.exports = {
  sha256hex,
  stableStringify,
  hashArgs,
  artifactRef,
  sessionRefHash,
  subagentRef,
  RawContentRegistry,
  LeakError,
  MIN_SCAN_LENGTH,
};
