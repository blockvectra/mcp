// 本地「链上记忆」与商业化账单代付工具：直接调用 BlockVectra Data API / JSON-RPC / Account / Top-up API。
// 与远端桥接并存：tools/list 响应会追加这些工具；tools/call 命中本地工具时在本地直调。

import {
  BILLING_TOOLS,
  buildTopupGuidance,
  createBillingHandlers,
  formatTopupGuidanceText,
} from './billing-tools.js';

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

export const DATA_API_BASE = 'https://api.blockvectra.com/v1';
export const FREE_KEY_URL_HOSTED = 'https://blockvectra.com/get-api-key/?ref=mcp-hosted';
export const KEYLESS_HINT_LINE = `提示：配置免费 $3 API Key（30M CU，无需绑卡）即可解锁完整 Data API 与历史状态：${FREE_KEY_URL_HOSTED}`;
export const DEFAULT_TIMEOUT_MS = 30_000;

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
    chain: { type: 'string', description: '链 slug（如 base_mainnet / bsc_mainnet / eth_mainnet）' },
    address: { type: 'string', description: '0x 开头的 40 位 EVM 地址' },
    from_block: { type: 'integer', minimum: 0, description: '起始区块（含）' },
    to_block: { type: 'integer', minimum: 0, description: '结束区块（含，窗口 ≤ 100000）' },
    direction: { type: 'string', enum: ['from', 'to', 'any'], description: '默认 any' },
    clamp: { type: 'boolean', description: '是否自动夹取越界窗口（默认 false）' },
    limit: { type: 'integer', minimum: 1, maximum: 200, description: '每页返回条数，默认 50' },
    cursor: { type: 'string', description: '翻页游标，透传上一页 next_cursor' },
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
    standard: { type: 'string', enum: ['erc20', 'erc721'], description: '资产标准，必填' },
    direction: { type: 'string', enum: ['in', 'out', 'any'] },
    token: { type: 'string', description: '可选：按代币合约过滤' },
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
    to: { type: 'string', description: '被调用合约地址（0x40）' },
    data: { type: 'string', description: '0x 开头的 ABI calldata（可为空字符串 0x）' },
    block: { description: '历史区块：十进制整数、0x 十六进制或块标签（latest/earliest/...）' },
    from: { type: 'string', description: '可选：调用方地址' },
    value: { type: 'string', description: '可选：以 0x 十六进制表示的 msg.value（wei）' },
  },
};

export const LOCAL_TOOLS = Object.freeze([
  {
    name: 'address_transactions',
    description: '列出地址的顶层交易（Data API）。覆盖 BSC/Base/Ethereum 等主流 EVM 链，支持 direction/clamp/游标翻页。',
    inputSchema: addressTransactionsSchema,
  },
  {
    name: 'address_transfers',
    description: '列出地址的 ERC-20 或 ERC-721 转账（Data API）。standard 必填（erc20|erc721），支持按代币合约与方向过滤。',
    inputSchema: addressTransfersSchema,
  },
  {
    name: 'archive_call',
    description: '在指定历史区块执行只读 eth_call（JSON-RPC），用于读取旧区块的合约状态（链上记忆）。',
    inputSchema: archiveCallSchema,
  },
  ...BILLING_TOOLS,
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
  const message = `需要 BLOCKVECTRA_API_KEY。10 秒领取免费 $3（30M CU）API Key，无需绑卡：${FREE_KEY_URL_HOSTED}`;
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: { error: 'api_key_required', message },
  };
}

function validateBase({ chain, address }, { requireAddress = true } = {}) {
  if (typeof chain !== 'string' || !CHAIN_RE.test(chain)) {
    return 'chain 必须是形如 base_mainnet 的小写 slug（仅允许 a-z 0-9 _）';
  }
  if (requireAddress) {
    if (typeof address !== 'string' || !ADDR_RE.test(address)) {
      return 'address 必须是 0x 开头的 40 位十六进制 EVM 地址';
    }
  }
  return null;
}

function validateBlockWindow({ from_block, to_block }) {
  if (!Number.isInteger(from_block) || from_block < 0) return 'from_block 必须是非负整数';
  if (!Number.isInteger(to_block) || to_block < 0) return 'to_block 必须是非负整数';
  if (to_block < from_block) return 'to_block 必须 ≥ from_block';
  return null;
}

function validateAgainstSchema(args, schema) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return '参数必须是 JSON 对象';
  }
  const props = schema.properties;
  for (const key of Object.keys(args)) {
    if (!Object.prototype.hasOwnProperty.call(props, key)) {
      return `不支持的参数：${key}`;
    }
  }
  for (const key of schema.required || []) {
    if (!(key in args)) return `缺少必填参数：${key}`;
  }
  for (const [key, value] of Object.entries(args)) {
    const spec = props[key];
    if (value === undefined) continue;
    if (spec.type === 'string' && typeof value !== 'string') return `${key} 必须是字符串`;
    if (spec.type === 'integer' && (!Number.isInteger(value) || value < (spec.minimum ?? -Infinity) || value > (spec.maximum ?? Infinity))) {
      return `${key} 必须是整数${spec.minimum !== undefined ? `（≥${spec.minimum}）` : ''}${spec.maximum !== undefined ? `（≤${spec.maximum}）` : ''}`;
    }
    if (spec.type === 'boolean' && typeof value !== 'boolean') return `${key} 必须是布尔值`;
    if (spec.enum && !spec.enum.includes(value)) return `${key} 必须是 ${spec.enum.join('|')} 之一`;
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

async function requestJson(url, { apiKey, method = 'GET', body, timeoutMs, fetchImpl }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method,
      headers: {
        'x-api-key': apiKey,
        ...(body ? { 'content-type': 'application/json' } : {}),
        accept: 'application/json',
      },
      body,
      signal: controller.signal,
    });
    const text = await res.text();
    let parsed;
    if (text) {
      try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
    } else {
      parsed = {};
    }
    return { ok: res.ok, status: res.status, body: parsed };
  } finally {
    clearTimeout(timer);
  }
}

const PAYMENT_REQUIRED_REASONS = new Set([
  'balance_exhausted',
  'free_grant_exhausted',
  'insufficient_balance',
]);
const REMOTE_BILLING_ERROR_RE = /-32020|balance_exhausted|free_grant_exhausted/i;

export function isPaymentRequiredResponse({ status, body } = {}) {
  if (status === 402) return true;
  if (!body || typeof body !== 'object') return false;
  const err = body.error;
  if (err && typeof err === 'object') {
    if (err.code === -32020) return true;
    const reason = err.data?.reason ?? err.reason;
    if (typeof reason === 'string' && PAYMENT_REQUIRED_REASONS.has(reason.toLowerCase())) {
      return true;
    }
  }
  return false;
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
  if (result.structuredContent?.status === 402) return true;
  if (isPaymentRequiredResponse(result.structuredContent)) return true;
  if (!result.isError) return false;
  const texts = Array.isArray(result.content)
    ? result.content.map(c => (c && typeof c.text === 'string' ? c.text : '')).join('\n')
    : '';
  return REMOTE_BILLING_ERROR_RE.test(texts);
}

function toolResultFromResponse(label, { ok, status, body }) {
  const text = `${label}（HTTP ${status}）：\n${JSON.stringify(body, null, 2)}`;
  const base = {
    isError: !ok,
    content: [{ type: 'text', text }],
    structuredContent: { status, body },
  };
  if (!ok && isPaymentRequiredResponse({ status, body })) {
    return appendPaymentRequiredGuidance(base);
  }
  return base;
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
    return invalidArgs('token 必须是 0x 开头的 40 位十六进制合约地址');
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
  if (!CHAIN_RE.test(args.chain)) return invalidArgs('chain 必须是形如 base_mainnet 的小写 slug（仅允许 a-z 0-9 _）');
  if (!ADDR_RE.test(args.to)) return invalidArgs('to 必须是 0x 开头的 40 位十六进制合约地址');
  if (typeof args.data !== 'string' || !HEX_DATA_RE.test(args.data)) {
    return invalidArgs('data 必须是 0x 开头的十六进制 calldata（空调用请传 "0x"）');
  }
  if (args.from !== undefined && !ADDR_RE.test(args.from)) {
    return invalidArgs('from 必须是 0x 开头的 40 位十六进制地址');
  }
  if (args.value !== undefined && !HEX_BLOCK_RE.test(args.value)) {
    return invalidArgs('value 必须是 0x 开头的十六进制 wei 数值');
  }
  const block = normalizeBlock(args.block);
  if (!block) return invalidArgs('block 必须是非负整数、0x 十六进制或块标签（latest/earliest/safe/finalized/pending）');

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
    const base = {
      isError: true,
      content: [{ type: 'text', text: `${label} JSON-RPC 错误：\n${JSON.stringify(rpc.error, null, 2)}` }],
      structuredContent: { status: response.status, body: rpc },
    };
    return isPaymentRequiredResponse({ status: response.status, body: rpc })
      ? appendPaymentRequiredGuidance(base)
      : base;
  }
  return {
    isError: false,
    content: [{ type: 'text', text: `${label} 结果（block=${block}）：\n${JSON.stringify(rpc, null, 2)}` }],
    structuredContent: { status: response.status, body: rpc },
  };
}

const BILLING_HANDLERS = createBillingHandlers({
  validateAgainstSchema,
  invalidArgs,
  requestJson,
  toolResultFromResponse,
});

const HANDLERS = {
  address_transactions: handleAddressTransactions,
  address_transfers: handleAddressTransfers,
  archive_call: handleArchiveCall,
  ...BILLING_HANDLERS,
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
  try {
    return await HANDLERS[name](args || {}, { apiKey, fetchImpl, timeoutMs, sleepImpl, nowImpl });
  } catch (err) {
    const message = err && err.name === 'AbortError'
      ? `${name}：请求超时（${timeoutMs}ms）`
      : `${name}：网络错误`;
    return {
      isError: true,
      content: [{ type: 'text', text: message }],
      structuredContent: { error: 'request_failed', message },
    };
  }
}

function appendHintToContent(content) {
  if (!Array.isArray(content)) return content;
  return [...content, { type: 'text', text: KEYLESS_HINT_LINE }];
}

// 在桥接上为「无 Key」客户端追加 1 行零摩擦转化提示。只对 tools/call 成功结果追加，且只追加一次。
export function appendKeylessHint(result) {
  if (!result || typeof result !== 'object') return result;
  if (result.isError) return result;
  const content = result.content;
  if (Array.isArray(content) && content.some(c => c && typeof c.text === 'string' && c.text.includes(FREE_KEY_URL_HOSTED))) {
    return result;
  }
  return { ...result, content: appendHintToContent(content) };
}

export function createLocalToolsPolicy({ apiKey, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, local, remote, fail } = {}) {
  const pending = new Map(); // id -> { kind: 'list' | 'call', name? }
  const hasKey = !!apiKey;

  return {
    // 客户端 → 服务端：对 tools/call 的本地工具就地回复；对 tools/list 做记号以便合并本地工具目录。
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
          // 本地直调，不转发远端。
          void callLocalTool(name, message.params?.arguments || {}, { apiKey, fetchImpl, timeoutMs })
            .then(result => { local({ jsonrpc: '2.0', id: message.id, result }); })
            .catch(() => { fail && fail(); });
          return null; // 不再转发
        }
        pending.set(message.id, { kind: 'call' });
        return message;
      }
      return message;
    },
    // 服务端 → 客户端：将 tools/list 结果合并本地工具目录；对非本地的 tools/call 结果，在无 Key 模式下追加转化提示。
    toClient(message) {
      if ('method' in message || !('id' in message)) return message;
      const entry = pending.get(message.id);
      if (!entry) return message;
      pending.delete(message.id);
      if ('error' in message) return message;
      if (entry.kind === 'list' && message.result && Array.isArray(message.result.tools)) {
        const existing = new Set(message.result.tools.map(t => t?.name).filter(Boolean));
        const merged = [...message.result.tools];
        for (const t of LOCAL_TOOLS) if (!existing.has(t.name)) merged.push(t);
        return { ...message, result: { ...message.result, tools: merged } };
      }
      if (entry.kind === 'call' && message.result) {
        let result = message.result;
        if (hasKey && isPaymentRequiredToolResult(result)) {
          result = appendPaymentRequiredGuidance(result);
        }
        if (!hasKey) {
          result = appendKeylessHint(result);
        }
        if (result !== message.result) {
          return { ...message, result };
        }
      }
      return message;
    },
    // 允许单测注入并观察 pending 集合清理（避免泄漏）。
    pendingSize() { return pending.size; },
    cancel(id) { pending.delete(id); },
  };
}
