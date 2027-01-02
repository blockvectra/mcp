// Local on-chain memory and billing tools: call the BlockVectra Data API, JSON-RPC, Account and Top-up API directly.
// They coexist with the remote bridge: tools/list responses include them, and tools/call for them is handled locally.

import {
  BILLING_TOOLS,
  buildTopupGuidance,
  createBillingHandlers,
  formatTopupGuidanceText,
} from './billing-tools.js';
import {
  HYPERCORE_TOOLS,
  createHyperCoreHandlers,
} from './hypercore-tools.js';

export {
  API_BASE,
  BILLING_TOOLS,
  CONSOLE_BILLING_URL,
  UNITS_PER_USD,
  X402_PURCHASE_ENDPOINT,
  buildTopupGuidance,
  formatTopupGuidanceText,
  formatUnitsToUsd,
} from './billing-tools.js';
export { HYPERCORE_TOOLS, parseHyperCoreHeaders } from './hypercore-tools.js';

export const DATA_API_BASE = 'https://api.blockvectra.com/v1';
export const FREE_KEY_URL_HOSTED = 'https://blockvectra.com/get-api-key/?ref=mcp-hosted';
export const KEYLESS_HINT_LINE = `Tip: a free $3 API key (30M CU, no card required) unlocks the full Data API and historical state: ${FREE_KEY_URL_HOSTED}`;
export const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const RESPONSE_TOO_LARGE = 'Response body exceeds maximum allowed size';

const CHAIN_RE = /^[a-z0-9_]+$/;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_DATA_RE = /^0x[0-9a-fA-F]*$/;
const BLOCK_TAG_RE = /^(latest|earliest|pending|safe|finalized)$/;
const HEX_BLOCK_RE = /^0x[0-9a-fA-F]{1,16}$/;

const addressTransactionsSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['chain', 'address', 'from_block', 'to_block'],
  properties: {
    chain: { type: 'string', description: 'Chain slug (for example base_mainnet, bsc_mainnet, eth_mainnet)' },
    address: { type: 'string', description: '0x-prefixed 40-digit EVM address' },
    from_block: { type: 'integer', minimum: 0, description: 'First block (inclusive)' },
    to_block: { type: 'integer', minimum: 0, description: 'Last block (inclusive, window <= 100000 blocks)' },
    direction: { type: 'string', enum: ['from', 'to', 'any'], description: 'Default: any' },
    clamp: { type: 'boolean', description: 'Clamp an out-of-range window automatically (default false)' },
    limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Items per page, default 50' },
    cursor: { type: 'string', description: 'Pagination cursor: next_cursor of the previous page' },
  },
};

const addressTransfersSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['chain', 'address', 'from_block', 'to_block', 'standard'],
  properties: {
    chain: { type: 'string' },
    address: { type: 'string' },
    from_block: { type: 'integer', minimum: 0 },
    to_block: { type: 'integer', minimum: 0 },
    standard: { type: 'string', enum: ['erc20', 'erc721'], description: 'Token standard, required' },
    direction: { type: 'string', enum: ['in', 'out', 'any'] },
    token: { type: 'string', description: 'Optional: filter by token contract' },
    clamp: { type: 'boolean' },
    limit: { type: 'integer', minimum: 1, maximum: 200 },
    cursor: { type: 'string' },
  },
};

const archiveCallSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['chain', 'to', 'data', 'block'],
  properties: {
    chain: { type: 'string' },
    to: { type: 'string', description: 'Address of the called contract (0x-prefixed, 40 digits)' },
    data: { type: 'string', description: '0x-prefixed ABI calldata (0x for an empty call)' },
    block: { description: 'Block: decimal integer, 0x-prefixed hex or block tag (latest/earliest/...)' },
    from: { type: 'string', description: 'Optional: caller address' },
    value: { type: 'string', description: 'Optional: msg.value in wei as 0x-prefixed hex' },
  },
};

export const LOCAL_TOOLS = Object.freeze([
  {
    name: 'address_transactions',
    description: 'List the top-level transactions of an address (Data API). Covers major EVM chains such as BSC, Base and Ethereum, with direction, clamp and cursor pagination.',
    inputSchema: addressTransactionsSchema,
  },
  {
    name: 'address_transfers',
    description: 'List the ERC-20 or ERC-721 transfers of an address (Data API). standard is required (erc20|erc721); filters by token contract and direction.',
    inputSchema: addressTransfersSchema,
  },
  {
    name: 'archive_call',
    description: 'Run a read-only eth_call at a given historical block (JSON-RPC) to read past contract state.',
    inputSchema: archiveCallSchema,
  },
  ...BILLING_TOOLS,
  ...HYPERCORE_TOOLS,
]);

export const LOCAL_TOOL_NAMES = new Set(LOCAL_TOOLS.map(t => t.name));

function invalidArgs(message) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: { error: 'invalid_tool_arguments', message },
  };
}

function keylessError() {
  const message = `BLOCKVECTRA_API_KEY is required. Get a free $3 (30M CU) API key in 10 seconds, no card required: ${FREE_KEY_URL_HOSTED}`;
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: { error: 'api_key_required', message },
  };
}

function validateBase({ chain, address }, { requireAddress = true } = {}) {
  if (typeof chain !== 'string' || !CHAIN_RE.test(chain)) {
    return 'chain must be a lowercase slug such as base_mainnet (a-z, 0-9 and _ only)';
  }
  if (requireAddress) {
    if (typeof address !== 'string' || !ADDR_RE.test(address)) {
      return 'address must be a 0x-prefixed 40-digit hexadecimal EVM address';
    }
  }
  return null;
}

function validateBlockWindow({ from_block, to_block }) {
  if (!Number.isInteger(from_block) || from_block < 0) return 'from_block must be a non-negative integer';
  if (!Number.isInteger(to_block) || to_block < 0) return 'to_block must be a non-negative integer';
  if (to_block < from_block) return 'to_block must be >= from_block';
  return null;
}

function validateAgainstSchema(args, schema) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return 'arguments must be a JSON object';
  }
  const props = schema.properties;
  for (const key of Object.keys(args)) {
    if (!Object.prototype.hasOwnProperty.call(props, key)) {
      return `unsupported argument: ${key}`;
    }
  }
  for (const key of schema.required || []) {
    if (!(key in args)) return `missing required argument: ${key}`;
  }
  for (const [key, value] of Object.entries(args)) {
    const spec = props[key];
    if (value === undefined) continue;
    if (spec.type === 'string' && typeof value !== 'string') return `${key} must be a string`;
    if (spec.type === 'integer' && (!Number.isInteger(value) || value < (spec.minimum ?? -Infinity) || value > (spec.maximum ?? Infinity))) {
      return `${key} must be an integer${spec.minimum !== undefined ? ` (>= ${spec.minimum})` : ''}${spec.maximum !== undefined ? ` (<= ${spec.maximum})` : ''}`;
    }
    if (spec.type === 'boolean' && typeof value !== 'boolean') return `${key} must be a boolean`;
    if (spec.enum && !spec.enum.includes(value)) return `${key} must be one of ${spec.enum.join('|')}`;
  }
  return null;
}

function buildQueryString(params) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    qs.set(k, typeof v === 'boolean' ? String(v) : String(v));
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

const CONTENT_TYPES = new Set(['text', 'image', 'audio', 'resource', 'resource_link']);

// Redact decoded values at the output boundary, including JSON embedded in text blocks.
// Never edit the wire JSON before parsing it (a short key may occur in field names).
function redactOutput(output, apiKey) {
  if (!apiKey) return output;
  const escaped = JSON.stringify(apiKey).slice(1, -1);
  const marker = '[REDACTED]'.includes(apiKey) ? '***' : '[REDACTED]';
  function redact(value, contentBlock = false) {
    if (typeof value === 'string') {
      const text = escaped === apiKey ? value : value.replaceAll(escaped, marker);
      return text.replaceAll(apiKey, marker);
    }
    if (!value || typeof value !== 'object') return value;
    let copy = value;
    for (const key of Object.keys(value)) {
      // A one-character key such as "x" must not invalidate the MCP "text" discriminator.
      if (contentBlock && key === 'type' && CONTENT_TYPES.has(value.type)) continue;
      const next = redact(value[key], value === output.content);
      if (next === value[key]) continue;
      if (copy === value) copy = Array.isArray(value) ? value.slice() : { ...value };
      copy[key] = next;
    }
    return copy;
  }
  return redact(output);
}

async function cancelBody(source) {
  try {
    await source?.cancel?.();
  } catch {
    // Cancellation errors must not replace the safe request error.
  }
}

async function readResponseText(res, headers, maxResponseBytes) {
  const length = headers.get('content-length');
  if (headers.get('transfer-encoding') == null && /^\d+$/.test(length) && Number(length) > maxResponseBytes) {
    await cancelBody(res.body);
    throw new Error(RESPONSE_TOO_LARGE);
  }

  if (!res.body?.getReader) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxResponseBytes) throw new Error(RESPONSE_TOO_LARGE);
    return text;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let totalBytes = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      totalBytes += value.byteLength;
      if (totalBytes > maxResponseBytes) {
        await cancelBody(reader);
        throw new Error(RESPONSE_TOO_LARGE);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock?.();
  }
}

// Sends x-api-key only when apiKey is given; keyless calls (x402 quotes) must not carry it.
export async function requestJson(url, {
  apiKey,
  method = 'GET',
  body,
  accept = 'application/json',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl,
  maxResponseBytes = MAX_RESPONSE_BYTES,
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method,
      redirect: 'manual',
      headers: {
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
        accept,
      },
      body,
      signal: controller.signal,
    });
    if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') {
      await cancelBody(res.body);
      throw new Error('Unexpected HTTP redirect');
    }
    const headers = res.headers?.get ? res.headers : new Headers(res.headers);
    const text = await readResponseText(res, headers, maxResponseBytes);
    const hasBody = text.trim().length > 0;
    let parsed = {};
    if (hasBody) {
      try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
    }
    return { ok: res.ok, status: res.status, headers, hasBody, rawText: text, body: parsed };
  } finally {
    clearTimeout(timer);
  }
}

const PAYMENT_REQUIRED_REASONS = new Set([
  'balance_exhausted',
  'free_grant_exhausted',
  'insufficient_balance',
]);
const REMOTE_BILLING_ERROR_RE = /\bHTTP\s+402\b|-32020\b|\b(?:balance_exhausted|free_grant_exhausted|insufficient_balance)\b/i;

export function isPaymentRequiredResponse(response) {
  const { status, body } = response ?? {};
  if (status === 402) return true;
  if (!body || typeof body !== 'object') return false;
  const err = body.error;
  if (err?.code === -32020 || err?.code === 402 || err?.data?.status === 402) return true;
  const reason = typeof err === 'string' ? err : err?.data?.reason ?? err?.reason ?? err?.code;
  return typeof reason === 'string' && PAYMENT_REQUIRED_REASONS.has(reason.toLowerCase());
}

// Only documented scalar diagnostics may enter either rendering of a billing error.
function billingError(error) {
  const safe = {};
  if (typeof error?.code === 'string' || Number.isSafeInteger(error?.code)) safe.code = error.code;
  if (typeof error?.message === 'string') safe.message = error.message;
  if (typeof error?.reason === 'string') safe.reason = error.reason;
  const data = {};
  if (typeof error?.data?.reason === 'string') data.reason = error.data.reason;
  if (typeof error?.data?.retryable === 'boolean') data.retryable = error.data.retryable;
  if (Object.keys(data).length) safe.data = data;
  return safe;
}

function billingErrorBody(body) {
  if (typeof body?.error === 'string') return { error: body.error };
  if (body?.error) return { error: billingError(body.error) };
  return billingError(body);
}

export function appendPaymentRequiredGuidance(result) {
  if (!result || typeof result !== 'object') return result;
  if (result.structuredContent?.topup_guidance) return result;
  const guidanceText = formatTopupGuidanceText();
  const content = Array.isArray(result.content) ? result.content : [];
  const alreadyHasText = content.some(
    c => c && typeof c.text === 'string' && c.text.includes('get_topup_invoice'),
  );
  return {
    ...result,
    content: alreadyHasText ? content : [...content, { type: 'text', text: guidanceText }],
    structuredContent: {
      ...(result.structuredContent && typeof result.structuredContent === 'object' ? result.structuredContent : {}),
      topup_guidance: buildTopupGuidance(),
    },
  };
}

export function isPaymentRequiredToolResult(result) {
  if (!result || typeof result !== 'object') return false;
  if (isPaymentRequiredResponse(result.structuredContent) || isPaymentRequiredResponse({ body: result.structuredContent })) return true;
  if (!result.isError) return false;
  const texts = Array.isArray(result.content)
    ? result.content.map(c => (c && typeof c.text === 'string' ? c.text : '')).join('\n')
    : '';
  return REMOTE_BILLING_ERROR_RE.test(texts);
}

function toolResultFromResponse(label, { ok, status, body }) {
  const paymentRequired = !ok && isPaymentRequiredResponse({ status, body });
  if (paymentRequired || (!ok && Object.hasOwn(BILLING_HANDLERS, label))) body = billingErrorBody(body);
  const text = `${label} (HTTP ${status}):\n${JSON.stringify(body, null, 2)}`;
  const base = {
    isError: !ok,
    content: [{ type: 'text', text }],
    structuredContent: { status, body },
  };
  return paymentRequired ? appendPaymentRequiredGuidance(base) : base;
}

async function handleAddressTransactions(args, ctx) {
  const schemaErr = validateAgainstSchema(args, addressTransactionsSchema);
  if (schemaErr) return invalidArgs(schemaErr);
  const baseErr = validateBase(args);
  if (baseErr) return invalidArgs(baseErr);
  const winErr = validateBlockWindow(args);
  if (winErr) return invalidArgs(winErr);
  const url = `${DATA_API_BASE}/data/${args.chain}/addresses/${args.address}/transactions`
    + buildQueryString({
      from_block: args.from_block,
      to_block: args.to_block,
      direction: args.direction,
      clamp: args.clamp,
      limit: args.limit,
      cursor: args.cursor,
    });
  return toolResultFromResponse('address_transactions', await requestJson(url, ctx));
}

async function handleAddressTransfers(args, ctx) {
  const schemaErr = validateAgainstSchema(args, addressTransfersSchema);
  if (schemaErr) return invalidArgs(schemaErr);
  const baseErr = validateBase(args);
  if (baseErr) return invalidArgs(baseErr);
  const winErr = validateBlockWindow(args);
  if (winErr) return invalidArgs(winErr);
  if (args.token !== undefined && !ADDR_RE.test(args.token)) {
    return invalidArgs('token must be a 0x-prefixed 40-digit hexadecimal contract address');
  }
  const url = `${DATA_API_BASE}/data/${args.chain}/addresses/${args.address}/transfers`
    + buildQueryString({
      from_block: args.from_block,
      to_block: args.to_block,
      standard: args.standard,
      direction: args.direction,
      token: args.token,
      clamp: args.clamp,
      limit: args.limit,
      cursor: args.cursor,
    });
  return toolResultFromResponse('address_transfers', await requestJson(url, ctx));
}

function normalizeBlock(value) {
  if (typeof value === 'string') {
    if (BLOCK_TAG_RE.test(value)) return value;
    if (HEX_BLOCK_RE.test(value)) return value;
    return null;
  }
  if (Number.isInteger(value) && value >= 0) return `0x${value.toString(16)}`;
  return null;
}

async function handleArchiveCall(args, ctx) {
  const schemaErr = validateAgainstSchema(args, archiveCallSchema);
  if (schemaErr) return invalidArgs(schemaErr);
  if (!CHAIN_RE.test(args.chain)) return invalidArgs('chain must be a lowercase slug such as base_mainnet (a-z, 0-9 and _ only)');
  if (!ADDR_RE.test(args.to)) return invalidArgs('to must be a 0x-prefixed 40-digit hexadecimal contract address');
  if (typeof args.data !== 'string' || !HEX_DATA_RE.test(args.data)) {
    return invalidArgs('data must be 0x-prefixed hexadecimal calldata (pass "0x" for an empty call)');
  }
  if (args.from !== undefined && !ADDR_RE.test(args.from)) {
    return invalidArgs('from must be a 0x-prefixed 40-digit hexadecimal address');
  }
  if (args.value !== undefined && !HEX_BLOCK_RE.test(args.value)) {
    return invalidArgs('value must be a 0x-prefixed hexadecimal wei amount');
  }
  const block = normalizeBlock(args.block);
  if (!block) return invalidArgs('block must be a non-negative integer, 0x-prefixed hex or a block tag (latest/earliest/safe/finalized/pending)');

  const callObject = { to: args.to, data: args.data };
  if (args.from) callObject.from = args.from;
  if (args.value) callObject.value = args.value;

  const rpcBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'eth_call',
    params: [callObject, block],
  });
  const url = `${DATA_API_BASE}/${args.chain}`;
  const response = await requestJson(url, { ...ctx, method: 'POST', body: rpcBody });
  const label = 'archive_call';
  if (!response.ok) return toolResultFromResponse(label, response);
  const rpc = response.body;
  if (rpc && rpc.error) {
    if (isPaymentRequiredResponse(response)) return toolResultFromResponse(label, { ...response, ok: false });
    return {
      isError: true,
      content: [{ type: 'text', text: `${label} JSON-RPC error:\n${JSON.stringify(rpc.error, null, 2)}` }],
      structuredContent: { status: response.status, body: rpc },
    };
  }
  return {
    isError: false,
    content: [{ type: 'text', text: `${label} result (block=${block}):\n${JSON.stringify(rpc, null, 2)}` }],
    structuredContent: { status: response.status, body: rpc },
  };
}

const BILLING_HANDLERS = createBillingHandlers({
  validateAgainstSchema,
  invalidArgs,
  requestJson,
  toolResultFromResponse,
});

const HYPERCORE_HANDLERS = createHyperCoreHandlers({
  apiBase: DATA_API_BASE,
  validateAgainstSchema,
  invalidArgs,
  buildQueryString,
  requestJson,
  toolResultFromResponse,
});

const HANDLERS = {
  address_transactions: handleAddressTransactions,
  address_transfers: handleAddressTransfers,
  archive_call: handleArchiveCall,
  ...BILLING_HANDLERS,
  ...HYPERCORE_HANDLERS,
};

export async function callLocalTool(name, args, {
  apiKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  sleepImpl,
  nowImpl,
} = {}) {
  if (!LOCAL_TOOL_NAMES.has(name)) throw new Error(`unknown local tool: ${name}`);
  if (!apiKey) return keylessError();
  let result;
  try {
    result = await HANDLERS[name](args || {}, { apiKey, fetchImpl, timeoutMs, sleepImpl, nowImpl });
  } catch (err) {
    const message = err && err.name === 'AbortError'
      ? `${name}: request timed out (${timeoutMs}ms)`
      : `${name}: network error`;
    result = {
      isError: true,
      content: [{ type: 'text', text: message }],
      structuredContent: { error: 'request_failed', message },
    };
  }
  return redactOutput(result, apiKey);
}

function appendHintToContent(content) {
  if (!Array.isArray(content)) return content;
  return [...content, { type: 'text', text: KEYLESS_HINT_LINE }];
}

// Adds a one-line free-key hint for keyless clients. Only successful tools/call results get it, and only once.
export function appendKeylessHint(result) {
  if (!result || typeof result !== 'object') return result;
  if (result.isError) return result;
  const content = result.content;
  if (Array.isArray(content) && content.some(c => c && typeof c.text === 'string' && c.text.includes(FREE_KEY_URL_HOSTED))) {
    return result;
  }
  return { ...result, content: appendHintToContent(content) };
}

function remoteRpcError(error) {
  if (!isPaymentRequiredResponse({ body: { error } }) && !REMOTE_BILLING_ERROR_RE.test(error?.message ?? '')) {
    return error;
  }
  const safe = billingError(error);
  return {
    ...safe,
    message: [safe.message, formatTopupGuidanceText()].filter(Boolean).join('\n'),
    data: { ...safe.data, topup_guidance: buildTopupGuidance() },
  };
}

// Some MCP servers duplicate the structured error as a serialized response in a text block.
function remoteBillingText(text) {
  const start = text.search(/[{\[]/);
  if (start < 0) return text;
  try {
    return text.slice(0, start) + JSON.stringify(billingErrorBody(JSON.parse(text.slice(start))));
  } catch {
    return text;
  }
}

function remotePaymentError(result) {
  const { status, body, error } = result.structuredContent ?? {};
  return appendPaymentRequiredGuidance({
    isError: true,
    content: Array.isArray(result.content)
      ? result.content.filter(item => typeof item?.text === 'string').map(({ text }) => ({ type: 'text', text: remoteBillingText(text) }))
      : [],
    structuredContent: {
      ...(Number.isSafeInteger(status) ? { status } : {}),
      ...(body ? { body: billingErrorBody(body) } : {}),
      ...(error ? billingErrorBody({ error }) : {}),
    },
  });
}

export function createLocalToolsPolicy({ apiKey, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, local, remote, fail } = {}) {
  const pending = new Map(); // id -> { kind: 'list' | 'call', name? }
  const hasKey = !!apiKey;

  return {
    // Client to server: answer tools/call for local tools in place; mark tools/list so the local catalog can be merged.
    toServer(message) {
      if (!('method' in message)) return message;
      if (!('id' in message)) return message;
      if (message.method === 'tools/list') {
        pending.set(message.id, { kind: 'list' });
        return message;
      }
      if (message.method === 'tools/call') {
        const name = message.params?.name;
        if (typeof name === 'string' && LOCAL_TOOL_NAMES.has(name)) {
          // Handled locally, never forwarded to the remote server.
          void callLocalTool(name, message.params?.arguments || {}, { apiKey, fetchImpl, timeoutMs })
            .then(result => { local({ jsonrpc: '2.0', id: message.id, result }); })
            .catch(() => { fail && fail(); });
          return null; // not forwarded
        }
        pending.set(message.id, { kind: 'call' });
        return message;
      }
      return message;
    },
    // Keep JSON-RPC errors in their original envelope so callers can still match the request.
    toClient(message) {
      if ('method' in message) return message;
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if ('error' in message) {
        return { jsonrpc: message.jsonrpc, id: message.id, error: redactOutput(remoteRpcError(message.error), apiKey) };
      }
      if (entry?.kind === 'list' && message.result && Array.isArray(message.result.tools)) {
        const existing = new Set(message.result.tools.map(t => t?.name).filter(Boolean));
        const merged = [...message.result.tools];
        for (const t of LOCAL_TOOLS) if (!existing.has(t.name)) merged.push(t);
        return { ...message, result: { ...message.result, tools: merged } };
      }
      if ((entry?.kind === 'call' || message.result?.isError) && message.result) {
        let result = message.result;
        if (isPaymentRequiredToolResult(result)) result = remotePaymentError(result);
        else if (!hasKey) result = appendKeylessHint(result);
        result = redactOutput(result, apiKey);
        if (result !== message.result) {
          return { ...message, result };
        }
      }
      return message;
    },
    // Lets unit tests observe that pending entries are cleaned up (no leaks).
    pendingSize() { return pending.size; },
    cancel(id) { pending.delete(id); },
  };
}
