import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import {
  LOCAL_TOOLS,
  LOCAL_TOOL_NAMES,
  FREE_KEY_URL_HOSTED,
  KEYLESS_HINT_LINE,
  DATA_API_BASE,
  requestJson,
  callLocalTool,
  appendKeylessHint,
  createLocalToolsPolicy,
} from '../src/local-tools.js';
import packageJson from '../package.json' with { type: 'json' };

const rpc = (id, result) => ({ jsonrpc: '2.0', id, result });
const addr = '0x000000000000000000000000000000000000dEaD';
const contract = '0x0000000000000000000000000000000000000001';
const init = { jsonrpc: '2.0', id: 'init', method: 'initialize', params: {
  protocolVersion: '2025-11-25', capabilities: { sampling: {}, roots: { listChanged: true } },
  clientInfo: { name: 'test-client', version: '1' },
} };
const initResult = { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: true } },
  serverInfo: { name: 'server', version: '1' }, instructions: 'hello' };

test('package version is 0.2.0', () => {
  assert.equal(packageJson.version, '0.2.0');
});

test('LOCAL_TOOLS exposes 10 local tools (3 on-chain memory, 3 billing, 4 hypercore) with strict schemas', () => {
  const names = LOCAL_TOOLS.map(t => t.name);
  assert.deepEqual(names.sort(), [
    'address_transactions',
    'address_transfers',
    'archive_call',
    'get_balance',
    'get_topup_invoice',
    'hypercore_create_bulk_job',
    'hypercore_freshness',
    'hypercore_get_bulk_job',
    'hypercore_replay',
    'wait_for_topup',
  ]);
  const requiredTools = new Set([
    'address_transactions',
    'address_transfers',
    'archive_call',
    'hypercore_create_bulk_job',
    'hypercore_get_bulk_job',
  ]);
  for (const tool of LOCAL_TOOLS) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    if (requiredTools.has(tool.name)) {
      assert.ok(Array.isArray(tool.inputSchema.required) && tool.inputSchema.required.length > 0);
    }
  }
  assert.equal(LOCAL_TOOL_NAMES.size, 10);
  const wait = LOCAL_TOOLS.find(tool => tool.name === 'wait_for_topup');
  assert.equal(wait.inputSchema.properties.min_deposit_id.maximum, Number.MAX_SAFE_INTEGER);
});

test('tool descriptions and schemas use English and omit deployment topology terms', () => {
  const haystack = JSON.stringify(LOCAL_TOOLS);
  assert.doesNotMatch(haystack, /self-hosted|proxied/i);
  assert.doesNotMatch(haystack, /\p{Script=Han}/u);
});

test('every local tool returns the ref=mcp-hosted free-key link when no key is configured', async () => {
  for (const name of LOCAL_TOOL_NAMES) {
    const r = await callLocalTool(name, {}, { apiKey: '', fetchImpl: async () => { throw new Error('should not be called'); } });
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent.error, 'api_key_required');
    assert.ok(r.content[0].text.includes(FREE_KEY_URL_HOSTED));
    assert.ok(r.content[0].text.includes('ref=mcp-hosted'));
  }
});

test('address_transactions: rejects invalid chain, address, window and unknown arguments', async () => {
  const ctx = { apiKey: 'k', fetchImpl: async () => { throw new Error('unreached'); } };
  const bad = [
    { chain: 'BAD-SLUG', address: addr, from_block: 1, to_block: 2 },
    { chain: 'base_mainnet', address: 'not-an-address', from_block: 1, to_block: 2 },
    { chain: 'base_mainnet', address: addr, from_block: 10, to_block: 5 },
    { chain: 'base_mainnet', address: addr, from_block: 1, to_block: 2, direction: 'nope' },
    { chain: 'base_mainnet', address: addr, from_block: 1, to_block: 2, extra: 1 },
  ];
  for (const args of bad) {
    const r = await callLocalTool('address_transactions', args, ctx);
    assert.equal(r.isError, true, `should be rejected: ${JSON.stringify(args)}`);
    assert.equal(r.structuredContent.error, 'invalid_tool_arguments');
  }
});

test('address_transactions: builds the expected URL and sends x-api-key', async () => {
  let seenUrl, seenHeaders;
  const ctx = {
    apiKey: 'test-key',
    fetchImpl: async (url, opts) => {
      seenUrl = url; seenHeaders = opts.headers;
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({ data: [], next_cursor: null, meta: { coverage: 'full' } }),
      };
    },
  };
  const r = await callLocalTool('address_transactions', {
    chain: 'base_mainnet', address: addr, from_block: 100, to_block: 200, direction: 'any', clamp: true, limit: 50,
  }, ctx);
  assert.equal(r.isError, false);
  assert.ok(seenUrl.startsWith(`${DATA_API_BASE}/data/base_mainnet/addresses/${addr}/transactions?`));
  assert.match(seenUrl, /from_block=100/);
  assert.match(seenUrl, /to_block=200/);
  assert.match(seenUrl, /direction=any/);
  assert.match(seenUrl, /clamp=true/);
  assert.match(seenUrl, /limit=50/);
  assert.equal(seenHeaders['x-api-key'], 'test-key');
  assert.equal(r.structuredContent.status, 200);
  assert.ok(r.structuredContent.body && Array.isArray(r.structuredContent.body.data));
});

test('address_transfers: standard is required and checked against the enum', async () => {
  const ctx = { apiKey: 'k', fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }) };
  const miss = await callLocalTool('address_transfers', { chain: 'bsc_mainnet', address: addr, from_block: 1, to_block: 2 }, ctx);
  assert.equal(miss.structuredContent.error, 'invalid_tool_arguments');
  const bad = await callLocalTool('address_transfers', { chain: 'bsc_mainnet', address: addr, from_block: 1, to_block: 2, standard: 'erc1155' }, ctx);
  assert.equal(bad.structuredContent.error, 'invalid_tool_arguments');
  const badToken = await callLocalTool('address_transfers', { chain: 'bsc_mainnet', address: addr, from_block: 1, to_block: 2, standard: 'erc20', token: 'not-addr' }, ctx);
  assert.equal(badToken.structuredContent.error, 'invalid_tool_arguments');
  let seenUrl;
  const ok = await callLocalTool('address_transfers', {
    chain: 'bsc_mainnet', address: addr, from_block: 1, to_block: 2, standard: 'erc20', direction: 'in', token: contract,
  }, { apiKey: 'k', fetchImpl: async url => { seenUrl = url; return { ok: true, status: 200, text: async () => '{}' }; } });
  assert.equal(ok.isError, false);
  assert.match(seenUrl, /standard=erc20/);
  assert.match(seenUrl, /direction=in/);
  assert.match(seenUrl, new RegExp(`token=${contract}`));
});

test('archive_call: validates arguments, normalizes decimal blocks to hex and posts eth_call', async () => {
  const ctx = { apiKey: 'k', fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }) };
  const bad = [
    { chain: 'x', to: addr, data: '0x', block: 1 }, // this chain is valid; replaced with an invalid one below
    { chain: 'base_mainnet', to: 'not-an-addr', data: '0x', block: 1 },
    { chain: 'base_mainnet', to: addr, data: 'no-0x', block: 1 },
    { chain: 'base_mainnet', to: addr, data: '0x', block: -1 },
    { chain: 'base_mainnet', to: addr, data: '0x', block: 'xyz' },
    { chain: 'base_mainnet', to: addr, data: '0x', block: 1, from: 'bad' },
    { chain: 'base_mainnet', to: addr, data: '0x', block: 1, value: 'bad' },
  ];
  // chain 'x' in the first case is valid, so replace it with an invalid one
  bad[0] = { chain: 'BAD', to: addr, data: '0x', block: 1 };
  for (const args of bad) {
    const r = await callLocalTool('archive_call', args, ctx);
    assert.equal(r.isError, true, `should be rejected: ${JSON.stringify(args)}`);
  }
  let seenUrl, seenMethod, seenBody;
  const ok = await callLocalTool('archive_call', {
    chain: 'base_mainnet', to: addr, data: '0x12345678', block: 42, from: contract, value: '0x0',
  }, {
    apiKey: 'k',
    fetchImpl: async (url, opts) => {
      seenUrl = url; seenMethod = opts.method; seenBody = JSON.parse(opts.body);
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0xabc' }),
      };
    },
  });
  assert.equal(ok.isError, false);
  assert.equal(seenMethod, 'POST');
  assert.equal(seenUrl, `${DATA_API_BASE}/base_mainnet`);
  assert.equal(seenBody.method, 'eth_call');
  assert.equal(seenBody.params[1], '0x2a', '42 is normalized to 0x2a');
  assert.equal(seenBody.params[0].to, addr);
  assert.equal(seenBody.params[0].from, contract);
  assert.equal(seenBody.params[0].value, '0x0');
  assert.equal(seenBody.params[0].data, '0x12345678');
});

test('archive_call: JSON-RPC errors are returned with isError=true and structured content', async () => {
  const r = await callLocalTool('archive_call', {
    chain: 'base_mainnet', to: addr, data: '0x', block: 'latest',
  }, {
    apiKey: 'k',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'revert' } }) }),
  });
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent.body.error.code, -32000);
});

test('requestJson: never follows redirects or exposes the key on cancellation failure', async () => {
  const apiKey = randomUUID();
  for (const response of [{ status: 302 }, { status: 307 }, { status: 0, type: 'opaqueredirect' }]) {
    const calls = [];
    let cancelled = false;
    await assert.rejects(requestJson(DATA_API_BASE, {
      apiKey,
      fetchImpl: async (url, opts) => {
        calls.push({ url, redirect: opts.redirect });
        return {
          ...response,
          headers: { location: 'https://example.invalid/redirect' },
          body: { async cancel() { cancelled = true; throw new Error(apiKey); } },
        };
      },
    }), { message: 'Unexpected HTTP redirect' });
    assert.deepEqual(calls, [{ url: DATA_API_BASE, redirect: 'manual' }]);
    assert.equal(cancelled, true);
  }
});

const sizeError = { message: 'Response body exceeds maximum allowed size' };

test('requestJson: rejects oversized Content-Length before acquiring a reader', async () => {
  let cancelled = false;
  await assert.rejects(requestJson(DATA_API_BASE, {
    maxResponseBytes: 4,
    fetchImpl: async () => ({
      headers: { 'Content-Length': '5' },
      body: {
        getReader() { assert.fail('unexpected stream read'); },
        cancel() { cancelled = true; },
      },
    }),
  }), sizeError);
  assert.equal(cancelled, true);
});

test('requestJson: cancels on the first chunk over the limit even with a short Content-Length', async () => {
  let pulls = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      if (++pulls > 2) return controller.close();
      controller.enqueue(Buffer.from('12'));
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  await assert.rejects(requestJson(DATA_API_BASE, {
    maxResponseBytes: 3,
    fetchImpl: async () => new Response(stream, { headers: { 'Content-Length': '1' } }),
  }), sizeError);
  assert.equal(pulls, 2);
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
});

test('requestJson: decodes split UTF-8 at the exact byte limit', async () => {
  const bytes = Buffer.from('"\u20ac"');
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 2));
      controller.enqueue(bytes.subarray(2));
      controller.close();
    },
  });
  const result = await requestJson(DATA_API_BASE, {
    maxResponseBytes: bytes.length,
    fetchImpl: async () => new Response(stream, { headers: { 'Content-Length': String(bytes.length) } }),
  });
  assert.equal(result.body, '\u20ac');
});

test('requestJson: ignores conflicting length with Transfer-Encoding and counts UTF-8 bytes for text doubles', async () => {
  const fetchImpl = async () => ({
    headers: { 'Transfer-Encoding': 'chunked', 'Content-Length': '100' },
    text: async () => '"\u20ac"',
  });
  const result = await requestJson(DATA_API_BASE, { fetchImpl, maxResponseBytes: 5 });
  assert.equal(result.body, '\u20ac');
  await assert.rejects(requestJson(DATA_API_BASE, { fetchImpl, maxResponseBytes: 4 }), sizeError);
});

test('callLocalTool: redirect and size errors return safe failures for local and billing tools', async () => {
  const apiKey = randomUUID();
  for (const [name, args, init] of [
    ['archive_call', { chain: 'base_mainnet', to: addr, data: '0x', block: 1 }, { status: 307 }],
    ['get_balance', {}, { headers: { 'Content-Length': String(16 * 1024 * 1024 + 1) } }],
  ]) {
    const result = await callLocalTool(name, args, { apiKey, fetchImpl: async () => new Response(apiKey, init) });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error, 'request_failed');
    assert.ok(!JSON.stringify(result).includes(apiKey));
  }
});

test('callLocalTool: a timeout aborts the request and returns request_failed', async () => {
  const r = await callLocalTool('address_transactions', {
    chain: 'base_mainnet', address: addr, from_block: 1, to_block: 2,
  }, {
    apiKey: 'k',
    timeoutMs: 20,
    fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }),
  });
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent.error, 'request_failed');
  assert.match(r.content[0].text, /timed out/);
});

test('callLocalTool: even a single-character key is redacted after argument validation and JSON decoding', async () => {
  const invalid = await callLocalTool('get_balance', { 'bad~argument': true }, { apiKey: '~' });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.structuredContent.message, 'unsupported argument: bad[REDACTED]argument');
  assert.ok(!JSON.stringify(invalid).includes('~'));
  const result = await callLocalTool('address_transactions', {
    chain: 'base_mainnet', address: addr, from_block: 1, to_block: 2,
  }, {
    apiKey: '~',
    fetchImpl: async () => new Response('{"data":[{"note":"reflected \\u007e"}]}'),
  });
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.body.data[0].note, 'reflected [REDACTED]');
  assert.ok(!JSON.stringify(result).includes('~'));
  const collision = await callLocalTool('get_balance', {}, {
    apiKey: 'x', fetchImpl: async () => Response.json({ error: { message: 'x' } }, { status: 401 }),
  });
  assert.equal(collision.content[0].type, 'text');
  assert.equal(collision.structuredContent.body.error.message, '[REDACTED]');
  assert.doesNotMatch(collision.content[0].text, /x/);
});

test('archive_call: payment errors retain safe diagnostics and omit unexpected fields', async () => {
  const result = await callLocalTool('archive_call', { chain: 'base_mainnet', to: addr, data: '0x', block: 1 }, {
    apiKey: 'Q!7',
    fetchImpl: async () => Response.json({
      error: { code: -32020, message: 'denied Q!7', data: { reason: 'balance_exhausted', debug: 'private-info' } },
      other: 'private-data',
    }),
  });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.body.error.message, 'denied [REDACTED]');
  assert.equal(result.structuredContent.topup_guidance.reason, 'balance_exhausted');
  assert.doesNotMatch(JSON.stringify(result), /private-|Q!7/);
});

test('appendKeylessHint: adds the hint once to successful results and never to errors', () => {
  const ok = { content: [{ type: 'text', text: 'hello' }] };
  const r1 = appendKeylessHint(ok);
  assert.equal(r1.content.length, 2);
  assert.equal(r1.content[1].text, KEYLESS_HINT_LINE);
  const r2 = appendKeylessHint(r1);
  assert.equal(r2.content.length, 2, 'the hint is not added twice');
  const err = { isError: true, content: [{ type: 'text', text: 'oops' }] };
  const r3 = appendKeylessHint(err);
  assert.equal(r3.content.length, 1, 'errors get no hint');
});

test('createLocalToolsPolicy: merges local tools into tools/list without duplicates', () => {
  const policy = createLocalToolsPolicy({ apiKey: '', fetchImpl: async () => { throw new Error(); }, local: () => {}, remote: () => {} });
  const listReq = { jsonrpc: '2.0', id: 'list', method: 'tools/list' };
  policy.toServer(listReq);
  const listRes = { jsonrpc: '2.0', id: 'list', result: { tools: [{ name: 'rpc_call' }, { name: 'address_transactions' }] } };
  const merged = policy.toClient(listRes);
  const names = merged.result.tools.map(t => t.name);
  assert.ok(names.includes('rpc_call'));
  assert.ok(names.includes('address_transactions'));
  assert.ok(names.includes('address_transfers'));
  assert.ok(names.includes('archive_call'));
  assert.ok(names.includes('get_balance'));
  assert.ok(names.includes('get_topup_invoice'));
  assert.ok(names.includes('wait_for_topup'));
  assert.equal(new Set(names).size, names.length, 'no duplicate tools');
  assert.equal(policy.pendingSize(), 0, 'pending entries are cleaned up');
});

test('createLocalToolsPolicy: answers local tools/call in place without forwarding', async () => {
  const locals = [];
  const policy = createLocalToolsPolicy({
    apiKey: 'k',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: [] }) }),
    local: m => locals.push(m),
    remote: () => assert.fail('remote must not be called'),
  });
  const call = { jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'address_transactions', arguments: {
    chain: 'base_mainnet', address: addr, from_block: 1, to_block: 2,
  } } };
  const forwarded = policy.toServer(call);
  assert.equal(forwarded, null, 'not forwarded to the remote server');
  for (let i = 0; i < 50 && locals.length === 0; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(locals.length, 1);
  assert.equal(locals[0].id, 42);
  assert.equal(locals[0].result.isError, false);
});

test('createLocalToolsPolicy: adds the hint to successful remote results without a key', () => {
  const policy = createLocalToolsPolicy({ apiKey: '', fetchImpl: async () => { throw new Error(); }, local: () => {}, remote: () => {} });
  const call = { jsonrpc: '2.0', id: 'c', method: 'tools/call', params: { name: 'rpc_call', arguments: {} } };
  assert.strictEqual(policy.toServer(call), call);
  const resp = { jsonrpc: '2.0', id: 'c', result: { content: [{ type: 'text', text: 'ok' }] } };
  const out = policy.toClient(resp);
  const texts = out.result.content.map(c => c.text);
  assert.ok(texts.some(t => t.includes(FREE_KEY_URL_HOSTED)));
  assert.equal(policy.pendingSize(), 0);
});

test('createLocalToolsPolicy: adds no hint to remote results with a key', () => {
  const policy = createLocalToolsPolicy({ apiKey: 'k', fetchImpl: async () => { throw new Error(); }, local: () => {}, remote: () => {} });
  const call = { jsonrpc: '2.0', id: 'c2', method: 'tools/call', params: { name: 'rpc_call' } };
  policy.toServer(call);
  const resp = { jsonrpc: '2.0', id: 'c2', result: { content: [{ type: 'text', text: 'ok' }] } };
  const out = policy.toClient(resp);
  assert.equal(out.result.content.length, 1, 'no hint with a key');
});

function remoteReply(response, apiKey = 'Q!7') {
  const policy = createLocalToolsPolicy({ apiKey });
  const id = 'remote-call';
  policy.toServer({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'rpc_call' } });
  const out = policy.toClient({ jsonrpc: '2.0', id, ...response });
  assert.equal(out.id, id);
  assert.equal(policy.pendingSize(), 0);
  return out;
}

test('createLocalToolsPolicy: redacts remote MCP content, nested data and JSON-RPC errors', () => {
  for (const apiKey of ['~', 'Q!7', 'example-test-key']) {
    const message = `rejected ${apiKey} and ${apiKey}`;
    const result = { isError: true, content: [{ type: 'text', text: message }], structuredContent: { issues: [{ message }] } };
    const error = { code: -32602, message, data: { nested: [message] } };
    for (const response of [{ result }, { error }]) {
      const out = remoteReply(response, apiKey);
      assert.ok(!JSON.stringify(out).includes(apiKey));
      assert.match(JSON.stringify(out), /rejected \[REDACTED\] and \[REDACTED\]/);
      assert.ok(JSON.stringify(response).includes(apiKey), 'the remote input stays intact');
    }
    const policy = createLocalToolsPolicy({ apiKey });
    const untracked = policy.toClient({ jsonrpc: '2.0', id: 9, error });
    assert.ok(!JSON.stringify(untracked).includes(apiKey));
  }
});

test('createLocalToolsPolicy: plain HTTP 402 text on a remote error gets recovery instructions', () => {
  const { result } = remoteReply({ result: { isError: true, content: [{ type: 'text', text: 'HTTP 402' }] } });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, 'HTTP 402');
  assert.match(result.content[1].text, /get_topup_invoice/);
  assert.deepEqual(result.structuredContent.topup_guidance.recommended_tools, ['get_topup_invoice', 'wait_for_topup']);
  for (const [isError, text] of [[false, 'HTTP 402'], [true, 'HTTP 4020'], [true, 'execution reverted: insufficient balance']]) {
    const other = remoteReply({ result: { isError, content: [{ type: 'text', text }] } });
    assert.equal(other.result.structuredContent?.topup_guidance, undefined);
  }
});

test('createLocalToolsPolicy: structured remote billing errors are projected onto safe fields', () => {
  const body = { error: { code: -32020, message: 'denied Q!7', extra: 'private-inner' }, trace: 'private-trace' };
  const { result } = remoteReply({ result: {
    isError: true,
    content: [
      { type: 'text', text: 'denied Q!7', secret: 'private-block' },
      { type: 'text', text: `HTTP 402: ${JSON.stringify(body)}` },
    ],
    structuredContent: { status: 402, debug: 'private-outer', body },
  } });
  assert.equal(result.content[0].text, 'denied [REDACTED]');
  assert.equal(result.structuredContent.body.error.code, -32020);
  assert.match(result.content[1].text, /denied \[REDACTED\]/);
  assert.match(result.content.at(-1).text, /wait_for_topup/);
  assert.doesNotMatch(JSON.stringify(result), /Q!7|private-/);
});

test('createLocalToolsPolicy: JSON-RPC balance errors keep their code and receive redacted recovery guidance', () => {
  for (const error of [
    { code: -32020, message: 'no credit Q!7', data: { debug: 'private-data' } },
    { code: -32000, message: 'denied Q!7', data: { reason: 'balance_exhausted', debug: 'private-data' } },
    { code: -32000, message: 'HTTP 402' },
  ]) {
    const out = remoteReply({ error });
    assert.equal(out.error.code, error.code);
    assert.equal(out.result, undefined);
    assert.match(out.error.message, /get_topup_invoice/);
    assert.deepEqual(out.error.data.topup_guidance.recommended_tools, ['get_topup_invoice', 'wait_for_topup']);
    assert.doesNotMatch(JSON.stringify(out), /Q!7|private-data/);
  }
  const error = { code: 3, message: 'execution reverted: insufficient balance' };
  assert.deepEqual(remoteReply({ error }).error, error);
});

// --- init --dry-run end to end ---

test('init --dry-run prints the plan for JSON and TOML clients without writing files', { timeout: 10000 }, async t => {
  const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const proc = spawn(process.execPath, [cliPath, 'init', '--client', 'cursor,codex', '--dry-run'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOME: process.env.HOME, BLOCKVECTRA_API_KEY: '' },
  });
  t.after(() => { if (proc.exitCode === null) proc.kill('SIGKILL'); });
  let stdout = '', stderr = '';
  proc.stdout.on('data', d => { stdout += d; });
  proc.stderr.on('data', d => { stderr += d; });
  assert.equal((await once(proc, 'exit'))[0], 0);
  assert.equal(stderr, '');
  assert.match(stdout, /\[dry-run\]/);
});

// --- Bridge end to end: tools/list merge, local tool replies and the keyless hint ---

function spawnBridge(t, env = {}) {
  const proc = spawn(process.execPath, [fileURLToPath(new URL('./entry.js', import.meta.url))], {
    env: { ...process.env, BLOCKVECTRA_API_KEY: '', ...env }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { if (proc.exitCode === null) proc.kill('SIGKILL'); });
  let stderr = '', pending = '', messages = [];
  proc.stderr.on('data', d => { stderr += d; });
  proc.stdout.on('data', d => {
    pending += d;
    let end;
    while ((end = pending.indexOf('\n')) >= 0) {
      messages.push(JSON.parse(pending.slice(0, end)));
      pending = pending.slice(end + 1);
      proc.emit('message-ready');
    }
  });
  return {
    proc,
    stderr: () => stderr,
    exited: once(proc, 'exit'),
    send: m => proc.stdin.write(JSON.stringify(m) + '\n'),
    read: async () => {
      while (!messages.length) await once(proc, 'message-ready');
      return messages.shift();
    },
  };
}

test('bridge: merges local tools into tools/list and never sends local tools/call to the remote server', { timeout: 12000 }, async t => {
  const hits = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'text/event-stream' }); return; }
    let body = '';
    for await (const d of req) body += d;
    const m = JSON.parse(body);
    hits.push(m);
    if (!('id' in m)) { res.writeHead(202); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (m.method === 'initialize') res.end(JSON.stringify(rpc(m.id, initResult)));
    else if (m.method === 'tools/list') res.end(JSON.stringify(rpc(m.id, { tools: [{ name: 'rpc_call' }] })));
    else res.end(JSON.stringify(rpc(m.id, { content: [{ type: 'text', text: 'remote' }] })));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const c = spawnBridge(t, { TEST_ENDPOINT: `http://127.0.0.1:${server.address().port}/mcp`, BLOCKVECTRA_API_KEY: 'k' });
  c.send(init);
  await c.read();
  c.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  c.send({ jsonrpc: '2.0', id: 'ls', method: 'tools/list' });
  const list = await c.read();
  const names = list.result.tools.map(t => t.name);
  assert.ok(names.includes('rpc_call'));
  assert.ok(names.includes('address_transactions'));
  assert.ok(names.includes('address_transfers'));
  assert.ok(names.includes('archive_call'));

  const before = hits.length;
  c.send({ jsonrpc: '2.0', id: 'bad', method: 'tools/call', params: { name: 'address_transactions', arguments: { chain: 'BAD', address: 'bad', from_block: 1, to_block: 2 } } });
  const badResp = await c.read();
  assert.equal(badResp.result.isError, true);
  assert.equal(badResp.result.structuredContent.error, 'invalid_tool_arguments');
  assert.equal(hits.length, before, 'local tools never reach the remote server');

  c.proc.stdin.end();
  assert.equal((await c.exited)[0], 0);
  assert.equal(c.stderr(), '');
});

test('bridge: adds the mcp-hosted hint to successful remote tools/call results without a key', { timeout: 10000 }, async t => {
  const secret = `test-${randomUUID()}`;
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'text/event-stream' }); return; }
    let body = '';
    for await (const d of req) body += d;
    const m = JSON.parse(body);
    if (!('id' in m)) { res.writeHead(202); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (m.method === 'initialize') res.end(JSON.stringify(rpc(m.id, initResult)));
    else if (m.method === 'tools/list') res.end(JSON.stringify(rpc(m.id, { tools: [{ name: 'read_doc' }] })));
    else res.end(JSON.stringify(rpc(m.id, { content: [{ type: 'text', text: 'doc body' }] })));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const c = spawnBridge(t, { TEST_ENDPOINT: `http://127.0.0.1:${server.address().port}/mcp`, BLOCKVECTRA_API_KEY: '' });
  c.send(init);
  await c.read();
  c.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  c.send({ jsonrpc: '2.0', id: 'call', method: 'tools/call', params: { name: 'read_doc', arguments: { path: 'x' } } });
  const r = await c.read();
  const texts = r.result.content.map(x => x.text);
  assert.ok(texts.some(t => t.includes(FREE_KEY_URL_HOSTED)), 'the mcp-hosted link is added');
  assert.ok(!JSON.stringify(r).includes(secret));
  c.proc.stdin.end();
  assert.equal((await c.exited)[0], 0);
  assert.equal(c.stderr(), '');
});
