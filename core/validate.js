'use strict';

const HASH = /^sha256:[a-f0-9]{64}$/;
const ARTIFACT_HASH = /^artifact:sha256:[a-f0-9]{64}$/;
const SAFE_NAME = /^[A-Za-z0-9_.:/-]+$/;
const EVENT_TYPES = new Set([
  'session.start', 'session.end', 'model.start', 'model.end',
  'tool.start', 'tool.end', 'artifact.write',
  'approval.request', 'approval.resolve',
  'subagent.start', 'subagent.end', 'error',
]);
const BASE_EVENT_KEYS = [
  'schemaVersion', 'traceId', 'eventId', 'seq', 'timestamp', 'runtime',
  'agentVersionId', 'eventType', 'sensitivity', 'sourceTrust', 'sessionRefHash',
];
const EVENT_FIELDS = {
  'session.start': [],
  'session.end': [],
  'model.start': [],
  'model.end': ['extensions'],
  'tool.start': ['tool'],
  'tool.end': ['tool', 'artifactRefs'],
  'artifact.write': ['artifactRefs'],
  'approval.request': ['extensions'],
  'approval.resolve': ['extensions'],
  'subagent.start': ['extensions'],
  'subagent.end': ['extensions', 'tool'],
  error: ['extensions'],
};

class MetadataValidationError extends Error {
  constructor(path, reason) {
    super(`L0 metadata schema violation at ${path}: ${reason}`);
    this.name = 'MetadataValidationError';
    this.code = 'l0_schema_violation';
  }
}

function fail(path, reason) {
  throw new MetadataValidationError(path, reason);
}

function assertObject(value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, 'expected object');
}

function assertExactKeys(value, allowed, path) {
  assertObject(value, path);
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) fail(`${path}.${key}`, 'field is not allowed');
  }
}

function assertSafeName(value, path) {
  if (typeof value !== 'string' || !SAFE_NAME.test(value)) fail(path, 'expected metadata identifier');
}

function assertHash(value, path) {
  if (typeof value !== 'string' || !HASH.test(value)) fail(path, 'expected sha256 hash');
}

function assertTool(tool, path, requireIdentity) {
  assertExactKeys(tool, ['name', 'category', 'callHash', 'success', 'durationMs'], path);
  if (requireIdentity && (!tool.name || !tool.category || !tool.callHash)) fail(path, 'tool identity is required');
  if (tool.name !== undefined) assertSafeName(tool.name, `${path}.name`);
  if (tool.category !== undefined && !['terminal', 'filesystem', 'search', 'network', 'vcs', 'other'].includes(tool.category)) {
    fail(`${path}.category`, 'unknown category');
  }
  if (tool.callHash !== undefined) assertHash(tool.callHash, `${path}.callHash`);
  if (tool.success !== undefined && typeof tool.success !== 'boolean') fail(`${path}.success`, 'expected boolean');
  if (tool.durationMs !== undefined && (!Number.isInteger(tool.durationMs) || tool.durationMs < 0)) {
    fail(`${path}.durationMs`, 'expected non-negative integer');
  }
}

function assertExtensions(extensions, path) {
  assertExactKeys(extensions, ['durationMs', 'permission', 'decision', 'subagentRef', 'errorClass'], path);
  if (extensions.durationMs !== undefined && (!Number.isInteger(extensions.durationMs) || extensions.durationMs < 0)) {
    fail(`${path}.durationMs`, 'expected non-negative integer');
  }
  for (const key of ['permission', 'decision', 'errorClass']) {
    if (extensions[key] !== undefined) assertSafeName(extensions[key], `${path}.${key}`);
  }
  if (extensions.subagentRef !== undefined) assertHash(extensions.subagentRef, `${path}.subagentRef`);
}

function assertEvent(event, envelope, index) {
  const path = `events[${index}]`;
  assertObject(event, path);
  if (!EVENT_TYPES.has(event.eventType)) fail(`${path}.eventType`, 'unknown event type');
  assertExactKeys(event, [...BASE_EVENT_KEYS, ...EVENT_FIELDS[event.eventType]], path);
  if (event.schemaVersion !== '1.0') fail(`${path}.schemaVersion`, 'expected 1.0');
  if (event.traceId !== envelope.traceId) fail(`${path}.traceId`, 'must match envelope');
  if (event.runtime !== envelope.runtime) fail(`${path}.runtime`, 'must match envelope');
  if (event.agentVersionId !== envelope.agentVersionId) fail(`${path}.agentVersionId`, 'must match envelope');
  if (!Number.isInteger(event.seq) || event.seq < 0) fail(`${path}.seq`, 'expected non-negative integer');
  if (typeof event.timestamp !== 'string') fail(`${path}.timestamp`, 'expected string');
  if (event.sensitivity !== 'metadata-only') fail(`${path}.sensitivity`, 'expected metadata-only');
  if (event.sourceTrust !== 'runtime-hook') fail(`${path}.sourceTrust`, 'expected runtime-hook');
  assertSafeName(event.traceId, `${path}.traceId`);
  assertSafeName(event.eventId, `${path}.eventId`);
  assertSafeName(event.runtime, `${path}.runtime`);
  assertSafeName(event.agentVersionId, `${path}.agentVersionId`);
  if (event.sessionRefHash !== undefined) assertHash(event.sessionRefHash, `${path}.sessionRefHash`);
  if (event.tool !== undefined) assertTool(event.tool, `${path}.tool`, event.eventType.startsWith('tool.'));
  if (event.artifactRefs !== undefined) {
    if (!Array.isArray(event.artifactRefs) || event.artifactRefs.some((ref) => typeof ref !== 'string' || !ARTIFACT_HASH.test(ref))) {
      fail(`${path}.artifactRefs`, 'expected artifact hashes');
    }
  }
  if (event.extensions !== undefined) assertExtensions(event.extensions, `${path}.extensions`);
}

function assertMetadataOnlyEnvelope(envelope) {
  assertExactKeys(envelope, [
    'envelopeVersion', 'traceId', 'runtime', 'agentVersionId', 'sessionRefHash',
    'source', 'installationId', 'batch', 'contentLevel', 'events',
  ], 'envelope');
  if (envelope.envelopeVersion !== '0.2') fail('envelope.envelopeVersion', 'expected 0.2');
  if (envelope.contentLevel !== 'L0') fail('envelope.contentLevel', 'expected L0');
  assertSafeName(envelope.traceId, 'envelope.traceId');
  assertSafeName(envelope.runtime, 'envelope.runtime');
  assertSafeName(envelope.agentVersionId, 'envelope.agentVersionId');
  if (envelope.sessionRefHash !== undefined) assertHash(envelope.sessionRefHash, 'envelope.sessionRefHash');
  if (envelope.installationId !== undefined) assertSafeName(envelope.installationId, 'envelope.installationId');
  assertExactKeys(envelope.source, ['adapter', 'adapterVersion', 'runtime'], 'envelope.source');
  assertSafeName(envelope.source.adapter, 'envelope.source.adapter');
  assertSafeName(envelope.source.adapterVersion, 'envelope.source.adapterVersion');
  if (envelope.source.runtime !== envelope.runtime) fail('envelope.source.runtime', 'must match envelope');
  assertExactKeys(envelope.batch, ['seq', 'final'], 'envelope.batch');
  if (!Number.isInteger(envelope.batch.seq) || envelope.batch.seq < 0) fail('envelope.batch.seq', 'expected non-negative integer');
  if (envelope.batch.final !== undefined && typeof envelope.batch.final !== 'boolean') fail('envelope.batch.final', 'expected boolean');
  if (!Array.isArray(envelope.events)) fail('envelope.events', 'expected array');
  envelope.events.forEach((event, index) => assertEvent(event, envelope, index));
}

module.exports = { assertMetadataOnlyEnvelope, MetadataValidationError };
