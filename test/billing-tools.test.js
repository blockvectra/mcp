import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONSOLE_BILLING_URL,
  DATA_API_BASE,
  X402_PURCHASE_ENDPOINT,
  callLocalTool,
  createLocalToolsPolicy,
  formatUnitsToUsd,
} from '../src/local-tools.js';
import { X402_BASE_USDC, X402_NETWORK } from '../src/x402.js';

const API_KEY = 'test-key-0123456789';
const ACCOUNT_URL = `${DATA_API_BASE}/account`;
const ADDRESS_URL = `${DATA_API_BASE}/topup/deposit-address`;
const DEPOSITS_URL = `${DATA_API_BASE}/topup/deposits`;
const depositAddress = '0x000000000000000000000000000000000000dEaD';
const usdcContract = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const usdtContract = '0x55d398326f99059ff775485246999027b3197955';
const payTo = '0x0000000000000000000000000000000000000003';
const txHash = `0x${'a'.repeat(64)}`;

const reply = (body, status = 200, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});
const account = (overrides = {}) => ({
  key_id: 'k_1',
  plan: 'paid',
  balance_units: 50_000,
  balance_cu: 50_000_000,
  balance_as_of_age_ms: 100,
  key: { cu_per_sec: 100, burst_cu: 200, cu_cap: null, cu_cap_remaining: null, expires_at: null },
  ...overrides,
});
const base = {
  chain: 'base_mainnet', chain_id: 8453, name: 'Base', typical_credit_seconds: 30,
  explorer_tx_url: 'https://basescan.org/tx/{tx_hash}',
  tokens: [{ symbol: 'USDC', contract: usdcContract, decimals: 6, min_amount_raw: '10000' }],
};
const bsc = {
  chain: 'bsc_mainnet', chain_id: 56, name: 'BNB Smart Chain', typical_credit_seconds: 30,
  explorer_tx_url: 'https://bscscan.com/tx/{tx_hash}',
  tokens: [{ symbol: 'USDT', contract: usdtContract, decimals: 18, min_amount_raw: '10000000000000000' }],
};
const depositInfo = (overrides = {}) => ({
  address: depositAddress,
  min_deposit_usd: '0.010000',
  deposits_url: DEPOSITS_URL,
  networks: [base, bsc],
  ...overrides,
});
const deposits = (...items) => ({ items, next_before: null });
const creditedDeposit = (id, overrides = {}) => ({
  deposit_id: id, status: 'credited', reason: null, tx_hash: txHash, amount: '5.000000',
  credited_units: 50_000, credited_cu: 50_000_000, ...overrides,
});
const processingDeposit = (id, overrides = {}) => ({
  deposit_id: id, status: 'processing', reason: null, tx_hash: txHash, amount: '5.000000',
  credited_units: null, credited_cu: null, ...overrides,
});
const x402Quote = (amount, option = {}, overrides = {}) => ({
  x402Version: 2,
  resource: { url: `${X402_PURCHASE_ENDPOINT}?amount=${amount}`, description: 'BlockVectra balance', mimeType: 'application/json' },
  accepts: [{
    scheme: 'exact', network: X402_NETWORK, amount, asset: X402_BASE_USDC, payTo, maxTimeoutSeconds: 120,
    extra: { name: 'USD Coin', version: '2' }, ...option,
  }],
  extensions: {},
  ...overrides,
});
const encodeQuote = quote => Buffer.from(JSON.stringify(quote)).toString('base64');
const quoteReply = (quote, body = quote) => reply(body, 402, { 'Payment-Required': encodeQuote(quote) });

// Runs a tool against per-endpoint handlers with a fake clock; an unexpected request fails the test.
async function run(name, args, handlers, { apiKey = API_KEY } = {}) {
  let now = 1_000_000;
  const calls = [];
  const unexpected = [];
  const result = await callLocalTool(name, args, {
    apiKey,
    nowImpl: () => now,
    sleepImpl: async (ms) => { now += ms; },
    fetchImpl: async (url, opts) => {
      calls.push({ url, opts });
      const key = url.startsWith(X402_PURCHASE_ENDPOINT) ? 'x402'
        : url === ACCOUNT_URL ? 'account'
          : url === ADDRESS_URL ? 'address'
            : url.startsWith(DEPOSITS_URL) ? 'deposits' : null;
      if (!key || !handlers[key]) {
        unexpected.push(url);
        throw new Error('unexpected request');
      }
      const attempt = calls.filter(c => c.url === url).length;
      return handlers[key](attempt, url, opts);
    },
  });
  assert.deepEqual(unexpected, []);
  return { result, calls, body: result.structuredContent.body };
}

function assertInvalidUpstream(result, label) {
  assert.equal(result.isError, true, label);
  assert.equal(result.structuredContent.error, 'invalid_upstream_response', label);
  assert.equal(result.structuredContent.body, undefined, label);
}

test('formatUnitsToUsd: converts exact integers only', () => {
  assert.equal(formatUnitsToUsd(30_000), '3.0000');
  assert.equal(formatUnitsToUsd(-1), '-0.0001');
  for (const bad of [1.5, NaN, Infinity, '30000', null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(formatUnitsToUsd(bad), null);
  }
});

// --- get_balance ---

test('get_balance: returns the balance in USD and the estimated remaining hours', async () => {
  const { result, calls, body } = await run('get_balance', { estimated_cu_per_hour: 5_000_000 }, {
    account: () => reply(account({ plan: 'free', balance_units: 30_000, balance_cu: 30_000_000 })),
  });
  assert.equal(result.isError, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.headers['x-api-key'], API_KEY);
  assert.equal(body.plan, 'free');
  assert.equal(body.balance_usd, '3.0000');
  assert.equal(body.estimated_hours_remaining, 6);
  assert.equal(body.exhausted, false);
  assert.equal(body.next_action, null);
});

test('get_balance: zero and negative balances point to get_topup_invoice', async () => {
  for (const units of [0, -10_000]) {
    const { result, body } = await run('get_balance', { estimated_cu_per_hour: 1000 }, {
      account: () => reply(account({ balance_units: units, balance_cu: units * 1000 })),
    });
    assert.equal(result.isError, false);
    assert.equal(body.exhausted, true);
    assert.equal(body.estimated_hours_remaining, 0);
    assert.equal(body.next_action, 'call_get_topup_invoice');
    assert.match(result.content[0].text, /get_topup_invoice/);
  }
});

test('get_balance: a used-up key cap limits the estimate and asks for a new key, not a top-up', async () => {
  const capped = remaining => reply(account({ key: { cu_per_sec: 1, burst_cu: 1, cu_cap: 5000, cu_cap_remaining: remaining, expires_at: null } }));
  const partial = await run('get_balance', { estimated_cu_per_hour: 1000 }, { account: () => capped(2000) });
  assert.equal(partial.body.estimated_hours_remaining, 2);
  assert.equal(partial.body.next_action, null);
  const used = await run('get_balance', {}, { account: () => capped(0) });
  assert.equal(used.body.exhausted, false);
  assert.equal(used.body.next_action, 'create_new_key');
});

test('get_balance: malformed 200 responses fail closed', async () => {
  for (const bad of [
    '', 'null', '[]', '<html>ok</html>', {},
    account({ balance_units: undefined }),
    account({ balance_units: '50000' }),
    account({ balance_units: 1.5 }),
    account({ balance_cu: null }),
    account({ key: { cu_cap_remaining: 'many' } }),
  ]) {
    const { result } = await run('get_balance', {}, { account: () => reply(bad) });
    assertInvalidUpstream(result, JSON.stringify(bad));
  }
});

test('billing tools: an upstream body that reflects the API key is redacted', async () => {
  const { result } = await run('get_balance', {}, {
    account: () => reply({ error: { code: 'invalid_api_key', message: `bad key ${API_KEY}` } }, 401),
  });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.status, 401);
  assert.ok(!JSON.stringify(result).includes(API_KEY));
  assert.match(result.content[0].text, /\[REDACTED\]/);
});

test('billing tools: short keys are removed from decoded errors, and only safe fields survive', async () => {
  const apiKey = 'Q!7';
  const error = {
    code: 'invalid_api_key', message: `rejected ${apiKey}`, debug: 'private-debug',
    data: { reason: 'invalid_api_key', retryable: false, secret: 'private-detail' },
  };
  for (const [name, endpoint] of [['get_balance', 'account'], ['get_topup_invoice', 'address'], ['wait_for_topup', 'deposits']]) {
    const { result, body } = await run(name, {}, {
      [endpoint]: () => reply({ error, token: 'private-token' }, 401),
    }, { apiKey });
    assert.equal(result.isError, true);
    assert.deepEqual(body, { error: {
      code: error.code, message: 'rejected [REDACTED]', data: { reason: 'invalid_api_key', retryable: false },
    } });
    assert.doesNotMatch(JSON.stringify(result), /private-|Q!7/);
    assert.match(result.content[0].text, /rejected \[REDACTED\]/);
  }
  for (const bad of ['private-raw', { error: { message: { detail: 'private-message' }, code: ['private-code'] } }]) {
    const { result } = await run('get_balance', {}, { account: () => reply(bad, 403) });
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /private-/);
  }
});

test('billing tools: reflected keys in a successful response and a rejected deposit are never exposed', async () => {
  const apiKey = 'Q!7';
  const { result, body } = await run('get_balance', {}, {
    account: () => reply(account({ plan: `plan-${apiKey}` })),
  }, { apiKey });
  assert.equal(body.plan, 'plan-[REDACTED]');
  assert.ok(!JSON.stringify(result).includes(apiKey));
  const rejected = { ...processingDeposit(11), status: 'not_credited', reason: 'below_minimum', debug: 'private-data' };
  const wait = await run('wait_for_topup', { tx_hash: txHash }, { deposits: () => reply(deposits(rejected)) });
  assert.equal(wait.result.isError, true);
  assert.equal(wait.body.deposit.deposit_id, 11);
  assert.doesNotMatch(JSON.stringify(wait.result), /private-data/);
});

// --- get_topup_invoice ---

test('get_topup_invoice: returns the address, token contract, raw amount, handoff note and wait_args', async () => {
  const { result, body } = await run('get_topup_invoice', { chain: 'base_mainnet', token: 'USDC', amount_usd: '5' }, {
    address: () => reply(depositInfo()),
    deposits: () => reply(deposits(creditedDeposit(41))),
    x402: () => reply({ error: { code: 'not_found' } }, 404),
  });
  assert.equal(result.isError, false);
  assert.equal(body.address, depositAddress);
  assert.equal(body.console_billing_url, CONSOLE_BILLING_URL);
  assert.deepEqual(body.wait_args, { min_deposit_id: 41 });
  assert.equal(body.recommended.contract, usdcContract);
  assert.equal(body.recommended.min_amount_raw, '10000');
  assert.equal(body.recommended.amount_raw, '5000000');
  assert.equal(body.x402_endpoint, X402_PURCHASE_ENDPOINT);
  assert.ok(body.handoff_message.includes(depositAddress));
  assert.ok(body.handoff_message.includes(usdcContract));
  assert.ok(!body.handoff_message.includes('/pay/?addr='));
});

test('get_topup_invoice: computes the raw amount from token decimals without rounding', async () => {
  const { body } = await run('get_topup_invoice', { chain: 'bsc_mainnet', amount_usd: '1234567.123456' }, {
    address: () => reply(depositInfo()),
    deposits: () => reply(deposits()),
    x402: () => reply({}, 404),
  });
  assert.equal(body.recommended.token, 'USDT');
  assert.equal(body.recommended.amount_raw, '1234567123456000000000000');
  assert.deepEqual(body.wait_args, { min_deposit_id: 0 });
});

test('get_topup_invoice: rejects invalid arguments before any request', async () => {
  for (const bad of [
    { chain: 'BAD-CHAIN' }, { token: 'DAI' }, { amount_usd: 5 }, { amount_usd: '0' }, { amount_usd: '0.000000' },
    { amount_usd: '-5' }, { amount_usd: '1e3' }, { amount_usd: 'abc' }, { amount_usd: '0.0000001' }, { unknown: 1 },
  ]) {
    const { result, calls } = await run('get_topup_invoice', bad, {});
    assert.equal(result.structuredContent.error, 'invalid_tool_arguments', JSON.stringify(bad));
    assert.equal(calls.length, 0);
  }
});

test('get_topup_invoice: rejects amounts below the USD or the token minimum', async () => {
  const strictToken = { ...base, tokens: [{ ...base.tokens[0], min_amount_raw: '2000000' }] };
  for (const info of [depositInfo({ min_deposit_usd: '2.000000' }), depositInfo({ networks: [strictToken] })]) {
    const { result, calls } = await run('get_topup_invoice', { amount_usd: '1.999999' }, { address: () => reply(info) });
    assert.equal(result.structuredContent.error, 'invalid_tool_arguments');
    assert.equal(calls.length, 1);
  }
});

test('get_topup_invoice: the USD minimum is optional and the token minimum remains binding', async () => {
  const info = depositInfo({ min_deposit_usd: undefined });
  const { body } = await run('get_topup_invoice', { amount_usd: '0.01' }, {
    address: () => reply(info), deposits: () => reply(deposits()), x402: () => reply({}, 404),
  });
  assert.equal(body.min_deposit_usd, null);
  assert.equal(body.recommended.amount_raw, '10000');
  assert.doesNotMatch(body.handoff_message, /undefined|null/);
  const below = await run('get_topup_invoice', { amount_usd: '0.009999' }, { address: () => reply(info) });
  assert.equal(below.result.structuredContent.error, 'invalid_tool_arguments');
  assert.equal(below.calls.length, 1);
});

test('get_topup_invoice: the handoff states exact atomic and decimal minimums without a requested amount', async () => {
  for (const [network, raw, usd, expected] of [
    [base, '2000000', '0.010000', '2 USDC (raw 2000000)'],
    [bsc, '10000000000000001', undefined, '0.010000000000000001 USDT (raw 10000000000000001)'],
    [base, '10000', '2.000000', '2 USDC (raw 2000000)'],
  ]) {
    const tokens = [{ ...network.tokens[0], min_amount_raw: raw }];
    const { body } = await run('get_topup_invoice', {}, {
      address: () => reply(depositInfo({ networks: [{ ...network, tokens }], min_deposit_usd: usd })),
      deposits: () => reply(deposits()),
    });
    assert.equal(body.recommended.amount_raw, null);
    assert.ok(body.handoff_message.includes(`Minimum deposit: ${expected}`));
    assert.ok(body.handoff_message.includes(raw));
    assert.doesNotMatch(body.handoff_message, /undefined|null|Minimum deposit: USD 0.01/);
  }
});

test('get_topup_invoice: never substitutes an unavailable chain or token', async () => {
  for (const args of [{ chain: 'eth_mainnet' }, { token: 'USDG' }, { chain: 'base_mainnet', token: 'USDT' }]) {
    const { result } = await run('get_topup_invoice', args, { address: () => reply(depositInfo()) });
    assert.equal(result.structuredContent.error, 'invalid_tool_arguments', JSON.stringify(args));
    assert.match(result.content[0].text, /base_mainnet \(USDC\); bsc_mainnet \(USDT\)/);
  }
  const { body } = await run('get_topup_invoice', { token: 'USDT' }, {
    address: () => reply(depositInfo()),
    deposits: () => reply(deposits()),
  });
  assert.equal(body.recommended.chain, 'bsc_mainnet');
});

test('get_topup_invoice: malformed deposit instructions fail closed without exposing an address', async () => {
  const withToken = patch => depositInfo({ networks: [{ ...base, tokens: [{ ...base.tokens[0], ...patch }] }] });
  for (const bad of [
    'null', {}, depositInfo({ address: '0x123' }), depositInfo({ address: `0x${'0'.repeat(40)}` }),
    depositInfo({ min_deposit_usd: 1 }), depositInfo({ min_deposit_usd: 'NaN' }),
    depositInfo({ networks: [] }), depositInfo({ networks: [{ ...base, chain_id: '8453' }] }), depositInfo({ networks: [{ ...base, tokens: [] }] }),
    withToken({ contract: 'USDC' }), withToken({ contract: [usdcContract] }), withToken({ decimals: 2 }),
    withToken({ min_amount_raw: 10_000 }), withToken({ min_amount_raw: '0' }),
  ]) {
    const { result } = await run('get_topup_invoice', {}, { address: () => reply(bad) });
    assertInvalidUpstream(result, JSON.stringify(bad));
    assert.ok(!JSON.stringify(result).includes(depositAddress));
  }
});

test('get_topup_invoice: inconsistent chain and token identities fail before a payment is recommended', async () => {
  const token = base.tokens[0];
  const unknown = { ...base, chain: 'example_mainnet', chain_id: 98765, name: 'Example' };
  for (const networks of [
    [{ ...base, chain_id: 1 }], [{ ...bsc, chain_id: 8453 }], [{ ...base, chain: 'eth_mainnet' }],
    [{ ...base, tokens: [{ ...token, contract: payTo }] }],
    [{ ...base, tokens: [{ ...token, decimals: 18 }] }],
    [{ ...bsc, tokens: [{ ...bsc.tokens[0], decimals: 6 }] }],
    [{ ...base, tokens: [{ ...token, symbol: 'USDT' }] }],
    [{ ...unknown, tokens: [token, { ...token, contract: payTo }] }],
    [unknown, { ...unknown, tokens: [{ ...token, contract: payTo }] }],
    [base, { ...unknown, tokens: [{ ...token, contract: depositAddress.toLowerCase() }] }],
  ]) {
    const { result } = await run('get_topup_invoice', {}, { address: () => reply(depositInfo({ networks })) });
    assertInvalidUpstream(result, JSON.stringify(networks));
    assert.ok(!JSON.stringify(result).includes(depositAddress));
  }
  const sameAddress = await run('get_topup_invoice', {}, {
    address: () => reply(depositInfo({ address: usdcContract.toLowerCase() })),
  });
  assertInvalidUpstream(sameAddress.result);
  const { body } = await run('get_topup_invoice', {}, {
    address: () => reply(depositInfo({ networks: [unknown] })), deposits: () => reply(deposits()),
  });
  assert.doesNotMatch(body.handoff_message, /official/i);
  assert.match(body.handoff_message, /not been independently verified/);
});

test('get_topup_invoice: min_amount_raw must fit uint256 even when it has 78 digits', async () => {
  const limit = (1n << 256n) - 1n;
  const info = n => depositInfo({ networks: [{ ...base, tokens: [{ ...base.tokens[0], min_amount_raw: String(n) }] }] });
  const valid = await run('get_topup_invoice', {}, { address: () => reply(info(limit)), deposits: () => reply(deposits()) });
  assert.equal(valid.body.recommended.min_amount_raw, String(limit));
  const overflow = await run('get_topup_invoice', {}, { address: () => reply(info(limit + 1n)) });
  assertInvalidUpstream(overflow.result);
});

test('get_topup_invoice: the same symbol can have different contracts and decimals across chains', async () => {
  for (const [chain, chain_id, name, contract, decimals] of [
    ['bsc_mainnet', 56, 'BNB Smart Chain', '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', 18],
    ['eth_mainnet', 1, 'Ethereum', '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 6],
    ['arb_mainnet', 42161, 'Arbitrum', '0xaf88d065e77c8cc2239327c5edb3a432268e5831', 6],
  ]) {
    const network = { chain, chain_id, name, tokens: [{ ...base.tokens[0], contract, decimals }] };
    const { body } = await run('get_topup_invoice', { chain, token: 'USDC' }, {
      address: () => reply(depositInfo({ networks: [base, network] })), deposits: () => reply(deposits()),
    });
    assert.equal(body.recommended.contract, contract);
    assert.equal(body.recommended.decimals, decimals);
    assert.doesNotMatch(body.handoff_message, /not been independently verified/);
  }
});

test('get_topup_invoice: an unreadable deposit history yields no wait_args instead of a zero baseline', async () => {
  for (const history of [
    () => reply({ error: { code: 'unavailable' } }, 503),
    () => reply({}),
    () => reply(deposits({ deposit_id: '41', status: 'credited' })),
    () => { throw new Error('connection reset'); },
  ]) {
    const { result, body } = await run('get_topup_invoice', {}, { address: () => reply(depositInfo()), deposits: history });
    assert.equal(result.isError, false);
    assert.equal(body.wait_args, null);
    assert.match(body.next_step, /tx_hash/);
  }
});

test('get_topup_invoice: closed top-up is passed through as an error', async () => {
  const { result } = await run('get_topup_invoice', {}, {
    address: () => reply({ error: { code: 'topup_disabled', message: 'top-up is disabled' } }, 409),
  });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.status, 409);
});

// --- x402 readiness ---

const invoiceWithX402 = (amount, x402) => run('get_topup_invoice', { amount_usd: amount }, {
  address: () => reply(depositInfo()),
  deposits: () => reply(deposits()),
  ...(x402 ? { x402 } : {}),
});

test('x402: a valid quote is reported as available, without sending the API key or a payment', async () => {
  const { result, calls, body } = await invoiceWithX402('5', () => quoteReply(x402Quote('5000000')));
  assert.equal(result.isError, false);
  assert.equal(body.x402.status, 'available');
  assert.equal(body.x402.purchase_url, `${X402_PURCHASE_ENDPOINT}?amount=5000000`);
  assert.equal(body.x402.payment_requirements.payTo, payTo);
  assert.equal(body.x402.beneficiary, 'payer_wallet_account');
  const [quoteCall] = calls.filter(c => c.url.startsWith(X402_PURCHASE_ENDPOINT));
  assert.equal(quoteCall.opts.method, 'POST');
  assert.equal(quoteCall.opts.body, undefined);
  assert.deepEqual(Object.keys(quoteCall.opts.headers), ['accept']);
  assert.ok(!JSON.stringify(quoteCall).includes(API_KEY));
});

test('x402: the response header is sufficient and matching JSON can have a different key order', async () => {
  const extra = { assetTransferMethod: 'eip3009', name: 'USD Coin', version: '2' };
  const quote = x402Quote('5000000', { extra });
  for (const payload of ['', Object.fromEntries(Object.entries(quote).reverse())]) {
    const { body } = await invoiceWithX402('5', () => quoteReply(quote, payload));
    assert.equal(body.x402.status, 'available');
    assert.deepEqual(body.x402.payment_requirements.extra, extra);
  }
});

test('x402: header values from the keyless purchase endpoint are redacted at final output', async () => {
  const quote = x402Quote('5000000', { diagnostic: 'reflected Q!7' });
  const { result, body } = await run('get_topup_invoice', { amount_usd: '5' }, {
    address: () => reply(depositInfo()), deposits: () => reply(deposits()), x402: () => quoteReply(quote, ''),
  }, { apiKey: 'Q!7' });
  assert.equal(body.x402.status, 'available');
  assert.equal(body.x402.payment_requirements.diagnostic, 'reflected [REDACTED]');
  assert.doesNotMatch(JSON.stringify(result), /Q!7/);
});

test('x402: absent, malformed and conflicting PAYMENT-REQUIRED headers never produce a purchase URL', async () => {
  const quote = x402Quote('5000000');
  for (const res of [
    reply(quote, 402),
    reply(quote, 402, { 'payment-required': '***' }),
    reply(quote, 402, { 'payment-required': encodeQuote(quote) + '!' }),
    reply(quote, 402, { 'payment-required': Buffer.from('not JSON').toString('base64') }),
    quoteReply(x402Quote('6000000'), quote),
    quoteReply(quote, x402Quote('6000000')),
    quoteReply(quote, x402Quote('5000000', { payTo: depositAddress })),
    quoteReply(quote, {}), quoteReply(quote, 'null'), quoteReply(quote, 'not JSON'),
  ]) {
    const { body } = await invoiceWithX402('5', () => res);
    assert.equal(body.x402.status, 'unavailable');
    assert.equal(body.x402.reason, 'invalid_quote');
    assert.equal(body.x402.purchase_url, undefined);
  }
});

test('x402: a default or explicit EIP-3009 quote must have the correct Base USDC signing domain', async () => {
  for (const extra of [
    undefined, null, {}, [], { name: 'USD Coin' }, { version: '2' }, { name: ' ', version: '2' },
    { name: 'USD Coin', version: 2 }, { name: 'USD Coin', version: '1' }, { name: 'wrong', version: '2' },
    { assetTransferMethod: 'eip3009', name: 'USD Coin', version: '' },
    { assetTransferMethod: 'unknown', name: 'USD Coin', version: '2' },
  ]) {
    const { body } = await invoiceWithX402('5', () => quoteReply(x402Quote('5000000', { extra })));
    assert.equal(body.x402.reason, 'invalid_quote', JSON.stringify(extra));
    assert.equal(body.x402.payment_requirements, undefined);
  }
});

test('x402: is not checked without amount_usd or for amounts it cannot represent', async () => {
  const noAmount = await run('get_topup_invoice', {}, { address: () => reply(depositInfo()), deposits: () => reply(deposits()) });
  assert.equal(noAmount.body.x402.status, 'not_checked');
  const odd = await invoiceWithX402('5.000001');
  assert.equal(odd.body.x402.status, 'unavailable');
  assert.equal(odd.body.x402.reason, 'amount_not_multiple_of_100');
});

test('x402: disabled, rejected and failing endpoints are never reported as available', async () => {
  for (const [handler, status, reason] of [
    [() => reply({ error: { code: 'not_found' } }, 404), 'unavailable', 'x402_disabled'],
    [() => reply({ error: 'invalid_amount', min_topup_usd: '10' }, 400), 'unavailable', 'amount_rejected'],
    [() => reply({ error: 'dependency_unavailable' }, 503), 'unknown', 'http_503'],
    [() => reply(x402Quote('5000000'), 200), 'unknown', 'http_200'],
    [() => { throw new Error('connection reset'); }, 'unknown', 'request_failed'],
  ]) {
    const { result, body } = await invoiceWithX402('5', handler);
    assert.equal(result.isError, false, 'the on-chain invoice stays usable');
    assert.equal(body.x402.status, status);
    assert.equal(body.x402.reason, reason);
    assert.equal(body.x402.purchase_url, undefined);
  }
});

test('x402: a quote that deviates from the request is rejected', async () => {
  for (const bad of [
    'null',
    x402Quote('5000000', {}, { x402Version: 1 }),
    x402Quote('5000000', {}, { resource: { url: 'https://example.com/pay' } }),
    x402Quote('5000000', {}, { accepts: [] }),
    x402Quote('5000000', { amount: '50000000' }),
    x402Quote('5000000', { network: 'eip155:1' }),
    x402Quote('5000000', { asset: usdtContract }),
    x402Quote('5000000', { payTo: `0x${'0'.repeat(40)}` }),
    x402Quote('5000000', { maxTimeoutSeconds: 0 }),
  ]) {
    const { body } = await invoiceWithX402('5', () => quoteReply(bad));
    assert.equal(body.x402.status, 'unavailable', JSON.stringify(bad));
    assert.equal(body.x402.reason, 'invalid_quote');
    assert.equal(body.x402.payment_requirements, undefined);
  }
});

// --- wait_for_topup ---

test('wait_for_topup: the invoice excludes every existing deposit, including the highest processing ID', async () => {
  for (const history of [deposits(processingDeposit(42)), deposits(creditedDeposit(41), processingDeposit(42))]) {
    const invoice = await run('get_topup_invoice', {}, {
      address: () => reply(depositInfo()), deposits: () => reply(history),
    });
    assert.deepEqual(invoice.body.wait_args, { min_deposit_id: 42 });
    const { body } = await run('wait_for_topup', { ...invoice.body.wait_args, timeout_seconds: 1 }, {
      deposits: () => reply(deposits(processingDeposit(43), creditedDeposit(42, { tx_hash: `0x${'b'.repeat(64)}` }))),
    });
    assert.equal(body.credited, false);
    assert.equal(body.status, 'processing');
    assert.equal(body.latest_processing.deposit_id, 43);
  }
});

test('wait_for_topup: min_deposit_id catches a deposit credited earlier, after a transient 503', async () => {
  const { result, calls, body } = await run('wait_for_topup', { min_deposit_id: 41, timeout_seconds: 20, poll_interval_seconds: 2 }, {
    deposits: attempt => (attempt === 1 ? reply({ error: { code: 'unavailable' } }, 503) : reply(deposits(creditedDeposit(42)))),
    account: () => reply(account()),
  });
  assert.equal(result.isError, false);
  assert.equal(calls.filter(c => c.url.startsWith(DEPOSITS_URL)).length, 2);
  assert.equal(body.credited, true);
  assert.equal(body.ready_to_retry, true);
  assert.equal(body.deposit.deposit_id, 42);
});

test('wait_for_topup: tracks a transaction from processing to credited', async () => {
  const { calls, body } = await run('wait_for_topup', { tx_hash: txHash.toUpperCase().replace('0X', '0x'), poll_interval_seconds: 2 }, {
    deposits: attempt => reply(deposits(attempt === 1 ? processingDeposit(99) : creditedDeposit(99))),
    account: () => reply(account()),
  });
  assert.equal(calls[0].url, `${DEPOSITS_URL}?tx_hash=${txHash}&limit=10`);
  assert.equal(body.attempts, 2);
  assert.equal(body.credited, true);
  assert.equal(body.balance_usd, '5.0000');
});

test('wait_for_topup: without a baseline, deposits credited before the call are not reported as new', async () => {
  const { result, body } = await run('wait_for_topup', { timeout_seconds: 6, poll_interval_seconds: 2 }, {
    deposits: () => reply(deposits(creditedDeposit(43), processingDeposit(42))),
  });
  assert.equal(result.isError, false);
  assert.equal(body.credited, false);
  assert.equal(body.status, 'processing');
  assert.deepEqual(body.resume_args, { tx_hash: txHash });

  const later = await run('wait_for_topup', { timeout_seconds: 6, poll_interval_seconds: 2 }, {
    deposits: attempt => reply(deposits(creditedDeposit(43), attempt === 1 ? processingDeposit(42) : creditedDeposit(42))),
    account: () => reply(account()),
  });
  assert.equal(later.body.credited, true);
  assert.equal(later.body.deposit.deposit_id, 42);
});

test('wait_for_topup: a credit without a confirmed usable balance is not ready to retry', async () => {
  for (const accountReply of [
    () => reply(account({ balance_units: 0, balance_cu: 0 })),
    () => reply(account({ balance_units: 0 })),
    () => reply(account({ balance_cu: 0 })),
    () => reply(account({ balance_cu: -1 })),
    ...[undefined, null, [], 'invalid', { cu_cap: 10 }, { cu_cap: 10, cu_cap_remaining: null },
      { cu_cap: 10, cu_cap_remaining: -1 }, { cu_cap: '10', cu_cap_remaining: 2 },
      { cu_cap: 10, cu_cap_remaining: 11 }].map(key => () => reply(account({ key }))),
    () => reply(account({ key: { cu_cap: 10, cu_cap_remaining: 0 } })),
    () => reply({}),
    () => reply({ error: { code: 'billing_unavailable' } }, 503),
    () => { throw new Error('connection reset'); },
  ]) {
    const { result, body } = await run('wait_for_topup', { min_deposit_id: 41 }, {
      deposits: () => reply(deposits(creditedDeposit(42))),
      account: accountReply,
    });
    assert.equal(result.isError, false);
    assert.equal(body.credited, true);
    assert.equal(body.ready_to_retry, false);
    assert.match(body.message, /get_balance/);
  }
});

test('wait_for_topup: a capped key with positive remaining CU can retry', async () => {
  const { body } = await run('wait_for_topup', { min_deposit_id: 0 }, {
    deposits: () => reply(deposits(creditedDeposit(1))),
    account: () => reply(account({ key: { cu_cap: 10, cu_cap_remaining: 1 } })),
  });
  assert.equal(body.ready_to_retry, true);
});

test('wait_for_topup: malformed deposit data fails closed', async () => {
  for (const bad of [
    'null', {}, { items: {} }, deposits(null),
    deposits(creditedDeposit('42')),
    deposits(creditedDeposit(42, { status: 'done' })),
    deposits(creditedDeposit(42, { credited_units: null })),
    deposits(creditedDeposit(42, { credited_units: 0 })),
    deposits(creditedDeposit(42, { credited_units: '50000' })),
    ...[undefined, null, 0, -1, 1.5, '50000', Number.MAX_SAFE_INTEGER + 1]
      .map(credited_cu => deposits(creditedDeposit(42, { credited_cu }))),
  ]) {
    const { result } = await run('wait_for_topup', { min_deposit_id: 41 }, { deposits: () => reply(bad) });
    assertInvalidUpstream(result, JSON.stringify(bad));
  }
});

test('wait_for_topup: a rejected deposit ends the wait unless another one is still processing', async () => {
  const rejected = { ...processingDeposit(100), status: 'not_credited', reason: 'below_minimum' };
  const { result, body } = await run('wait_for_topup', { tx_hash: txHash }, { deposits: () => reply(deposits(rejected)) });
  assert.equal(result.isError, true);
  assert.equal(body.status, 'not_credited');
  assert.equal(body.reason, 'below_minimum');

  const mixed = await run('wait_for_topup', { min_deposit_id: 98, poll_interval_seconds: 2 }, {
    deposits: attempt => reply(deposits(rejected, attempt === 1 ? processingDeposit(99) : creditedDeposit(99))),
    account: () => reply(account()),
  });
  assert.equal(mixed.body.credited, true);
  assert.equal(mixed.body.deposit.deposit_id, 99);
});

test('wait_for_topup: a timeout tells "no deposit yet" apart from "status unreadable"', async () => {
  const args = { min_deposit_id: 50, timeout_seconds: 4, poll_interval_seconds: 2 };
  const pending = await run('wait_for_topup', args, { deposits: () => reply(deposits()) });
  assert.equal(pending.result.isError, false);
  assert.equal(pending.body.timed_out, true);
  assert.equal(pending.body.status, 'pending');
  assert.deepEqual(pending.body.resume_args, { min_deposit_id: 50 });

  for (const failure of [() => reply({}, 503), () => { throw new Error('connection reset'); }]) {
    const unreadable = await run('wait_for_topup', args, { deposits: failure });
    assert.equal(unreadable.result.isError, true);
    assert.equal(unreadable.body.credited, false);
    assert.equal(unreadable.body.status, 'unknown');
  }
});

test('wait_for_topup: invalid arguments and definitive errors stop immediately', async () => {
  for (const bad of [
    { tx_hash: '0x12' }, { min_deposit_id: -1 }, { timeout_seconds: 56 }, { poll_interval_seconds: 0 },
    { min_deposit_id: Number.MAX_SAFE_INTEGER + 1 }, { tx_hash: txHash, min_deposit_id: 0 },
  ]) {
    const { result, calls } = await run('wait_for_topup', bad, {});
    assert.equal(result.structuredContent.error, 'invalid_tool_arguments', JSON.stringify(bad));
    assert.equal(calls.length, 0);
  }
  const max = await run('wait_for_topup', { min_deposit_id: Number.MAX_SAFE_INTEGER, timeout_seconds: 1 }, {
    deposits: () => reply(deposits()),
  });
  assert.equal(max.body.baseline_deposit_id, Number.MAX_SAFE_INTEGER);
  const { result, calls } = await run('wait_for_topup', {}, { deposits: () => reply({ error: { code: 'invalid_api_key' } }, 401) });
  assert.equal(result.isError, true);
  assert.equal(calls.length, 1);
});

// --- 402 guidance ---

test('402 guidance: local and remote exhausted results point to the invoice tools and x402', async () => {
  const local = await callLocalTool('address_transactions', {
    chain: 'base_mainnet', address: depositAddress, from_block: 1, to_block: 2,
  }, {
    apiKey: API_KEY,
    fetchImpl: async () => reply({ error: { code: -32020, message: 'insufficient balance', data: { reason: 'balance_exhausted' } } }, 402),
  });
  const policy = createLocalToolsPolicy({ apiKey: API_KEY, fetchImpl: async () => { throw new Error('unused'); }, local: () => {}, remote: () => {} });
  policy.toServer({ jsonrpc: '2.0', id: 'r402', method: 'tools/call', params: { name: 'rpc_call', arguments: {} } });
  const remote = policy.toClient({
    jsonrpc: '2.0',
    id: 'r402',
    result: { isError: true, content: [{ type: 'text', text: 'HTTP 402: balance_exhausted (-32020)' }] },
  });
  for (const result of [local, remote.result]) {
    assert.equal(result.isError, true);
    const guidance = result.structuredContent.topup_guidance;
    assert.deepEqual(guidance.recommended_tools, ['get_topup_invoice', 'wait_for_topup']);
    assert.equal(guidance.x402_endpoint, X402_PURCHASE_ENDPOINT);
    assert.equal(guidance.x402.url_template, `${X402_PURCHASE_ENDPOINT}?amount={usdc_atomic_units}`);
    assert.equal(guidance.x402.beneficiary, 'payer_wallet_account');
    const text = result.content.at(-1).text;
    assert.ok(text.includes('get_topup_invoice'));
    assert.ok(text.includes(`${X402_PURCHASE_ENDPOINT}?amount=`));
    assert.match(text, /account of the wallet that signs the payment/);
  }
});

test('402 guidance: a contract revert mentioning insufficient balance never triggers it', async () => {
  const result = await callLocalTool('archive_call', {
    chain: 'base_mainnet', to: depositAddress, data: '0x', block: 'latest',
  }, {
    apiKey: API_KEY,
    fetchImpl: async () => reply({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted: ERC20: Insufficient balance' } }),
  });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.topup_guidance, undefined);
  assert.ok(!result.content.some(c => c.text.includes('get_topup_invoice')));
});
