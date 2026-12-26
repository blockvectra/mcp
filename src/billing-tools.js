// Billing and top-up tools backed by the BlockVectra /v1/account and /v1/topup/* endpoints.
// Fail closed: a malformed amount or response is reported as an error, never as a balance, an invoice or a credit.

import { X402_BASE_USDC, X402_BENEFICIARY_NOTE, X402_PURCHASE_ENDPOINT, describeX402, quoteX402 } from './x402.js';

export { X402_PURCHASE_ENDPOINT } from './x402.js';
export const API_BASE = 'https://api.blockvectra.com/v1';
export const CONSOLE_BILLING_URL = 'https://console.blockvectra.com/billing/';
export const UNITS_PER_USD = 10_000;

const DEPOSITS_URL = `${API_BASE}/topup/deposits`;
const CHAIN_RE = /^[a-z0-9_]{2,40}$/;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDR_RE = /^0x0{40}$/;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const AMOUNT_USD_RE = /^(?:0|[1-9]\d{0,6})(?:\.\d{1,6})?$/;
const RAW_AMOUNT_RE = /^[1-9]\d{0,77}$/;
const MAX_UINT256 = (1n << 256n) - 1n;
const USD_DECIMALS = 6;
const DEPOSIT_STATUSES = new Set(['processing', 'credited', 'not_credited']);

// The API determines which networks are open. These known identities constrain what it can advertise.
const KNOWN_CHAINS = new Map([
  ['base_mainnet', 8453], ['bsc_mainnet', 56], ['eth_mainnet', 1], ['arb_mainnet', 42161],
]);
const KNOWN_SLUGS = new Map([...KNOWN_CHAINS].map(([slug, id]) => [id, slug]));
const KNOWN_TOKENS = new Map();
const KNOWN_SYMBOLS = new Map();
for (const [id, symbol, contract, decimals] of [
  [8453, 'USDC', X402_BASE_USDC, 6],
  [56, 'USDT', '0x55d398326f99059ff775485246999027b3197955', 18],
  [56, 'USDC', '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', 18],
  [1, 'USDT', '0xdac17f958d2ee523a2206206994597c13d831ec7', 6],
  [1, 'USDC', '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', 6],
  [42161, 'USDT', '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', 6],
  [42161, 'USDC', '0xaf88d065e77c8cc2239327c5edb3a432268e5831', 6],
]) {
  KNOWN_TOKENS.set(`${id}:${symbol}`, { contract, decimals });
  KNOWN_SYMBOLS.set(`${id}:${contract}`, symbol);
}

const getBalanceSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    estimated_cu_per_hour: {
      type: 'integer',
      minimum: 1,
      description: 'Optional: expected CU usage per hour, used to estimate the remaining hours',
    },
  },
};

const getTopupInvoiceSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    chain: {
      type: 'string',
      description: 'Optional: deposit chain slug (for example base_mainnet, arb_mainnet, bsc_mainnet, eth_mainnet). Fails if the chain is not open for deposits',
    },
    token: {
      type: 'string',
      enum: ['USDC', 'USDT', 'USDG'],
      description: 'Optional: stablecoin symbol (USDC | USDT | USDG). Fails if the token is not accepted on the chain',
    },
    amount_usd: {
      type: 'string',
      description: 'Optional: top-up amount in USD as a decimal string (for example "5" or "20.00"). Must satisfy the token minimum and any USD minimum. Also checks x402 availability',
    },
  },
};

const waitForTopupSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tx_hash: {
      type: 'string',
      description: 'Optional: track only this 0x-prefixed 64-digit transaction hash. Cannot be combined with min_deposit_id',
    },
    min_deposit_id: {
      type: 'integer',
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
      description: 'Recommended: wait_args.min_deposit_id from get_topup_invoice, so a deposit credited before this call is still detected',
    },
    timeout_seconds: {
      type: 'integer',
      minimum: 1,
      maximum: 55,
      description: 'Optional: maximum wait in seconds (1-55, default 45, below the usual 60 s MCP client timeout)',
    },
    poll_interval_seconds: {
      type: 'integer',
      minimum: 1,
      maximum: 15,
      description: 'Optional: polling interval in seconds (1-15, default 5)',
    },
  },
};

export const BILLING_TOOLS = Object.freeze([
  {
    name: 'get_balance',
    description: 'Get the balance (units, USD, CU), plan, rate limits and estimated remaining hours of the configured API key. Free: calls GET /v1/account and uses no CU.',
    inputSchema: getBalanceSchema,
  },
  {
    name: 'get_topup_invoice',
    description: 'Get the on-chain deposit address, token contract and min_amount_raw, with a transfer note to hand to a human payer and the wait_args for wait_for_topup. With amount_usd, also checks x402 availability. Never sends a payment.',
    inputSchema: getTopupInvoiceSchema,
  },
  {
    name: 'wait_for_topup',
    description: 'Poll until an on-chain top-up is credited (GET /v1/topup/deposits and GET /v1/account), retrying transient errors. Returns the new balance and whether the original request can be retried.',
    inputSchema: waitForTopupSchema,
  },
]);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = value => typeof value === 'string' && value.length > 0;
const isPayableAddress = value => typeof value === 'string' && ADDR_RE.test(value) && !ZERO_ADDR_RE.test(value);
const isPositiveInteger = value => Number.isSafeInteger(value) && value > 0;

export function formatUnitsToUsd(balanceUnits) {
  if (!Number.isSafeInteger(balanceUnits)) return null;
  const absUnits = Math.abs(balanceUnits);
  const whole = Math.floor(absUnits / UNITS_PER_USD);
  const frac = String(absUnits % UNITS_PER_USD).padStart(4, '0');
  return `${balanceUnits < 0 ? '-' : ''}${whole}.${frac}`;
}

// Parses a positive USD decimal string into integer micro-USD; null when malformed or not positive.
function parseMicroUsd(value) {
  if (typeof value !== 'string' || !AMOUNT_USD_RE.test(value)) return null;
  const [whole, frac = ''] = value.split('.');
  const micro = BigInt(whole + frac.padEnd(USD_DECIMALS, '0'));
  return micro > 0n ? micro : null;
}

function formatTokenAmount(raw, decimals) {
  const digits = raw.toString().padStart(decimals + 1, '0');
  const fraction = digits.slice(-decimals).replace(/0+$/, '');
  return digits.slice(0, -decimals) + (fraction ? `.${fraction}` : '');
}

export function buildTopupGuidance() {
  return {
    reason: 'balance_exhausted',
    next_steps: [
      'If this environment cannot send transfers, call get_topup_invoice and hand its handoff_message (deposit address, token contract, amount) to a human payer. The prepaid balance does not expire.',
      'After the transfer, call wait_for_topup with the returned wait_args, or with the payment tx_hash, and retry the original request once it reports ready_to_retry=true.',
      `Only if this environment already has an authorized Base USDC x402 client: call get_topup_invoice with amount_usd, and pay its x402.purchase_url (POST ${X402_PURCHASE_ENDPOINT}?amount=<USDC atomic units>) when x402.status is available. ${X402_BENEFICIARY_NOTE}`,
    ],
    recommended_tools: ['get_topup_invoice', 'wait_for_topup'],
    console_billing_url: CONSOLE_BILLING_URL,
    x402_endpoint: X402_PURCHASE_ENDPOINT,
    x402: describeX402(),
  };
}

export function formatTopupGuidanceText() {
  const steps = buildTopupGuidance().next_steps.map((step, index) => `${index + 1}) ${step}`);
  return ['Insufficient balance (HTTP 402). Recovery options, in order of preference:', ...steps].join('\n');
}

function invalidUpstream(label, detail) {
  const message = `${label}: the API returned an invalid response (${detail}). Nothing was assumed from it; retry later or check ${CONSOLE_BILLING_URL}`;
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: { error: 'invalid_upstream_response', message },
  };
}

function textResult(text, body, { isError = false, status = 200 } = {}) {
  return {
    isError,
    content: [{ type: 'text', text: `${text}\n${JSON.stringify(body, null, 2)}` }],
    structuredContent: { status, body },
  };
}

// Returns null unless both balances (and the key cap, when present) are exact integers.
function parseAccount(body) {
  if (!isObject(body) || !isObject(body.key)) return null;
  if (!Number.isSafeInteger(body.balance_units) || !Number.isSafeInteger(body.balance_cu)) return null;
  const { key } = body;
  const capRemaining = key.cu_cap_remaining ?? null;
  if (capRemaining !== null && !Number.isSafeInteger(capRemaining)) return null;
  if (key.cu_cap != null && (!Number.isSafeInteger(key.cu_cap) || key.cu_cap < 0
    || capRemaining === null || capRemaining > key.cu_cap)) return null;
  return {
    key_id: body.key_id ?? null,
    plan: body.plan ?? null,
    balance_units: body.balance_units,
    balance_usd: formatUnitsToUsd(body.balance_units),
    balance_cu: body.balance_cu,
    balance_as_of_age_ms: body.balance_as_of_age_ms ?? null,
    key: {
      cu_per_sec: key.cu_per_sec ?? null,
      burst_cu: key.burst_cu ?? null,
      cu_cap: key.cu_cap ?? null,
      cu_cap_remaining: capRemaining,
      expires_at: key.expires_at ?? null,
    },
    exhausted: body.balance_units <= 0 || body.balance_cu <= 0,
    key_cap_exhausted: capRemaining !== null && capRemaining <= 0,
  };
}

function isValidToken(token) {
  return isObject(token)
    && typeof token.symbol === 'string' && /^[A-Z][A-Z0-9]{1,15}$/.test(token.symbol)
    && isPayableAddress(token.contract)
    && Number.isInteger(token.decimals) && token.decimals >= USD_DECIMALS && token.decimals <= 18
    && typeof token.min_amount_raw === 'string' && RAW_AMOUNT_RE.test(token.min_amount_raw)
    && BigInt(token.min_amount_raw) <= MAX_UINT256;
}

function isValidNetwork(network) {
  return isObject(network)
    && typeof network.chain === 'string' && CHAIN_RE.test(network.chain)
    && isPositiveInteger(network.chain_id)
    && isNonEmptyString(network.name)
    && Array.isArray(network.tokens) && network.tokens.length > 0 && network.tokens.every(isValidToken);
}

// Returns the name of the first invalid field, or null when the deposit instructions are safe to hand out.
function findInvalidDepositField(body) {
  if (!isObject(body)) return 'body';
  if (!isPayableAddress(body.address)) return 'address';
  if (body.min_deposit_usd !== undefined && parseMicroUsd(body.min_deposit_usd) === null) return 'min_deposit_usd';
  if (!Array.isArray(body.networks) || body.networks.length === 0) return 'networks';
  // Extend per-response copies so conflicts across separate network entries are also rejected.
  const address = body.address.toLowerCase();
  const chains = new Map(KNOWN_CHAINS);
  const slugs = new Map(KNOWN_SLUGS);
  const tokens = new Map(KNOWN_TOKENS);
  const symbols = new Map(KNOWN_SYMBOLS);
  for (const network of body.networks) {
    if (!isValidNetwork(network)) return 'networks';
    const { chain, chain_id: id } = network;
    if ((chains.has(chain) && chains.get(chain) !== id) || (slugs.has(id) && slugs.get(id) !== chain)) return 'chain_id';
    chains.set(chain, id);
    slugs.set(id, chain);
    for (const token of network.tokens) {
      const contract = token.contract.toLowerCase();
      if (contract === address) return 'address';
      const key = `${id}:${token.symbol}`;
      const asset = `${id}:${contract}`;
      const known = tokens.get(key);
      if (known && (known.contract !== contract || known.decimals !== token.decimals)) return 'token contract or decimals';
      if (symbols.has(asset) && symbols.get(asset) !== token.symbol) return 'token symbol';
      tokens.set(key, { contract, decimals: token.decimals });
      symbols.set(asset, token.symbol);
    }
  }
  return null;
}

// Returns null unless every record carries a usable id and a known status.
function parseDeposits(body) {
  if (!isObject(body) || !Array.isArray(body.items)) return null;
  const valid = body.items.every(item => isObject(item)
    && isPositiveInteger(item.deposit_id)
    && DEPOSIT_STATUSES.has(item.status)
    && (item.status !== 'credited' || (isPositiveInteger(item.credited_units) && isPositiveInteger(item.credited_cu))));
  return valid ? body.items : null;
}

// Honors the requested chain and token exactly; only unspecified choices fall back to Base, then USDC.
function selectDepositOption(networks, chain, token) {
  const options = networks
    .flatMap(network => network.tokens.map(tok => ({ network, token: tok })))
    .filter(option => (!chain || option.network.chain === chain) && (!token || option.token.symbol === token));
  const isBase = option => option.network.chain === 'base_mainnet';
  const isUsdc = option => option.token.symbol === 'USDC';
  return options.find(option => isBase(option) && isUsdc(option))
    ?? options.find(isBase)
    ?? options.find(isUsdc)
    ?? options[0]
    ?? null;
}

function describeNetworks(networks) {
  return networks.map(network => `${network.chain} (${network.tokens.map(t => t.symbol).join(', ')})`).join('; ');
}

function describeX402Status(x402) {
  if (x402.status === 'available') {
    return `x402 is available for this amount: an authorized Base USDC x402 client can pay ${x402.purchase_url}. ${X402_BENEFICIARY_NOTE}`;
  }
  if (x402.status === 'not_checked') return 'x402 was not checked. Pass amount_usd to check it for a specific amount.';
  return `x402 cannot be recommended for this amount (status=${x402.status}, reason=${x402.reason}). Use the on-chain transfer.`;
}

export function createBillingHandlers({ validateAgainstSchema, invalidArgs, requestJson, toolResultFromResponse }) {
  async function handleGetBalance(args, ctx) {
    const schemaErr = validateAgainstSchema(args, getBalanceSchema);
    if (schemaErr) return invalidArgs(schemaErr);

    const res = await requestJson(`${API_BASE}/account`, ctx);
    if (!res.ok) return toolResultFromResponse('get_balance', res);
    const account = parseAccount(res.body);
    if (!account) return invalidUpstream('get_balance', 'invalid balance or key quota');

    // A per-key lifetime cap can run out before the account balance does.
    const usableCu = account.exhausted ? 0 : Math.max(0, Math.min(account.balance_cu, account.key.cu_cap_remaining ?? Infinity));
    const estimatedHoursRemaining = args.estimated_cu_per_hour
      ? Number((usableCu / args.estimated_cu_per_hour).toFixed(2))
      : null;
    let nextAction = null;
    if (account.exhausted) nextAction = 'call_get_topup_invoice';
    else if (account.key_cap_exhausted) nextAction = 'create_new_key';
    const summary = { ...account, estimated_hours_remaining: estimatedHoursRemaining, next_action: nextAction };

    const lines = [
      `Plan: ${account.plan ?? 'unknown'} | Balance: USD ${account.balance_usd} (${account.balance_units} units / ${account.balance_cu} CU)`,
    ];
    if (estimatedHoursRemaining !== null) {
      lines.push(`Estimated time left at ${args.estimated_cu_per_hour} CU/h: about ${estimatedHoursRemaining} hours`);
    }
    if (nextAction === 'call_get_topup_invoice') {
      lines.push('The balance is exhausted. Call get_topup_invoice for the deposit address and a transfer note to hand to a human payer.');
    } else if (nextAction === 'create_new_key') {
      lines.push('The lifetime CU cap of this key is used up. A top-up does not lift it; create a new key in the console.');
    }
    return textResult(lines.join('\n'), summary, { status: res.status });
  }

  // Latest known deposit id, so a transfer credited before wait_for_topup runs is still detected.
  // Returns null when it cannot be read: a guessed 0 would report an old deposit as the new payment.
  async function readDepositBaseline(ctx) {
    try {
      const res = await requestJson(`${DEPOSITS_URL}?limit=1`, ctx);
      const items = res.ok ? parseDeposits(res.body) : null;
      if (!items) return null;
      return items.reduce((max, item) => Math.max(max, item.deposit_id), 0);
    } catch {
      return null;
    }
  }

  async function handleGetTopupInvoice(args, ctx) {
    const schemaErr = validateAgainstSchema(args, getTopupInvoiceSchema);
    if (schemaErr) return invalidArgs(schemaErr);
    if (args.chain !== undefined && !CHAIN_RE.test(args.chain)) {
      return invalidArgs('chain must be a lowercase slug such as base_mainnet (a-z, 0-9 and _ only)');
    }
    const amountMicroUsd = args.amount_usd === undefined ? null : parseMicroUsd(args.amount_usd);
    if (args.amount_usd !== undefined && amountMicroUsd === null) {
      return invalidArgs('amount_usd must be a USD decimal string greater than 0 with at most 6 decimal places');
    }

    const res = await requestJson(`${API_BASE}/topup/deposit-address`, ctx);
    if (!res.ok) return toolResultFromResponse('get_topup_invoice', res);
    const invalidField = findInvalidDepositField(res.body);
    if (invalidField) return invalidUpstream('get_topup_invoice', `missing or malformed ${invalidField}`);

    const { address, min_deposit_usd: minDepositUsd = null, networks } = res.body;
    const selected = selectDepositOption(networks, args.chain, args.token);
    if (!selected) {
      return invalidArgs(`No open deposit option matches chain=${args.chain ?? 'any'}, token=${args.token ?? 'any'}. Available: ${describeNetworks(networks)}`);
    }
    const { network, token } = selected;
    const scale = 10n ** BigInt(token.decimals - USD_DECIMALS);
    const amountRaw = amountMicroUsd === null ? null : amountMicroUsd * scale;
    const tokenMinimum = BigInt(token.min_amount_raw);
    const usdMinimumRaw = minDepositUsd === null ? 0n : parseMicroUsd(minDepositUsd) * scale;
    const minimum = usdMinimumRaw > tokenMinimum ? usdMinimumRaw : tokenMinimum;
    const minimumText = `${formatTokenAmount(minimum, token.decimals)} ${token.symbol} (raw ${minimum})`;
    if (amountRaw !== null && amountRaw < minimum) {
      return invalidArgs(`amount_usd (${args.amount_usd}) is below the minimum deposit of ${minimumText}`);
    }

    const [baselineDepositId, x402] = await Promise.all([
      readDepositBaseline(ctx),
      amountMicroUsd === null
        ? { ...describeX402(), status: 'not_checked', reason: 'amount_usd_required' }
        : quoteX402(amountMicroUsd, { requestJson, ctx }),
    ]);

    const recommended = {
      chain: network.chain,
      chain_id: network.chain_id,
      name: network.name,
      typical_credit_seconds: network.typical_credit_seconds ?? null,
      token: token.symbol,
      contract: token.contract,
      decimals: token.decimals,
      min_amount_raw: token.min_amount_raw,
      amount_raw: amountRaw === null ? null : amountRaw.toString(),
    };
    const handoffMessage = [
      'Please send the stablecoin below to this dedicated BlockVectra deposit address. It is credited automatically after on-chain confirmation, and the balance does not expire.',
      `Deposit address (EVM): ${address}`,
      `Network: ${network.name} (${network.chain} / chainId ${network.chain_id})`,
      `Token: ${token.symbol}, contract ${token.contract}`,
      ...(KNOWN_TOKENS.has(`${network.chain_id}:${token.symbol}`) ? [] : [
        'This contract has not been independently verified. Confirm the network and contract before sending.',
      ]),
      ...(amountRaw === null ? [] : [`Amount: ${args.amount_usd} ${token.symbol} (raw ${amountRaw})`]),
      `Minimum deposit: ${minimumText}`,
      ...(usdMinimumRaw > tokenMinimum ? [`The USD minimum of ${minDepositUsd} exceeds the token minimum (min_amount_raw: ${token.min_amount_raw}).`] : []),
      `The account owner can verify the address in the console: ${CONSOLE_BILLING_URL}`,
    ].join('\n');
    const nextStep = baselineDepositId === null
      ? 'The deposit history could not be read, so no wait_args are given. After the transfer, call wait_for_topup with the payment tx_hash.'
      : `After the transfer, call wait_for_topup with min_deposit_id=${baselineDepositId}, or with the payment tx_hash.`;

    const payload = {
      address,
      min_deposit_usd: minDepositUsd,
      deposits_url: DEPOSITS_URL,
      console_billing_url: CONSOLE_BILLING_URL,
      recommended,
      networks,
      wait_args: baselineDepositId === null ? null : { min_deposit_id: baselineDepositId },
      handoff_message: handoffMessage,
      x402_endpoint: X402_PURCHASE_ENDPOINT,
      x402,
      next_step: nextStep,
    };
    return textResult(`${handoffMessage}\n\n${nextStep}\n${describeX402Status(x402)}\n`, payload, { status: res.status });
  }

  async function buildCreditedResult(deposit, attempts, ctx) {
    let account = null;
    try {
      const res = await requestJson(`${API_BASE}/account`, ctx);
      if (res.ok) account = parseAccount(res.body);
    } catch {
      account = null;
    }
    const readyToRetry = account !== null && !account.exhausted && !account.key_cap_exhausted;
    const body = {
      credited: true,
      status: 'credited',
      ready_to_retry: readyToRetry,
      attempts,
      deposit,
      balance_units: account?.balance_units ?? null,
      balance_usd: account?.balance_usd ?? null,
      balance_cu: account?.balance_cu ?? null,
      message: readyToRetry
        ? 'The top-up is credited and the balance is positive. Retry the original request now.'
        : 'The top-up is credited, but a usable balance is not confirmed for this key yet. Call get_balance before retrying the original request.',
    };
    return textResult(body.message, body);
  }

  async function handleWaitForTopup(args, ctx) {
    const schemaErr = validateAgainstSchema(args, waitForTopupSchema);
    if (schemaErr) return invalidArgs(schemaErr);
    if (args.tx_hash !== undefined && args.min_deposit_id !== undefined) {
      return invalidArgs('Pass either tx_hash or min_deposit_id, never both');
    }
    if (args.tx_hash !== undefined && !TX_HASH_RE.test(args.tx_hash)) {
      return invalidArgs('tx_hash must be a 0x-prefixed 64-digit hexadecimal transaction hash');
    }

    const timeoutSeconds = args.timeout_seconds ?? 45;
    const pollIntervalSeconds = args.poll_interval_seconds ?? 5;
    const sleepImpl = ctx.sleepImpl || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    const nowImpl = ctx.nowImpl || (() => Date.now());
    const txHash = args.tx_hash?.toLowerCase();
    const depositsUrl = txHash ? `${DEPOSITS_URL}?tx_hash=${txHash}&limit=10` : `${DEPOSITS_URL}?limit=10`;

    const deadlineMs = nowImpl() + timeoutSeconds * 1000;
    const maxAttempts = Math.ceil(timeoutSeconds / pollIntervalSeconds) + 2;
    // Clamp each request to the remaining window so the whole call stays below the MCP client timeout.
    const requestCtx = (floorMs) => {
      const remainingMs = deadlineMs - nowImpl();
      return { ...ctx, timeoutMs: Math.min(ctx.timeoutMs, remainingMs > 0 ? Math.max(1000, remainingMs) : floorMs) };
    };
    const pause = async () => {
      const remainingMs = deadlineMs - nowImpl();
      if (remainingMs <= 0) return false;
      await sleepImpl(Math.min(pollIntervalSeconds * 1000, remainingMs));
      return true;
    };

    let baselineId = args.min_deposit_id ?? null;
    const pendingAtStart = new Set();
    let attempts = 0;
    let historyRead = false;
    let lastProcessing = null;
    let lastTransientError = null;

    while (attempts < maxAttempts) {
      if (attempts > 0 && deadlineMs - nowImpl() <= 0) break;
      attempts += 1;
      let res = null;
      try {
        res = await requestJson(depositsUrl, requestCtx(1000));
      } catch {
        lastTransientError = 'network_error';
      }
      if (res && !res.ok) {
        if (res.status !== 429 && res.status < 500) return toolResultFromResponse('wait_for_topup', res);
        lastTransientError = `http_${res.status}`;
      }
      if (!res?.ok) {
        if (!(await pause())) break;
        continue;
      }

      const items = parseDeposits(res.body);
      if (!items) return invalidUpstream('wait_for_topup', 'malformed deposit list');
      historyRead = true;
      lastTransientError = null;

      // Without a baseline, only deposits that are still pending now or appear later count as this top-up.
      if (baselineId === null && !txHash) {
        baselineId = items.reduce((max, item) => Math.max(max, item.deposit_id), 0);
        for (const item of items) if (item.status === 'processing') pendingAtStart.add(item.deposit_id);
      }
      const candidates = txHash
        ? items.filter(item => typeof item.tx_hash === 'string' && item.tx_hash.toLowerCase() === txHash)
        : items.filter(item => item.deposit_id > baselineId || pendingAtStart.has(item.deposit_id));

      const credited = candidates.find(item => item.status === 'credited');
      if (credited) return buildCreditedResult(credited, attempts, requestCtx(3000));

      lastProcessing = candidates.find(item => item.status === 'processing') ?? null;
      const rejected = candidates.find(item => item.status === 'not_credited');
      if (rejected && !lastProcessing) {
        const reason = ['below_minimum', 'large_amount'].includes(rejected.reason) ? rejected.reason : 'other';
        const body = {
          credited: false,
          status: 'not_credited',
          reason,
          attempts,
          deposit: {
            deposit_id: rejected.deposit_id, status: rejected.status, reason,
            tx_hash: typeof rejected.tx_hash === 'string' && TX_HASH_RE.test(rejected.tx_hash) ? rejected.tx_hash : null,
          },
          message: `The deposit was detected but not credited (reason=${reason}). Check it against the minimum deposit or contact support.`,
        };
        return textResult(body.message, body, { isError: true });
      }
      if (!(await pause())) break;
    }

    let status = 'unknown';
    let message = 'The deposit status could not be read during this wait. Do not send another payment because of this result; call wait_for_topup again later.';
    if (lastProcessing) {
      status = 'processing';
      message = 'The transfer was detected and is still being confirmed. Call wait_for_topup again with resume_args.';
    } else if (historyRead) {
      status = 'pending';
      message = 'No new top-up was detected during this wait. If the transfer was already sent, call wait_for_topup again with its tx_hash; otherwise call get_topup_invoice for the deposit address.';
    }
    let resumeArgs = null;
    if (txHash) resumeArgs = { tx_hash: args.tx_hash };
    else if (TX_HASH_RE.test(lastProcessing?.tx_hash)) resumeArgs = { tx_hash: lastProcessing.tx_hash };
    else if (baselineId !== null) resumeArgs = { min_deposit_id: baselineId };
    const body = {
      credited: false,
      timed_out: true,
      status,
      attempts,
      baseline_deposit_id: baselineId,
      resume_args: resumeArgs,
      latest_processing: lastProcessing,
      last_transient_error: lastTransientError,
      message,
    };
    return textResult(message, body, { isError: !historyRead });
  }

  return {
    get_balance: handleGetBalance,
    get_topup_invoice: handleGetTopupInvoice,
    wait_for_topup: handleWaitForTopup,
  };
}
