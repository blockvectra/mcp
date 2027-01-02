import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callLocalTool, DATA_API_BASE, parseHyperCoreHeaders } from '../src/local-tools.js';

const WALLET = '0x9b4f00000000000000000000000000000000c31a';
const API_KEY = 'rgw_hypercore_secret_key';

function makeResponse(bodyText, { status = 200, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    async text() {
      return bodyText;
    },
  };
}

test('parseHyperCoreHeaders parses all 7 headers and fails closed on malformed or empty values', () => {
  const ok = parseHyperCoreHeaders(new Headers({
    'x-hypercore-as-of-height': '512000123',
    'x-hypercore-coverage-status': 'cold_archive',
    'x-hypercore-unresolved-gap-count': '0',
    'x-hypercore-replay-tier': 'cold',
    'x-replay-next-cursor': 'cur_002',
    'x-cache-policy': 'public, max-age=1',
    'x-bv-cu-charged': '5',
  }));
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value, {
    as_of_height: '512000123',
    coverage_status: 'cold_archive',
    unresolved_gap_count: 0,
    replay_tier: 'cold',
    next_cursor: 'cur_002',
    cache_policy: 'public, max-age=1',
    cu_charged: 5,
  });

  for (const bad of [
    { 'x-hypercore-as-of-height': '-1' },
    { 'x-hypercore-unresolved-gap-count': '   ' },
    { 'x-hypercore-coverage-status': '???' },
    { 'x-hypercore-replay-tier': 'bad tier!' },
    { 'x-replay-next-cursor': '   ' },
    { 'x-replay-next-cursor': 'a', 'x-next-cursor': 'b' },
    { 'x-cache-policy': '   ' },
    { 'x-bv-cu-charged': 'abc' },
  ]) {
    const res = parseHyperCoreHeaders(new Headers(bad));
    assert.equal(res.ok, false, JSON.stringify(bad));
  }
});

test('hypercore_freshness validates non-empty JSON object and parses integrity headers', async () => {
  const seen = [];
  const res = await callLocalTool('hypercore_freshness', {}, {
    apiKey: API_KEY,
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return makeResponse(JSON.stringify({ healthy: true, available_days: 517 }), {
        headers: {
          'x-hypercore-coverage-status': 'complete',
          'x-hypercore-unresolved-gap-count': '0',
        },
      });
    },
  });
  assert.equal(res.isError, false);
  assert.equal(seen[0].url, `${DATA_API_BASE}/data/hypercore_mainnet/freshness`);
  assert.equal(seen[0].init.headers['x-api-key'], API_KEY);
  assert.equal(res.structuredContent.body.available_days, 517);
  assert.equal(res.structuredContent.headers.coverage_status, 'complete');

  for (const badBody of ['', '<html>502</html>', '[]', '{"error":"broken"}']) {
    const bad = await callLocalTool('hypercore_freshness', {}, {
      apiKey: API_KEY,
      fetchImpl: async () => makeResponse(badBody),
    });
    assert.equal(bad.isError, true, badBody);
    assert.equal(bad.structuredContent.error, 'invalid_upstream_response');
  }
});

test('hypercore_replay handles NDJSON (single+multi), JSON array/envelope, u64 precision, and HIP-3 coins', async () => {
  const calls = [];
  const ndjson = [
    '{"block_time_ms":1766620800000,"coin":"xyz:TSLA","px":"250.5","sz":"1","side":"B","tid":9007199254740993}',
    '{"block_time_ms":1766620805000,"coin":"xyz:TSLA","px":"251.0","sz":"2","side":"S","tid":9007199254740995}',
  ].join('\n');

  const res = await callLocalTool('hypercore_replay', {
    stream: 'fills',
    from_time_ms: 1766620800000,
    to_time_ms: 1766620820000,
    cursor: 'cur_page_1',
    coin: 'xyz:TSLA',
    wallet: WALLET,
    fail_on_gap: true,
  }, {
    apiKey: API_KEY,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return makeResponse(ndjson, {
        headers: {
          'content-type': 'application/x-ndjson',
          'x-replay-next-cursor': 'cur_page_2',
          'x-hypercore-coverage-status': 'complete',
          'x-hypercore-unresolved-gap-count': '0',
        },
      });
    },
  });

  assert.equal(res.isError, false);
  const parsedUrl = new URL(calls[0].url);
  assert.equal(`${parsedUrl.origin}${parsedUrl.pathname}`, `${DATA_API_BASE}/hypercore/replay`);
  assert.equal(calls[0].init.headers.accept, 'application/x-ndjson, application/json');
  assert.equal(parsedUrl.searchParams.get('stream'), 'fills');
  assert.equal(parsedUrl.searchParams.get('cursor'), 'cur_page_1');
  assert.equal(parsedUrl.searchParams.get('from_time'), '1766620800000');
  assert.equal(parsedUrl.searchParams.get('to_time'), '1766620820000');
  assert.equal(parsedUrl.searchParams.get('coin'), 'xyz:TSLA');
  assert.equal(parsedUrl.searchParams.get('wallet'), WALLET);
  assert.equal(res.structuredContent.count, 2);
  assert.equal(res.structuredContent.events[0].tid, '9007199254740993');
  assert.equal(res.structuredContent.next_cursor, 'cur_page_2');

  // Single-line NDJSON carrying a `data` array field MUST preserve the full outer object.
  const singleNdjson = await callLocalTool('hypercore_replay', { from_time_ms: 1766620800000 }, {
    apiKey: API_KEY,
    fetchImpl: async () => makeResponse(
      '{"event_id":1,"data":[{"x":1}],"tid":9007199254740993}\n',
      { headers: { 'content-type': 'application/x-ndjson' } },
    ),
  });
  assert.equal(singleNdjson.isError, false);
  assert.equal(singleNdjson.structuredContent.count, 1);
  assert.equal(singleNdjson.structuredContent.events[0].event_id, 1);
  assert.equal(singleNdjson.structuredContent.events[0].tid, '9007199254740993');

  // JSON array and JSON envelope responses are also parsed with u64 preservation.
  const jsonArray = await callLocalTool('hypercore_replay', { from_time_ms: 1766620800000 }, {
    apiKey: API_KEY,
    fetchImpl: async () => makeResponse('[{"tid":9007199254740993}]', {
      headers: { 'content-type': 'application/json' },
    }),
  });
  assert.equal(jsonArray.isError, false);
  assert.equal(jsonArray.structuredContent.events[0].tid, '9007199254740993');

  const jsonEnvelope = await callLocalTool('hypercore_replay', { from_time_ms: 1766620800000 }, {
    apiKey: API_KEY,
    fetchImpl: async () => makeResponse('{"events":[{"tid":7}],"next_cursor":"cur_env"}', {
      headers: { 'content-type': 'application/json' },
    }),
  });
  assert.equal(jsonEnvelope.isError, false);
  assert.equal(jsonEnvelope.structuredContent.next_cursor, 'cur_env');
});

test('hypercore_replay fails closed on strict fail_on_gap, conflicting cursors, and redacts api key', async () => {
  const noFetch = async () => { throw new Error('must not fetch'); };
  for (const badArgs of [
    {},
    { from_time_ms: 200, to_time_ms: 100 },
    { from_time_ms: 100, coin: 'BTC;DROP' },
    { from_time_ms: 100, wallet: 'not-a-wallet' },
    { from_time_ms: 100, stream: 'raw_book' },
  ]) {
    const r = await callLocalTool('hypercore_replay', badArgs, { apiKey: API_KEY, fetchImpl: noFetch });
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent.error, 'invalid_tool_arguments');
  }

  for (const badHeaders of [
    { 'x-hypercore-coverage-status': 'cold_archive', 'x-hypercore-unresolved-gap-count': '0' },
    { 'x-hypercore-coverage-status': 'hot_tail', 'x-hypercore-unresolved-gap-count': '0' },
    { 'x-hypercore-coverage-status': 'partial', 'x-hypercore-unresolved-gap-count': '0' },
    { 'x-hypercore-coverage-status': 'complete', 'x-hypercore-unresolved-gap-count': '1' },
    { 'x-hypercore-coverage-status': 'complete' },
  ]) {
    const r = await callLocalTool('hypercore_replay', { from_time_ms: 1000, fail_on_gap: true }, {
      apiKey: API_KEY,
      fetchImpl: async () => makeResponse('[]', { headers: { 'content-type': 'application/json', ...badHeaders } }),
    });
    assert.equal(r.isError, true, JSON.stringify(badHeaders));
    assert.equal(r.structuredContent.error, 'invalid_upstream_response');
  }

  const conflict = await callLocalTool('hypercore_replay', { from_time_ms: 1000 }, {
    apiKey: API_KEY,
    fetchImpl: async () => makeResponse('{"events":[],"next_cursor":"body_c"}', {
      headers: { 'content-type': 'application/json', 'x-replay-next-cursor': 'hdr_c' },
    }),
  });
  assert.equal(conflict.isError, true);
  assert.equal(conflict.structuredContent.error, 'invalid_upstream_response');

  const reflected = await callLocalTool('hypercore_replay', { from_time_ms: 1000 }, {
    apiKey: API_KEY,
    fetchImpl: async () => makeResponse(JSON.stringify({ error: { code: 'balance_exhausted', message: `exhausted ${API_KEY}` } }), { status: 402 }),
  });
  assert.equal(reflected.isError, true);
  assert.ok(!JSON.stringify(reflected).includes(API_KEY));
  assert.ok(reflected.structuredContent.topup_guidance);
});

test('hypercore bulk job tools enforce exact 90-day boundary, C1 control chars, strict 2xx JSON, and traversal', async () => {
  const calls = [];
  const exact90d = 90 * 86_400_000;
  const createRes = await callLocalTool('hypercore_create_bulk_job', {
    stream: 'fills',
    start_time_ms: 1766620800000,
    end_time_ms: 1766620800000 + exact90d,
    coin: 'ETH',
    wallet: WALLET,
  }, {
    apiKey: API_KEY,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return makeResponse(JSON.stringify({ job_id: 'job_abc', status: 'queued' }));
    },
  });
  assert.equal(createRes.isError, false);
  assert.equal(calls[0].url, `${DATA_API_BASE}/hypercore/jobs`);
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    dataset: 'node_fills_by_block',
    format: 'parquet',
    start_time_ms: 1766620800000,
    end_time_ms: 1766620800000 + exact90d,
    coin: 'ETH',
    user: WALLET,
  });

  const getRes = await callLocalTool('hypercore_get_bulk_job', { job_id: 'job_abc' }, {
    apiKey: API_KEY,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return makeResponse(JSON.stringify({ job_id: 'job_abc', status: 'ready' }));
    },
  });
  assert.equal(getRes.isError, false);
  assert.equal(calls[1].url, `${DATA_API_BASE}/hypercore/jobs/job_abc`);
  assert.equal(calls[1].init.method, 'GET');

  for (const badBody of ['', '<html>ok</html>', '{"error":"failed"}', '{"status":"queued"}']) {
    const badCreate = await callLocalTool('hypercore_create_bulk_job', { start_time_ms: 1000, end_time_ms: 2000 }, {
      apiKey: API_KEY,
      fetchImpl: async () => makeResponse(badBody),
    });
    assert.equal(badCreate.isError, true, badBody);
    assert.equal(badCreate.structuredContent.error, 'invalid_upstream_response');

    const badGet = await callLocalTool('hypercore_get_bulk_job', { job_id: 'job_abc' }, {
      apiKey: API_KEY,
      fetchImpl: async () => makeResponse(badBody),
    });
    assert.equal(badGet.isError, true, badBody);
    assert.equal(badGet.structuredContent.error, 'invalid_upstream_response');
  }

  const noFetch = async () => { throw new Error('must not fetch'); };
  for (const badBulk of [
    { start_time_ms: 1000, end_time_ms: 1000 },
    { start_time_ms: 1000, end_time_ms: 1000 + exact90d + 1 },
    { start_time_ms: 1000, end_time_ms: 2000, coin: '币'.repeat(43) },
    { start_time_ms: 1000, end_time_ms: 2000, coin: 'BTC\u0085' },
    { start_time_ms: 1000, end_time_ms: 2000, wallet: 'bad' },
  ]) {
    const r = await callLocalTool('hypercore_create_bulk_job', badBulk, { apiKey: API_KEY, fetchImpl: noFetch });
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent.error, 'invalid_tool_arguments');
  }
  for (const badId of ['', '..', 'a/../../etc', 'a\\b']) {
    const r = await callLocalTool('hypercore_get_bulk_job', { job_id: badId }, { apiKey: API_KEY, fetchImpl: noFetch });
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent.error, 'invalid_tool_arguments');
  }
});
