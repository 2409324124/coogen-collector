'use strict';

/**
 * journal.js — the plugin's Durable Observation Journal (agentcommons-tech-v3.3
 * §5.3, minimal edge profile). Semantics implemented:
 *
 *   - APPEND-ONLY: events are only ever added, never mutated or removed.
 *   - event_id IDEMPOTENCY: appending an already-journaled eventId is a no-op
 *     (at-least-once producers are safe).
 *   - MONOTONIC SEQUENCE: `nextSeq()` hands out a per-journal (= per
 *     installation/session here) monotonically increasing sequence.
 *   - DURABILITY: with a `path`, every append is synchronously written as one
 *     JSONL line; on construction existing lines are replayed (crash-safe
 *     resume). Without a path the journal is memory-only (tests).
 *   - ACK TRACKING: `recordAck(ack)` stores the Bridge's highest contiguous
 *     acked seq; `unacked()` lists events still owed to the Bridge, enabling
 *     at-least-once retransmission.
 *
 * NOT implemented (declared, base §5.4): the full SQLite table set, retention
 * policy, backpressure priorities, gap events. This is the P0 minimal journal
 * for the T1-4 capture chain.
 */

const fs = require('fs');
const path = require('path');

class DurableJournal {
  /** @param {{path?: string|null}} [opts] */
  constructor({ path: filePath = null } = {}) {
    this.path = filePath;
    /** @type {object[]} insertion-ordered accepted events */
    this._events = [];
    /** @type {Set<string>} */
    this._seen = new Set();
    this._nextSeq = 0;
    this.ackedThroughSeq = -1;

    if (this.path && fs.existsSync(this.path)) {
      const lines = fs.readFileSync(this.path, 'utf8').split('\n').filter(Boolean);
      for (const line of lines) {
        const ev = JSON.parse(line);
        if (ev && ev.eventId && !this._seen.has(ev.eventId)) {
          this._seen.add(ev.eventId);
          this._events.push(ev);
          if (Number.isInteger(ev.seq) && ev.seq >= this._nextSeq) this._nextSeq = ev.seq + 1;
        }
      }
    } else if (this.path) {
      fs.mkdirSync(path.dirname(this.path), { recursive: true });
    }
  }

  /** Monotonic per-journal sequence (§5.3 "每 Installation 单调 Sequence"). */
  nextSeq() {
    const s = this._nextSeq;
    this._nextSeq += 1;
    return s;
  }

  /**
   * append(event) — append-only + eventId-idempotent. Returns
   * { appended: boolean, event }. Replay of a known eventId changes nothing.
   */
  append(event) {
    if (!event || typeof event.eventId !== 'string') {
      throw new Error('journal.append requires an event with a string eventId');
    }
    if (this._seen.has(event.eventId)) {
      return { appended: false, event: this._events.find((e) => e.eventId === event.eventId) };
    }
    this._seen.add(event.eventId);
    this._events.push(event);
    if (Number.isInteger(event.seq) && event.seq >= this._nextSeq) this._nextSeq = event.seq + 1;
    if (this.path) fs.appendFileSync(this.path, JSON.stringify(event) + '\n', 'utf8');
    return { appended: true, event };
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
    this.ackedThroughSeq = Math.max(this.ackedThroughSeq, ack.highestContiguousSeq);
    return this.ackedThroughSeq;
  }

  get size() { return this._events.length; }
}

module.exports = { DurableJournal };
