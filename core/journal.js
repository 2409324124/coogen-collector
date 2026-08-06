'use strict';

/**
 * journal.js — the plugin's Durable Observation Journal (agentcommons-tech-v3.3
 * §5.3, minimal edge profile). Semantics implemented:
 *
 *   - APPEND-ONLY: events are only ever added, never mutated or removed.
 *   - event_id IDEMPOTENCY: appending an already-journaled eventId is a no-op
 *     (at-least-once producers are safe).
 *   - MONOTONIC SEQUENCE: `appendSequenced()` assigns sequence + appends under
 *     one cross-process file lock.
 *   - DURABILITY: with a `path`, every append is synchronously written as one
 *     JSONL line; on construction existing lines are replayed (crash-safe
 *     resume). Without a path the journal is memory-only (tests).
 *   - ACK TRACKING: `recordAck(ack)` atomically persists the Bridge's highest
 *     contiguous acked seq to `<journal>.ack.json`; `unacked()` enables
 *     at-least-once retransmission across uploader processes.
 *
 * NOT implemented (declared, base §5.4): the full SQLite table set, retention
 * policy, backpressure priorities, gap events. This is the P0 minimal journal
 * for the T1-4 capture chain.
 */

const fs = require('fs');
const path = require('path');

const LOCK_RETRY_MS = 10;
const LOCK_TIMEOUT_MS = 2000;
const OWNER_GRACE_MS = 1000;

function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

class DurableJournal {
  /** @param {{path?: string|null}} [opts] */
  constructor({ path: filePath = null } = {}) {
    this.path = filePath;
    this.ackPath = filePath ? `${filePath}.ack.json` : null;
    /** @type {object[]} insertion-ordered accepted events */
    this._events = [];
    /** @type {Set<string>} */
    this._seen = new Set();
    this._nextSeq = 0;
    this.ackedThroughSeq = -1;

    if (this.path) {
      fs.mkdirSync(path.dirname(this.path), { recursive: true });
      this._withFileLock(() => {
        this._reloadFromDisk();
        this._reloadAckFromDisk();
      });
    }
  }

  _reloadAckFromDisk() {
    this.ackedThroughSeq = -1;
    if (!this.ackPath || !fs.existsSync(this.ackPath)) return;
    const state = JSON.parse(fs.readFileSync(this.ackPath, 'utf8'));
    if (state && Number.isInteger(state.highestContiguousSeq)) {
      this.ackedThroughSeq = state.highestContiguousSeq;
    }
  }

  _reloadFromDisk() {
    this._events = [];
    this._seen = new Set();
    this._nextSeq = 0;
    if (!this.path || !fs.existsSync(this.path)) return;
    const lines = fs.readFileSync(this.path, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      const ev = JSON.parse(line);
      if (ev && ev.eventId && !this._seen.has(ev.eventId)) {
        this._seen.add(ev.eventId);
        this._events.push(ev);
        if (Number.isInteger(ev.seq) && ev.seq >= this._nextSeq) this._nextSeq = ev.seq + 1;
      }
    }
  }

  _lockIsOrphaned(lockPath) {
    try {
      const ownerPath = path.join(lockPath, 'owner');
      if (fs.existsSync(ownerPath)) {
        const pid = Number(fs.readFileSync(ownerPath, 'utf8'));
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 0);
            return false;
          } catch (error) {
            return error && error.code === 'ESRCH';
          }
        }
      }
      return Date.now() - fs.statSync(lockPath).mtimeMs > OWNER_GRACE_MS;
    } catch {
      return false;
    }
  }

  _withFileLock(fn) {
    if (!this.path) return fn();
    const lockPath = `${this.path}.lock`;
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    while (true) {
      try {
        fs.mkdirSync(lockPath);
        fs.writeFileSync(path.join(lockPath, 'owner'), String(process.pid), { flag: 'wx' });
        break;
      } catch (error) {
        if (!error || error.code !== 'EEXIST') throw error;
        if (this._lockIsOrphaned(lockPath)) {
          fs.rmSync(lockPath, { recursive: true, force: true });
          continue;
        }
        if (Date.now() >= deadline) {
          const timeout = new Error('journal lock timeout');
          timeout.code = 'journal_lock_timeout';
          throw timeout;
        }
        sleepSync(LOCK_RETRY_MS);
      }
    }
    try {
      return fn();
    } finally {
      fs.rmSync(lockPath, { recursive: true, force: true });
    }
  }

  /**
   * append(event) — append-only + eventId-idempotent. Returns
   * { appended: boolean, event }. Replay of a known eventId changes nothing.
   */
  append(event) {
    if (!event || typeof event.eventId !== 'string') {
      throw new Error('journal.append requires an event with a string eventId');
    }
    return this._withFileLock(() => {
      if (this.path) this._reloadFromDisk();
      if (this._seen.has(event.eventId)) {
        return { appended: false, event: this._events.find((e) => e.eventId === event.eventId) };
      }
      this._seen.add(event.eventId);
      this._events.push(event);
      if (Number.isInteger(event.seq) && event.seq >= this._nextSeq) this._nextSeq = event.seq + 1;
      if (this.path) fs.appendFileSync(this.path, JSON.stringify(event) + '\n', 'utf8');
      return { appended: true, event };
    });
  }

  /** Assign the next sequence and append under one cross-process lock. */
  appendSequenced(event) {
    if (!event || typeof event.eventId !== 'string') {
      throw new Error('journal.appendSequenced requires an event with a string eventId');
    }
    return this._withFileLock(() => {
      if (this.path) this._reloadFromDisk();
      if (this._seen.has(event.eventId)) {
        return this._events.find((existing) => existing.eventId === event.eventId);
      }
      const sequenced = { ...event, seq: this._nextSeq };
      this._nextSeq += 1;
      this._seen.add(sequenced.eventId);
      this._events.push(sequenced);
      if (this.path) fs.appendFileSync(this.path, JSON.stringify(sequenced) + '\n', 'utf8');
      return sequenced;
    });
  }

  /** All journaled events (copy; insertion order). */
  events() {
    return [...this._events];
  }

  /** Events not yet covered by a Bridge ack (candidates for retransmission). */
  unacked() {
    return this._events.filter((e) => !Number.isInteger(e.seq) || e.seq > this.ackedThroughSeq);
  }

  /**
   * recordAck(ack) — accept a Bridge ingest ack ({ highestContiguousSeq, gaps })
   * and advance the acked watermark. Gaps are surfaced to the caller (the
   * uploader decides what to retransmit); the journal only tracks the contiguous
   * watermark. Null/undefined acks (legacy Bridge) are ignored.
   */
  recordAck(ack) {
    if (!ack || !Number.isInteger(ack.highestContiguousSeq)) return this.ackedThroughSeq;
    return this._withFileLock(() => {
      if (this.path) this._reloadAckFromDisk();
      this.ackedThroughSeq = Math.max(this.ackedThroughSeq, ack.highestContiguousSeq);
      if (this.ackPath) {
        const temporaryPath = `${this.ackPath}.${process.pid}.tmp`;
        fs.writeFileSync(temporaryPath, JSON.stringify({
          highestContiguousSeq: this.ackedThroughSeq,
        }) + '\n', 'utf8');
        fs.renameSync(temporaryPath, this.ackPath);
      }
      return this.ackedThroughSeq;
    });
  }

  get size() { return this._events.length; }
}

module.exports = { DurableJournal };
