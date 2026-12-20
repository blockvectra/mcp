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
  CONSOLE_BILLING_URL,
  X402_PURCHASE_ENDPOINT,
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

test('版本号已同步升级至 0.2.0', () => {
  assert.equal(packageJson.version, '0.2.0');
});

test('LOCAL_TOOLS 曝露 6 个本地工具（3 个链上记忆 + 3 个账单代付）且各自含有严格 schema', () => {
  const names = LOCAL_TOOLS.map(t => t.name);
  assert.deepEqual(names.sort(), [
    'address_transactions',
    'address_transfers',
    'archive_call',
    'get_balance',
    'get_topup_invoice',
    'wait_for_topup',
  ]);
  const requiredTools = new Set(['address_transactions', 'address_transfers', 'archive_call']);
  for (const tool of LOCAL_TOOLS) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
    if (requiredTools.has(tool.name)) {
      assert.ok(Array.isArray(tool.inputSchema.required) && tool.inputSchema.required.length > 0);
    }
  }
  assert.equal(LOCAL_TOOL_NAMES.size, 6);
});

test('工具描述与 schema 不包含「自建 / 代理 / Self-Hosted」等拓扑词', () => {
  const forbidden = ['Self-Hosted', 'self-hosted', '自建', 'Proxied', 'proxied', '代理'];
  const haystack = JSON.stringify(LOCAL_TOOLS);
  for (const word of forbidden) {
    assert.ok(!haystack.includes(word), `禁用词出现：${word}`);
  }
});

test('无 Key 调用任一本地工具都返回 ref=mcp-hosted 免卡深链提示', async () => {
  for (const name of LOCAL_TOOL_NAMES) {
    const r = await callLocalTool(name, {}, { apiKey: '', fetchImpl: async () => { throw new Error('should not be called'); } });
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent.error, 'api_key_required');
    assert.ok(r.content[0].text.includes(FREE_KEY_URL_HOSTED));
    assert.ok(r.content[0].text.includes('ref=mcp-hosted'));
  }
});

test('address_transactions：参数校验拒绝无效 chain/address/窗口/未知字段', async () => {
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
    assert.equal(r.isError, true, `应当拒绝：${JSON.stringify(args)}`);
    assert.equal(r.structuredContent.error, 'invalid_tool_arguments');
  }
});

test('address_transactions：参数合法时拼出正确 URL 并带 x-api-key', async () => {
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

test('address_transfers：standard 必填且按 enum 校验', async () => {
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

test('archive_call：参数校验与十进制 → hex 块号归一，命中 eth_call POST', async () => {
  const ctx = { apiKey: 'k', fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }) };
  const bad = [
    { chain: 'x', to: addr, data: '0x', block: 1 }, // 更正：chain 其实合法，这里构造非法用例
    { chain: 'base_mainnet', to: 'not-an-addr', data: '0x', block: 1 },
    { chain: 'base_mainnet', to: addr, data: 'no-0x', block: 1 },
    { chain: 'base_mainnet', to: addr, data: '0x', block: -1 },
    { chain: 'base_mainnet', to: addr, data: '0x', block: 'xyz' },
    { chain: 'base_mainnet', to: addr, data: '0x', block: 1, from: 'bad' },
    { chain: 'base_mainnet', to: addr, data: '0x', block: 1, value: 'bad' },
  ];
  // 第一个用例的 chain 'x' 合法，手工替换为真正非法 chain
  bad[0] = { chain: 'BAD', to: addr, data: '0x', block: 1 };
  for (const args of bad) {
    const r = await callLocalTool('archive_call', args, ctx);
    assert.equal(r.isError, true, `应当拒绝：${JSON.stringify(args)}`);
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
  assert.equal(seenBody.params[1], '0x2a', '42 应被归一为 0x2a');
  assert.equal(seenBody.params[0].to, addr);
  assert.equal(seenBody.params[0].from, contract);
  assert.equal(seenBody.params[0].value, '0x0');
  assert.equal(seenBody.params[0].data, '0x12345678');
});

test('archive_call：JSON-RPC 错误也以 isError=true 回传且保留结构化信息', async () => {
  const r = await callLocalTool('archive_call', {
    chain: 'base_mainnet', to: addr, data: '0x', block: 'latest',
  }, {
    apiKey: 'k',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'revert' } }) }),
  });
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent.body.error.code, -32000);
});

test('callLocalTool：超时触发 AbortController 并返回 request_failed', async () => {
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
  assert.match(r.content[0].text, /超时/);
});

test('appendKeylessHint：成功响应追加 1 次提示，isError 不追加，重复不叠加', () => {
  const ok = { content: [{ type: 'text', text: 'hello' }] };
  const r1 = appendKeylessHint(ok);
  assert.equal(r1.content.length, 2);
  assert.equal(r1.content[1].text, KEYLESS_HINT_LINE);
  const r2 = appendKeylessHint(r1);
  assert.equal(r2.content.length, 2, '已含提示时不重复追加');
  const err = { isError: true, content: [{ type: 'text', text: 'oops' }] };
  const r3 = appendKeylessHint(err);
  assert.equal(r3.content.length, 1, 'isError 不应追加');
});

test('createLocalToolsPolicy：tools/list 响应合并 3 个本地工具，去重', () => {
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
  assert.equal(new Set(names).size, names.length, '不得重复合并');
  assert.equal(policy.pendingSize(), 0, 'pending 清理');
});

test('createLocalToolsPolicy：本地工具 tools/call 命中时就地回复，不转发远端', async () => {
  const locals = [];
  const policy = createLocalToolsPolicy({
    apiKey: 'k',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: [] }) }),
    local: m => locals.push(m),
    remote: () => assert.fail('remote 不该被调用'),
  });
  const call = { jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'address_transactions', arguments: {
    chain: 'base_mainnet', address: addr, from_block: 1, to_block: 2,
  } } };
  const forwarded = policy.toServer(call);
  assert.equal(forwarded, null, '不得转发到远端');
  for (let i = 0; i < 50 && locals.length === 0; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(locals.length, 1);
  assert.equal(locals[0].id, 42);
  assert.equal(locals[0].result.isError, false);
});

test('createLocalToolsPolicy：无 Key 下非本地 tools/call 成功结果追加提示', () => {
  const policy = createLocalToolsPolicy({ apiKey: '', fetchImpl: async () => { throw new Error(); }, local: () => {}, remote: () => {} });
  const call = { jsonrpc: '2.0', id: 'c', method: 'tools/call', params: { name: 'rpc_call', arguments: {} } };
  assert.strictEqual(policy.toServer(call), call);
  const resp = { jsonrpc: '2.0', id: 'c', result: { content: [{ type: 'text', text: 'ok' }] } };
  const out = policy.toClient(resp);
  const texts = out.result.content.map(c => c.text);
  assert.ok(texts.some(t => t.includes(FREE_KEY_URL_HOSTED)));
  assert.equal(policy.pendingSize(), 0);
});

test('createLocalToolsPolicy：有 Key 下非本地响应不追加提示', () => {
  const policy = createLocalToolsPolicy({ apiKey: 'k', fetchImpl: async () => { throw new Error(); }, local: () => {}, remote: () => {} });
  const call = { jsonrpc: '2.0', id: 'c2', method: 'tools/call', params: { name: 'rpc_call' } };
  policy.toServer(call);
  const resp = { jsonrpc: '2.0', id: 'c2', result: { content: [{ type: 'text', text: 'ok' }] } };
  const out = policy.toClient(resp);
  assert.equal(out.result.content.length, 1, '有 Key 时不应追加');
});

// --- init --dry-run 端到端 ---

test('init --dry-run 通过 CLI 子命令在 JSON 与 TOML 客户端上输出计划且不写文件', { timeout: 10000 }, async t => {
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

// --- 桥接端到端：tools/list 合并 + 本地工具就地回复 + 无 Key 追加提示 ---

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

test('桥接：tools/list 自动合并 3 个本地工具；tools/call 本地工具直调不打到远端', { timeout: 12000 }, async t => {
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
  assert.equal(hits.length, before, '本地工具不得打到远端');

  c.proc.stdin.end();
  assert.equal((await c.exited)[0], 0);
  assert.equal(c.stderr(), '');
});

test('桥接：无 Key 时远端 tools/call 成功响应尾部追加 1 行 mcp-hosted 提示', { timeout: 10000 }, async t => {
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
  assert.ok(texts.some(t => t.includes(FREE_KEY_URL_HOSTED)), '应追加 mcp-hosted 深链');
  assert.ok(!JSON.stringify(r).includes(secret));
  c.proc.stdin.end();
  assert.equal((await c.exited)[0], 0);
  assert.equal(c.stderr(), '');
});

// --- 账单代付闭环工具与 402 引导 ---

test('get_balance：调用 GET /v1/account 并精确换算 USD 与预估可用时长', async () => {
  let seenUrl, seenHeaders;
  const r = await callLocalTool('get_balance', { estimated_cu_per_hour: 5_000_000 }, {
    apiKey: 'k-bal',
    fetchImpl: async (url, opts) => {
      seenUrl = url;
      seenHeaders = opts.headers;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          key_id: 'key_123',
          plan: 'free',
          balance_units: 30_000,
          balance_cu: 30_000_000,
          balance_as_of_age_ms: 120,
          key: { cu_per_sec: 100, burst_cu: 200, cu_cap: null, cu_cap_remaining: null, expires_at: null },
        }),
      };
    },
  });
  assert.equal(r.isError, false);
  assert.equal(seenUrl, `${DATA_API_BASE}/account`);
  assert.equal(seenHeaders['x-api-key'], 'k-bal');
  assert.equal(r.structuredContent.body.balance_usd, '3.0000');
  assert.equal(r.structuredContent.body.estimated_hours_remaining, 6);
  assert.equal(r.structuredContent.body.exhausted, false);
  assert.equal(r.structuredContent.body.next_action, null);
});

test('get_balance：余额耗尽时标记 exhausted=true 并指引调用 get_topup_invoice', async () => {
  const r = await callLocalTool('get_balance', {}, {
    apiKey: 'k-zero',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        key_id: 'key_zero',
        plan: 'free',
        balance_units: 0,
        balance_cu: 0,
        balance_as_of_age_ms: 50,
        key: { cu_per_sec: 100, burst_cu: 200, cu_cap: null, cu_cap_remaining: null, expires_at: null },
      }),
    }),
  });
  assert.equal(r.isError, false);
  assert.equal(r.structuredContent.body.exhausted, true);
  assert.equal(r.structuredContent.body.next_action, 'call_get_topup_invoice');
  assert.match(r.content[0].text, /get_topup_invoice/);
});

test('get_topup_invoice：返回权威收款地址、合约、wait_args.min_deposit_id 与人类交接文案（不拼接未验签 addr 链接）', async () => {
  const seenUrls = [];
  const r = await callLocalTool('get_topup_invoice', { chain: 'base_mainnet', token: 'USDC', amount_usd: '5' }, {
    apiKey: 'k-inv',
    fetchImpl: async (url) => {
      seenUrls.push(url);
      if (url.includes('/topup/deposit-address')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            address: addr,
            min_deposit_usd: '0.010000',
            deposits_url: `${DATA_API_BASE}/topup/deposits`,
            networks: [
              {
                chain: 'base_mainnet',
                chain_id: 8453,
                name: 'Base',
                typical_credit_seconds: 30,
                explorer_tx_url: 'https://basescan.org/tx/{tx_hash}',
                tokens: [{ symbol: 'USDC', contract, decimals: 6, min_amount_raw: '10000' }],
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ items: [{ deposit_id: 41, status: 'credited' }], next_before: null }),
      };
    },
  });
  assert.equal(r.isError, false);
  assert.ok(seenUrls.includes(`${DATA_API_BASE}/topup/deposit-address`));
  const body = r.structuredContent.body;
  assert.equal(body.address, addr);
  assert.equal(body.console_billing_url, CONSOLE_BILLING_URL);
  assert.equal(body.wait_args.min_deposit_id, 41);
  assert.equal(body.recommended.min_amount_raw, '10000');
  assert.equal(body.recommended.contract, contract);
  assert.equal(body.x402_endpoint, X402_PURCHASE_ENDPOINT);
  assert.ok(!body.handoff_message.includes('/pay/?addr='));
  assert.ok(body.handoff_message.includes(addr));
  assert.ok(body.handoff_message.includes(contract));
});

test('get_topup_invoice：拒绝非法 chain / amount_usd / token 或低于服务端 min_deposit_usd', async () => {
  const ctx = { apiKey: 'k', fetchImpl: async () => { throw new Error('unreached'); } };
  for (const bad of [
    { chain: 'BAD-CHAIN' },
    { token: 'DAI' },
    { amount_usd: '0' },
    { amount_usd: '-5' },
    { amount_usd: 'abc' },
  ]) {
    const r = await callLocalTool('get_topup_invoice', bad, ctx);
    assert.equal(r.isError, true);
    assert.equal(r.structuredContent.error, 'invalid_tool_arguments');
  }
  const belowMin = await callLocalTool('get_topup_invoice', { amount_usd: '0.005' }, {
    apiKey: 'k',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ address: addr, min_deposit_usd: '1.000000', networks: [] }),
    }),
  });
  assert.equal(belowMin.isError, true);
  assert.equal(belowMin.structuredContent.error, 'invalid_tool_arguments');
});

test('wait_for_topup：携带 min_deposit_id 可立即捕获先到账充值；瞬时 503 自动重试', async () => {
  let calls = 0;
  let now = 3_000_000;
  const r = await callLocalTool('wait_for_topup', { min_deposit_id: 41, timeout_seconds: 20, poll_interval_seconds: 2 }, {
    apiKey: 'k-race',
    nowImpl: () => now,
    sleepImpl: async (ms) => { now += ms; },
    fetchImpl: async (url) => {
      if (url.includes('/topup/deposits')) {
        calls += 1;
        if (calls === 1) {
          return { ok: false, status: 503, text: async () => JSON.stringify({ error: { code: 'unavailable' } }) };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            items: [{ deposit_id: 42, status: 'credited', amount: '5.000000' }],
            next_before: null,
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ key_id: 'k1', plan: 'paid', balance_units: 50_000, balance_cu: 50_000_000 }),
      };
    },
  });
  assert.equal(r.isError, false);
  assert.equal(calls, 2);
  assert.equal(r.structuredContent.body.credited, true);
  assert.equal(r.structuredContent.body.deposit.deposit_id, 42);
});

test('402 误伤防护：合约 execution reverted: Insufficient balance 绝不附加充值引导', async () => {
  const rev = await callLocalTool('archive_call', {
    chain: 'base_mainnet', to: addr, data: '0x', block: 'latest',
  }, {
    apiKey: 'k-rev',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        error: { code: 3, message: 'execution reverted: ERC20: Insufficient balance' },
      }),
    }),
  });
  assert.equal(rev.isError, true);
  assert.equal(rev.structuredContent.topup_guidance, undefined);
  assert.ok(!rev.content.some(c => c.text.includes('get_topup_invoice')));
});

test('wait_for_topup：轮询从 processing 到 credited 并返回最新余额', async () => {
  const txHash = '0x' + 'a'.repeat(64);
  let depCalls = 0;
  let now = 1_000_000;
  const r = await callLocalTool('wait_for_topup', { tx_hash: txHash, timeout_seconds: 30, poll_interval_seconds: 2 }, {
    apiKey: 'k-wait',
    nowImpl: () => now,
    sleepImpl: async (ms) => { now += ms; },
    fetchImpl: async (url) => {
      if (url.includes('/topup/deposits')) {
        depCalls += 1;
        const status = depCalls === 1 ? 'processing' : 'credited';
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            items: [{ deposit_id: 99, tx_hash: txHash, status, amount: '5.000000', credited_units: 50_000, credited_cu: 50_000_000 }],
            next_before: null,
          }),
        };
      }
      if (url.includes('/account')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ key_id: 'k1', plan: 'paid', balance_units: 50_000, balance_cu: 50_000_000 }),
        };
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });
  assert.equal(r.isError, false);
  assert.equal(depCalls, 2);
  assert.equal(r.structuredContent.body.credited, true);
  assert.equal(r.structuredContent.body.balance_usd, '5.0000');
});

test('wait_for_topup：not_credited 立即中止并报错；超时返回 timed_out=true', async () => {
  const txHash = '0x' + 'b'.repeat(64);
  const rej = await callLocalTool('wait_for_topup', { tx_hash: txHash, timeout_seconds: 10 }, {
    apiKey: 'k-rej',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        items: [{ deposit_id: 100, tx_hash: txHash, status: 'not_credited', reason: 'below_minimum' }],
        next_before: null,
      }),
    }),
  });
  assert.equal(rej.isError, true);
  assert.equal(rej.structuredContent.body.status, 'not_credited');
  assert.equal(rej.structuredContent.body.reason, 'below_minimum');

  let now = 2_000_000;
  const timed = await callLocalTool('wait_for_topup', { min_deposit_id: 50, timeout_seconds: 4, poll_interval_seconds: 2 }, {
    apiKey: 'k-to',
    nowImpl: () => now,
    sleepImpl: async (ms) => { now += ms; },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ items: [], next_before: null }),
    }),
  });
  assert.equal(timed.isError, false);
  assert.equal(timed.structuredContent.body.credited, false);
  assert.equal(timed.structuredContent.body.timed_out, true);
});

test('402 exhausted 引导：本地工具 402 与远端工具 402 均自动附加 get_topup_invoice + x402 指引', async () => {
  const local402 = await callLocalTool('address_transactions', {
    chain: 'base_mainnet', address: addr, from_block: 1, to_block: 2,
  }, {
    apiKey: 'k-402',
    fetchImpl: async () => ({
      ok: false,
      status: 402,
      text: async () => JSON.stringify({ error: { code: -32020, message: 'insufficient balance', data: { reason: 'balance_exhausted' } } }),
    }),
  });
  assert.equal(local402.isError, true);
  assert.ok(local402.structuredContent.topup_guidance);
  assert.deepEqual(local402.structuredContent.topup_guidance.recommended_tools, ['get_topup_invoice', 'wait_for_topup']);
  assert.equal(local402.structuredContent.topup_guidance.x402_endpoint, X402_PURCHASE_ENDPOINT);
  assert.ok(local402.content.some(c => c.text.includes('get_topup_invoice') && c.text.includes('x402')));

  const policy = createLocalToolsPolicy({ apiKey: 'k-402', fetchImpl: async () => { throw new Error(); }, local: () => {}, remote: () => {} });
  policy.toServer({ jsonrpc: '2.0', id: 'r402', method: 'tools/call', params: { name: 'rpc_call', arguments: {} } });
  const out = policy.toClient({
    jsonrpc: '2.0',
    id: 'r402',
    result: { isError: true, content: [{ type: 'text', text: 'HTTP 402: balance_exhausted (-32020)' }] },
  });
  assert.ok(out.result.structuredContent.topup_guidance);
  assert.ok(out.result.content.some(c => c.text.includes('get_topup_invoice')));
  assert.ok(out.result.content.some(c => c.text.includes(X402_PURCHASE_ENDPOINT)));
});
