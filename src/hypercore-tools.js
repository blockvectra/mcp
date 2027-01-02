// HyperCore archive freshness, historical replay, and Cloudflare R2 zero-egress bulk export tools.
// Fail closed: malformed integrity headers, invalid time bounds, or bad payloads are rejected as errors.

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const REPLAY_COIN_RE = /^[A-Za-z0-9_\-/@:]{1,32}$/;
const BULK_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const NON_NEG_INT_RE = /^[0-9]+$/;
const INT_LITERAL_RE = /^-?[0-9]+$/;
const HEADER_TOKEN_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const NDJSON_CONTENT_TYPE_RE = /\b(?:x-ndjson|ndjson|jsonl)\b/i;
const MAX_BULK_WINDOW_MS = 90 * 86_400_000;

const BULK_DATASETS = Object.freeze({
  fills: 'node_fills_by_block',
  misc_events: 'misc_events_by_block',
});

const hypercoreFreshnessSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {},
};

const hypercoreReplaySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    stream: {
      type: 'string',
      enum: ['fills', 'misc_events'],
      description: 'HyperCore archive stream: fills (default) or misc_events',
    },
    from_time_ms: {
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
      description: 'Start timestamp in Unix milliseconds (required when cursor is omitted)',
    },
    to_time_ms: {
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
      description: 'Optional end timestamp in Unix milliseconds (>= from_time_ms)',
    },
    cursor: {
      type: 'string',
      description: 'Pagination cursor returned as next_cursor by the previous replay page',
    },
    coin: {
      type: 'string',
      description: 'Optional market symbol filter (1-32 chars, e.g. BTC, ETH, HYPE, xyz:TSLA)',
    },
    wallet: {
      type: 'string',
      description: 'Optional 0x-prefixed 40-hex wallet address filter',
    },
    fail_on_gap: {
      type: 'boolean',
      description: 'When true, fail closed unless coverage_status is complete and unresolved_gap_count is 0',
    },
  },
};

const hypercoreCreateBulkJobSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['start_time_ms', 'end_time_ms'],
  properties: {
    stream: {
      type: 'string',
      enum: ['fills', 'misc_events'],
      description: 'Archive stream to export: fills (default) or misc_events',
    },
    start_time_ms: {
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
      description: 'Export window start in Unix milliseconds (inclusive)',
    },
    end_time_ms: {
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
      description: 'Export window end in Unix milliseconds (strictly greater than start_time_ms, max 90 days)',
    },
    coin: {
      type: 'string',
      description: 'Optional market symbol filter (1-128 UTF-8 printable bytes)',
    },
    wallet: {
      type: 'string',
      description: 'Optional 0x-prefixed 40-hex wallet address filter',
    },
    format: {
      type: 'string',
      enum: ['parquet'],
      description: 'Output file format (default: parquet)',
    },
  },
};

const hypercoreGetBulkJobSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['job_id'],
  properties: {
    job_id: {
      type: 'string',
      description: 'Bulk export job identifier returned by hypercore_create_bulk_job',
    },
  },
};

export const HYPERCORE_TOOLS = Object.freeze([
  {
    name: 'hypercore_freshness',
    description: 'Check HyperCore archive freshness, coverage days, lag seconds, and stream health (GET /v1/data/hypercore_mainnet/freshness).',
    inputSchema: hypercoreFreshnessSchema,
  },
  {
    name: 'hypercore_replay',
    description: 'Replay historical HyperCore fills or misc_events by time window or cursor with integrity header validation (GET /v1/hypercore/replay).',
    inputSchema: hypercoreReplaySchema,
  },
  {
    name: 'hypercore_create_bulk_job',
    description: 'Queue up to 90 days of HyperCore historical fills or misc_events for zero-egress Parquet bulk export (POST /v1/hypercore/jobs).',
    inputSchema: hypercoreCreateBulkJobSchema,
  },
  {
    name: 'hypercore_get_bulk_job',
    description: 'Look up status, expiry, and download URL for a HyperCore bulk export job (GET /v1/hypercore/jobs/{job_id}).',
    inputSchema: hypercoreGetBulkJobSchema,
  },
]);

function parseJsonPreserveLargeInts(text) {
  return JSON.parse(text, (_key, value, context) => {
    if (
      typeof value === 'number'
      && context
      && typeof context.source === 'string'
      && INT_LITERAL_RE.test(context.source)
      && !Number.isSafeInteger(value)
    ) {
      return context.source;
    }
    return value;
  });
}

function parseNonNegIntHeader(headers, name) {
  const raw = headers.get(name);
  if (raw === null) return { ok: true, value: null };
  const trimmed = raw.trim();
  if (!NON_NEG_INT_RE.test(trimmed)) {
    return { ok: false, error: `malformed integer header ${name}` };
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num)) {
    return { ok: false, error: `out-of-range integer header ${name}` };
  }
  return { ok: true, value: num };
}

function parseNonEmptyHeader(headers, name) {
  const raw = headers.get(name);
  if (raw === null) return { ok: true, value: null };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: `empty header ${name}` };
  return { ok: true, value: trimmed };
}

export function parseHyperCoreHeaders(headers) {
  const asOf = parseNonNegIntHeader(headers, 'x-hypercore-as-of-height');
  if (!asOf.ok) return asOf;
  const gap = parseNonNegIntHeader(headers, 'x-hypercore-unresolved-gap-count');
  if (!gap.ok) return gap;
  const cu = parseNonNegIntHeader(headers, 'x-bv-cu-charged');
  if (!cu.ok) return cu;

  let coverageStatus = null;
  const rawCov = headers.get('x-hypercore-coverage-status');
  if (rawCov !== null) {
    const trimmed = rawCov.trim();
    if (!HEADER_TOKEN_RE.test(trimmed)) {
      return { ok: false, error: 'invalid x-hypercore-coverage-status header' };
    }
    coverageStatus = trimmed.toLowerCase();
  }

  let replayTier = null;
  const rawTier = headers.get('x-hypercore-replay-tier');
  if (rawTier !== null) {
    const trimmed = rawTier.trim();
    if (!HEADER_TOKEN_RE.test(trimmed)) {
      return { ok: false, error: 'invalid x-hypercore-replay-tier header' };
    }
    replayTier = trimmed;
  }

  const replayCursor = parseNonEmptyHeader(headers, 'x-replay-next-cursor');
  if (!replayCursor.ok) return replayCursor;
  const genericCursor = parseNonEmptyHeader(headers, 'x-next-cursor');
  if (!genericCursor.ok) return genericCursor;
  if (replayCursor.value !== null && genericCursor.value !== null && replayCursor.value !== genericCursor.value) {
    return { ok: false, error: 'conflicting x-replay-next-cursor and x-next-cursor headers' };
  }

  const cachePolicy = parseNonEmptyHeader(headers, 'x-cache-policy');
  if (!cachePolicy.ok) return cachePolicy;

  return {
    ok: true,
    value: {
      as_of_height: asOf.value === null ? null : String(asOf.value),
      coverage_status: coverageStatus,
      unresolved_gap_count: gap.value,
      replay_tier: replayTier,
      next_cursor: replayCursor.value ?? genericCursor.value,
      cache_policy: cachePolicy.value,
      cu_charged: cu.value,
    },
  };
}

function parseNdjsonText(rawText) {
  const lines = rawText.split(/\r?\n/);
  const events = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = parseJsonPreserveLargeInts(line);
    } catch {
      return { ok: false, error: `malformed NDJSON replay line ${i + 1}` };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: `NDJSON replay line ${i + 1} must be a JSON object` };
    }
    events.push(parsed);
  }
  return { ok: true, events, bodyCursor: null };
}

function parseReplayPayload(headers, hasBody, rawText) {
  if (!hasBody) return { ok: true, events: [], bodyCursor: null };
  const contentType = headers.get('content-type') || '';
  if (NDJSON_CONTENT_TYPE_RE.test(contentType)) {
    return parseNdjsonText(rawText);
  }

  let parsed;
  try {
    parsed = parseJsonPreserveLargeInts(rawText);
  } catch {
    return parseNdjsonText(rawText);
  }

  if (Array.isArray(parsed)) {
    if (!parsed.every(item => item && typeof item === 'object' && !Array.isArray(item))) {
      return { ok: false, error: 'replay JSON array elements must be objects' };
    }
    return { ok: true, events: parsed, bodyCursor: null };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'unexpected JSON type in replay response' };
  }

  const rawCursor = typeof parsed.next_cursor === 'string'
    ? parsed.next_cursor
    : typeof parsed.nextCursor === 'string'
      ? parsed.nextCursor
      : null;
  if (
    (Object.prototype.hasOwnProperty.call(parsed, 'next_cursor') && parsed.next_cursor !== null && !rawCursor?.trim())
    || (Object.prototype.hasOwnProperty.call(parsed, 'nextCursor') && parsed.nextCursor !== null && !rawCursor?.trim())
  ) {
    return { ok: false, error: 'empty next_cursor in replay envelope' };
  }
  const bodyCursor = rawCursor && rawCursor.trim() ? rawCursor.trim() : null;

  for (const key of ['events', 'items', 'fills', 'data']) {
    if (Object.prototype.hasOwnProperty.call(parsed, key)) {
      const list = parsed[key];
      if (!Array.isArray(list) || !list.every(item => item && typeof item === 'object' && !Array.isArray(item))) {
        return { ok: false, error: `replay envelope field ${key} must be a list of objects` };
      }
      return { ok: true, events: list, bodyCursor };
    }
  }
  return { ok: false, error: 'replay JSON object missing events/items/fills/data list' };
}

function protocolError(label, message, status = 502) {
  return {
    isError: true,
    content: [{ type: 'text', text: `${label}: ${message}` }],
    structuredContent: { error: 'invalid_upstream_response', status, message },
  };
}

function parseStrictJsonObject(label, response) {
  if (!response.hasBody) return { ok: false, result: protocolError(label, 'empty response body', response.status) };
  let parsed;
  try {
    parsed = parseJsonPreserveLargeInts(response.rawText);
  } catch {
    return { ok: false, result: protocolError(label, 'expected valid JSON object', response.status) };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, result: protocolError(label, 'expected JSON object', response.status) };
  }
  if (parsed.error !== undefined && parsed.error !== null) {
    return { ok: false, result: protocolError(label, 'upstream returned error payload on HTTP 2xx', response.status) };
  }
  return { ok: true, body: parsed };
}

export function createHyperCoreHandlers({
  apiBase,
  validateAgainstSchema,
  invalidArgs,
  buildQueryString,
  requestJson,
  toolResultFromResponse,
}) {
  async function handleHyperCoreFreshness(args, ctx) {
    const schemaErr = validateAgainstSchema(args, hypercoreFreshnessSchema);
    if (schemaErr) return invalidArgs(schemaErr);
    const url = `${apiBase}/data/hypercore_mainnet/freshness`;
    const response = await requestJson(url, ctx);
    if (!response.ok) return toolResultFromResponse('hypercore_freshness', response);
    const parsedHeaders = parseHyperCoreHeaders(response.headers);
    if (!parsedHeaders.ok) return protocolError('hypercore_freshness', parsedHeaders.error, response.status);
    const strict = parseStrictJsonObject('hypercore_freshness', response);
    if (!strict.ok) return strict.result;
    const payload = { status: response.status, headers: parsedHeaders.value, body: strict.body };
    return {
      isError: false,
      content: [{ type: 'text', text: `hypercore_freshness (HTTP ${response.status}):\n${JSON.stringify(payload, null, 2)}` }],
      structuredContent: payload,
    };
  }

  async function handleHyperCoreReplay(args, ctx) {
    const schemaErr = validateAgainstSchema(args, hypercoreReplaySchema);
    if (schemaErr) return invalidArgs(schemaErr);

    const stream = args.stream ?? 'fills';
    const cursor = typeof args.cursor === 'string' && args.cursor.trim() ? args.cursor.trim() : undefined;
    if (cursor === undefined && args.from_time_ms === undefined) {
      return invalidArgs('hypercore_replay requires either cursor or from_time_ms');
    }
    if (args.from_time_ms !== undefined && args.to_time_ms !== undefined && args.to_time_ms < args.from_time_ms) {
      return invalidArgs('to_time_ms must be >= from_time_ms');
    }
    let coin;
    if (args.coin !== undefined) {
      const trimmed = args.coin.trim();
      if (!REPLAY_COIN_RE.test(trimmed)) {
        return invalidArgs('coin must be 1-32 chars matching [A-Za-z0-9_-/@:]');
      }
      coin = trimmed;
    }
    let wallet;
    if (args.wallet !== undefined) {
      const trimmed = args.wallet.trim();
      if (!ADDR_RE.test(trimmed)) {
        return invalidArgs('wallet must be a 0x-prefixed 40-digit hexadecimal EVM address');
      }
      wallet = trimmed;
    }

    const url = `${apiBase}/hypercore/replay` + buildQueryString({
      stream,
      cursor,
      from_time: args.from_time_ms,
      to_time: args.to_time_ms,
      coin,
      wallet,
    });
    const response = await requestJson(url, {
      ...ctx,
      accept: 'application/x-ndjson, application/json',
    });
    if (!response.ok) return toolResultFromResponse('hypercore_replay', response);

    const parsedHeaders = parseHyperCoreHeaders(response.headers);
    if (!parsedHeaders.ok) return protocolError('hypercore_replay', parsedHeaders.error, response.status);

    if (args.fail_on_gap === true) {
      if (parsedHeaders.value.coverage_status !== 'complete') {
        return protocolError(
          'hypercore_replay',
          `fail_on_gap requires coverage_status=complete, got ${String(parsedHeaders.value.coverage_status)}`,
          response.status,
        );
      }
      if (parsedHeaders.value.unresolved_gap_count !== 0) {
        return protocolError(
          'hypercore_replay',
          `fail_on_gap rejected unresolved_gap_count=${String(parsedHeaders.value.unresolved_gap_count)}`,
          response.status,
        );
      }
    }

    const parsedBody = parseReplayPayload(response.headers, response.hasBody, response.rawText);
    if (!parsedBody.ok) return protocolError('hypercore_replay', parsedBody.error, response.status);

    if (
      parsedHeaders.value.next_cursor !== null
      && parsedBody.bodyCursor !== null
      && parsedHeaders.value.next_cursor !== parsedBody.bodyCursor
    ) {
      return protocolError('hypercore_replay', 'conflicting header and body next_cursor', response.status);
    }

    const nextCursor = parsedHeaders.value.next_cursor ?? parsedBody.bodyCursor;
    const result = {
      status: response.status,
      headers: parsedHeaders.value,
      next_cursor: nextCursor,
      count: parsedBody.events.length,
      events: parsedBody.events,
    };
    return {
      isError: false,
      content: [{ type: 'text', text: `hypercore_replay (HTTP ${response.status}, ${result.count} events):\n${JSON.stringify(result, null, 2)}` }],
      structuredContent: result,
    };
  }

  async function handleHyperCoreCreateBulkJob(args, ctx) {
    const schemaErr = validateAgainstSchema(args, hypercoreCreateBulkJobSchema);
    if (schemaErr) return invalidArgs(schemaErr);

    const stream = args.stream ?? 'fills';
    const format = args.format ?? 'parquet';
    if (args.end_time_ms <= args.start_time_ms) {
      return invalidArgs('end_time_ms must be strictly greater than start_time_ms');
    }
    if (args.end_time_ms - args.start_time_ms > MAX_BULK_WINDOW_MS) {
      return invalidArgs('bulk export window must not exceed 90 days');
    }
    const payload = {
      dataset: BULK_DATASETS[stream],
      format,
      start_time_ms: args.start_time_ms,
      end_time_ms: args.end_time_ms,
    };
    if (args.coin !== undefined) {
      const trimmed = args.coin.trim();
      if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > 128 || BULK_CONTROL_RE.test(trimmed)) {
        return invalidArgs('coin must be 1-128 UTF-8 printable bytes');
      }
      payload.coin = trimmed;
    }
    if (args.wallet !== undefined) {
      const trimmed = args.wallet.trim();
      if (!ADDR_RE.test(trimmed)) {
        return invalidArgs('wallet must be a 0x-prefixed 40-digit hexadecimal EVM address');
      }
      payload.user = trimmed;
    }

    const url = `${apiBase}/hypercore/jobs`;
    const response = await requestJson(url, { ...ctx, method: 'POST', body: JSON.stringify(payload) });
    if (!response.ok) return toolResultFromResponse('hypercore_create_bulk_job', response);
    const strict = parseStrictJsonObject('hypercore_create_bulk_job', response);
    if (!strict.ok) return strict.result;
    if (typeof strict.body.job_id !== 'string' || !strict.body.job_id.trim() || typeof strict.body.status !== 'string' || !strict.body.status.trim()) {
      return protocolError('hypercore_create_bulk_job', 'missing job_id or status in bulk job response', response.status);
    }
    return toolResultFromResponse('hypercore_create_bulk_job', { ...response, body: strict.body });
  }

  async function handleHyperCoreGetBulkJob(args, ctx) {
    const schemaErr = validateAgainstSchema(args, hypercoreGetBulkJobSchema);
    if (schemaErr) return invalidArgs(schemaErr);
    const trimmed = args.job_id.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('/') || trimmed.includes('\\')) {
      return invalidArgs('job_id must be a single non-empty path segment');
    }
    const url = `${apiBase}/hypercore/jobs/${encodeURIComponent(trimmed)}`;
    const response = await requestJson(url, ctx);
    if (!response.ok) return toolResultFromResponse('hypercore_get_bulk_job', response);
    const strict = parseStrictJsonObject('hypercore_get_bulk_job', response);
    if (!strict.ok) return strict.result;
    if (typeof strict.body.job_id !== 'string' || !strict.body.job_id.trim() || typeof strict.body.status !== 'string' || !strict.body.status.trim()) {
      return protocolError('hypercore_get_bulk_job', 'missing job_id or status in bulk job response', response.status);
    }
    return toolResultFromResponse('hypercore_get_bulk_job', { ...response, body: strict.body });
  }

  return {
    hypercore_freshness: handleHyperCoreFreshness,
    hypercore_replay: handleHyperCoreReplay,
    hypercore_create_bulk_job: handleHyperCoreCreateBulkJob,
    hypercore_get_bulk_job: handleHyperCoreGetBulkJob,
  };
}
