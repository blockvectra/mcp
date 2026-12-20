// 商业化账单与免登录代付工具：直连 BlockVectra /v1/account 与 /v1/topup/* 真实端点。

export const API_BASE = 'https://api.blockvectra.com/v1';
export const CONSOLE_PAY_BASE = 'https://console.blockvectra.com/pay/';
export const X402_PURCHASE_ENDPOINT = 'https://api.blockvectra.com/v1/topup/x402/purchase';
export const UNITS_PER_USD = 10_000;

const CHAIN_RE = /^[a-z0-9_]{2,40}$/;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const AMOUNT_USD_RE = /^(?:0|[1-9]\d{0,6})(?:\.\d{1,6})?$/;

const getBalanceSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    estimated_cu_per_hour: {
      type: 'integer',
      minimum: 1,
      description: '可选：按当前任务的每小时 CU 消耗估算剩余可用小时数',
    },
  },
};

const getTopupInvoiceSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    chain: {
      type: 'string',
      description: '可选：首选充值链 slug（如 base_mainnet / arb_mainnet / bsc_mainnet / eth_mainnet）',
    },
    token: {
      type: 'string',
      enum: ['USDC', 'USDT', 'USDG'],
      description: '可选：首选稳定币符号（USDC | USDT | USDG）',
    },
    amount_usd: {
      type: 'string',
      description: '可选：建议充值美元金额（如 "5" 或 "20.00"），仅用于生成代付页提示金额',
    },
  },
};

const waitForTopupSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tx_hash: {
      type: 'string',
      description: '可选：0x 开头的 64 位链上交易哈希，传入时只跟踪该笔充值',
    },
    min_deposit_id: {
      type: 'integer',
      minimum: 0,
      description: '可选：仅跟踪 deposit_id 严格大于该值的新充值记录',
    },
    timeout_seconds: {
      type: 'integer',
      minimum: 1,
      maximum: 120,
      description: '可选：最大等待秒数（1-120，默认 60）',
    },
    poll_interval_seconds: {
      type: 'integer',
      minimum: 1,
      maximum: 15,
      description: '可选：轮询间隔秒数（1-15，默认 5）',
    },
  },
};

export const BILLING_TOOLS = Object.freeze([
  {
    name: 'get_balance',
    description: '免费查询当前 API Key 的余额（units/USD/CU）、套餐状态、限速与预估剩余可用时长（调用 GET /v1/account，不消耗 CU）。',
    inputSchema: getBalanceSchema,
  },
  {
    name: 'get_topup_invoice',
    description: '获取专属链上充值地址、支持网络与 min_amount_raw，并生成可一键转发给人类资方或手机钱包的免登录代付页链接（console.blockvectra.com/pay/）。',
    inputSchema: getTopupInvoiceSchema,
  },
  {
    name: 'wait_for_topup',
    description: '轮询确认链上充值入账（GET /v1/topup/deposits + GET /v1/account），到账后立即返回最新余额并提示恢复调用。',
    inputSchema: waitForTopupSchema,
  },
]);

export function formatUnitsToUsd(balanceUnits) {
  if (typeof balanceUnits !== 'number' || !Number.isFinite(balanceUnits)) return null;
  const negative = balanceUnits < 0;
  const absUnits = Math.abs(Math.trunc(balanceUnits));
  const whole = Math.floor(absUnits / UNITS_PER_USD);
  const frac = String(absUnits % UNITS_PER_USD).padStart(4, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

export function buildPublicPayUrl({ address, chain, token, amountUsd, ref = 'mcp-invoice' }) {
  const url = new URL(CONSOLE_PAY_BASE);
  url.searchParams.set('addr', address);
  if (chain && CHAIN_RE.test(chain)) url.searchParams.set('chain', chain);
  if (token) url.searchParams.set('token', String(token).toUpperCase());
  if (amountUsd && AMOUNT_USD_RE.test(amountUsd) && Number(amountUsd) > 0) {
    url.searchParams.set('amount', amountUsd);
  }
  if (ref) url.searchParams.set('ref', ref);
  return url.toString();
}

export function buildTopupGuidance() {
  return {
    reason: 'balance_exhausted',
    next_steps: [
      '调用 get_topup_invoice 获取专属充值地址与免登录代付页链接（console.blockvectra.com/pay/），可直接转发给人类资方或使用手机钱包扫码支付（$0.01 起充，余额永不过期）。',
      '完成转账后调用 wait_for_topup 等待链上入账确认，到账后原 API Key 自动解锁恢复调用。',
      `若环境已开启 x402 按次微支付，也可通过 Base / USDC 调用 ${X402_PURCHASE_ENDPOINT}。`,
    ],
    recommended_tools: ['get_topup_invoice', 'wait_for_topup'],
    x402_endpoint: X402_PURCHASE_ENDPOINT,
  };
}

export function formatTopupGuidanceText() {
  const g = buildTopupGuidance();
  return [
    '余额不足（HTTP 402），建议按以下路径自助恢复：',
    `1) ${g.next_steps[0]}`,
    `2) ${g.next_steps[1]}`,
    `3) ${g.next_steps[2]}`,
  ].join('\n');
}

function selectRecommendedNetwork(networks, preferredChain, preferredToken) {
  if (!Array.isArray(networks) || networks.length === 0) return null;
  const wantToken = preferredToken ? preferredToken.toUpperCase() : null;
  const pickToken = (net) => {
    if (!Array.isArray(net.tokens) || net.tokens.length === 0) return null;
    if (wantToken) {
      const exact = net.tokens.find(t => String(t.symbol).toUpperCase() === wantToken);
      if (exact) return exact;
    }
    return net.tokens.find(t => String(t.symbol).toUpperCase() === 'USDC') || net.tokens[0];
  };

  if (preferredChain) {
    const matched = networks.find(n => n.chain === preferredChain);
    if (matched) {
      const tok = pickToken(matched);
      if (tok) return { network: matched, token: tok };
    }
  }
  const baseNet = networks.find(n => n.chain === 'base_mainnet');
  if (baseNet) {
    const tok = pickToken(baseNet);
    if (tok) return { network: baseNet, token: tok };
  }
  for (const net of networks) {
    const tok = pickToken(net);
    if (tok) return { network: net, token: tok };
  }
  return null;
}

export function createBillingHandlers({ validateAgainstSchema, invalidArgs, requestJson, toolResultFromResponse }) {
  async function handleGetBalance(args, ctx) {
    const schemaErr = validateAgainstSchema(args, getBalanceSchema);
    if (schemaErr) return invalidArgs(schemaErr);

    const res = await requestJson(`${API_BASE}/account`, ctx);
    if (!res.ok) return toolResultFromResponse('get_balance', res);

    const body = res.body || {};
    const balanceUnits = typeof body.balance_units === 'number' ? body.balance_units : null;
    const balanceCu = typeof body.balance_cu === 'number' ? body.balance_cu : null;
    const balanceUsd = formatUnitsToUsd(balanceUnits);
    const exhausted = (balanceUnits !== null && balanceUnits <= 0) || (balanceCu !== null && balanceCu <= 0);
    const estimatedHoursRemaining =
      args.estimated_cu_per_hour && balanceCu !== null
        ? Number((Math.max(0, balanceCu) / args.estimated_cu_per_hour).toFixed(2))
        : null;

    const summary = {
      key_id: body.key_id ?? null,
      plan: body.plan ?? null,
      balance_units: balanceUnits,
      balance_usd: balanceUsd,
      balance_cu: balanceCu,
      balance_as_of_age_ms: body.balance_as_of_age_ms ?? null,
      key: body.key ?? null,
      estimated_hours_remaining: estimatedHoursRemaining,
      exhausted,
      next_action: exhausted ? 'call_get_topup_invoice' : null,
    };

    const lines = [
      `get_balance（HTTP ${res.status}）：`,
      `套餐：${summary.plan ?? 'unknown'} | 余额：$${balanceUsd ?? '—'}（${balanceUnits ?? '—'} units / ${balanceCu ?? '—'} CU）`,
    ];
    if (estimatedHoursRemaining !== null) {
      lines.push(`按 ${args.estimated_cu_per_hour} CU/h 估算剩余可用时长：约 ${estimatedHoursRemaining} 小时`);
    }
    if (exhausted) {
      lines.push('当前余额已耗尽，请调用 get_topup_invoice 获取免登录代付页链接并转发给人类资方完成充值。');
    }
    lines.push(JSON.stringify(summary, null, 2));

    return {
      isError: false,
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: { status: res.status, body: summary },
    };
  }

  async function handleGetTopupInvoice(args, ctx) {
    const schemaErr = validateAgainstSchema(args, getTopupInvoiceSchema);
    if (schemaErr) return invalidArgs(schemaErr);
    if (args.chain !== undefined && !CHAIN_RE.test(args.chain)) {
      return invalidArgs('chain 必须是形如 base_mainnet 的小写 slug（仅允许 a-z 0-9 _）');
    }
    if (args.amount_usd !== undefined) {
      if (!AMOUNT_USD_RE.test(args.amount_usd) || Number(args.amount_usd) <= 0) {
        return invalidArgs('amount_usd 必须是大于 0 的合法美元金额字符串（最多 6 位小数）');
      }
    }

    const res = await requestJson(`${API_BASE}/topup/deposit-address`, ctx);
    if (!res.ok) return toolResultFromResponse('get_topup_invoice', res);

    const body = res.body || {};
    const address = typeof body.address === 'string' ? body.address : '';
    const networks = Array.isArray(body.networks) ? body.networks : [];
    const selected = selectRecommendedNetwork(networks, args.chain, args.token);

    const payUrl = address
      ? buildPublicPayUrl({
          address,
          chain: selected?.network.chain ?? args.chain,
          token: selected?.token.symbol ?? args.token,
          amountUsd: args.amount_usd,
        })
      : null;

    const recommended = selected
      ? {
          chain: selected.network.chain,
          chain_id: selected.network.chain_id,
          name: selected.network.name,
          typical_credit_seconds: selected.network.typical_credit_seconds,
          token: selected.token.symbol,
          contract: selected.token.contract,
          decimals: selected.token.decimals,
          min_amount_raw: selected.token.min_amount_raw,
        }
      : null;

    const handoffMessage = payUrl
      ? [
          `请打开免登录代付页为 BlockVectra API Key 充值（无需登录，到账自动解锁）：${payUrl}`,
          recommended
            ? `推荐网络：${recommended.name}（${recommended.chain} / chainId ${recommended.chain_id}） · 币种：${recommended.token} · 最低起充：$${body.min_deposit_usd ?? '0.01'}`
            : `最低起充：$${body.min_deposit_usd ?? '0.01'}`,
          `收款地址：${address}`,
        ].join('\n')
      : '当前暂无可用的链上充值地址。';

    const payload = {
      address,
      min_deposit_usd: body.min_deposit_usd ?? null,
      deposits_url: body.deposits_url ?? `${API_BASE}/topup/deposits`,
      pay_url: payUrl,
      recommended,
      networks,
      handoff_message: handoffMessage,
      x402_endpoint: X402_PURCHASE_ENDPOINT,
      next_step: '完成链上转账后，调用 wait_for_topup 等待入账并自动恢复调用。',
    };

    return {
      isError: false,
      content: [
        {
          type: 'text',
          text: `${handoffMessage}\n\n${JSON.stringify(payload, null, 2)}`,
        },
      ],
      structuredContent: { status: res.status, body: payload },
    };
  }

  async function handleWaitForTopup(args, ctx) {
    const schemaErr = validateAgainstSchema(args, waitForTopupSchema);
    if (schemaErr) return invalidArgs(schemaErr);
    if (args.tx_hash !== undefined && !TX_HASH_RE.test(args.tx_hash)) {
      return invalidArgs('tx_hash 必须是 0x 开头的 64 位十六进制交易哈希');
    }

    const timeoutSeconds = args.timeout_seconds ?? 60;
    const pollIntervalSeconds = args.poll_interval_seconds ?? 5;
    const sleepImpl = ctx.sleepImpl || ((ms) => new Promise(resolve => setTimeout(resolve, ms)));
    const nowImpl = ctx.nowImpl || (() => Date.now());

    const buildDepositsUrl = () => {
      if (args.tx_hash) {
        return `${API_BASE}/topup/deposits?tx_hash=${encodeURIComponent(args.tx_hash)}&limit=10`;
      }
      return `${API_BASE}/topup/deposits?limit=10`;
    };

    let baselineId = typeof args.min_deposit_id === 'number' ? args.min_deposit_id : null;
    const deadlineMs = nowImpl() + timeoutSeconds * 1000;
    let attempts = 0;
    let lastProcessing = null;

    while (true) {
      attempts += 1;
      const depRes = await requestJson(buildDepositsUrl(), ctx);
      if (!depRes.ok) return toolResultFromResponse('wait_for_topup', depRes);

      const items = Array.isArray(depRes.body?.items) ? depRes.body.items : [];

      if (baselineId === null && !args.tx_hash) {
        const processing = items.find(item => item && item.status === 'processing');
        if (processing && typeof processing.deposit_id === 'number') {
          baselineId = processing.deposit_id - 1;
          lastProcessing = processing;
        } else {
          const maxId = items.reduce(
            (acc, item) => (typeof item?.deposit_id === 'number' && item.deposit_id > acc ? item.deposit_id : acc),
            0,
          );
          baselineId = maxId;
        }
      }

      const candidates = args.tx_hash
        ? items.filter(item => typeof item?.tx_hash === 'string' && item.tx_hash.toLowerCase() === args.tx_hash.toLowerCase())
        : items.filter(item => typeof item?.deposit_id === 'number' && item.deposit_id > baselineId);

      const credited = candidates.find(item => item.status === 'credited');
      if (credited) {
        let account = null;
        try {
          const accRes = await requestJson(`${API_BASE}/account`, ctx);
          if (accRes.ok) account = accRes.body;
        } catch {
          account = null;
        }
        const resultBody = {
          credited: true,
          status: 'credited',
          attempts,
          deposit: credited,
          balance_units: account?.balance_units ?? null,
          balance_usd: formatUnitsToUsd(account?.balance_units),
          balance_cu: account?.balance_cu ?? null,
          message: '链上充值已确认入账，API Key 已自动恢复可用，可立即重试原请求。',
        };
        return {
          isError: false,
          content: [{ type: 'text', text: `${resultBody.message}\n${JSON.stringify(resultBody, null, 2)}` }],
          structuredContent: { status: 200, body: resultBody },
        };
      }

      const rejected = candidates.find(item => item.status === 'not_credited');
      if (rejected) {
        const resultBody = {
          credited: false,
          status: 'not_credited',
          reason: rejected.reason ?? 'other',
          attempts,
          deposit: rejected,
          message: `检测到充值记录未入账（reason=${rejected.reason ?? 'other'}），请检查金额是否达到最低起充额或联系支持。`,
        };
        return {
          isError: true,
          content: [{ type: 'text', text: `${resultBody.message}\n${JSON.stringify(resultBody, null, 2)}` }],
          structuredContent: { status: 200, body: resultBody },
        };
      }

      const processing = candidates.find(item => item.status === 'processing');
      if (processing) lastProcessing = processing;

      const remainingMs = deadlineMs - nowImpl();
      if (remainingMs <= 0) {
        const resultBody = {
          credited: false,
          timed_out: true,
          status: lastProcessing ? 'processing' : 'pending',
          attempts,
          baseline_deposit_id: baselineId,
          latest_processing: lastProcessing,
          message: lastProcessing
            ? '已检测到链上转账正在确认中，但在本次等待窗口内尚未完成入账；请稍后再次调用 wait_for_topup。'
            : '在等待时间内暂未检测到新充值入账；如尚未付款，可调用 get_topup_invoice 获取免登录代付页链接。',
        };
        return {
          isError: false,
          content: [{ type: 'text', text: `${resultBody.message}\n${JSON.stringify(resultBody, null, 2)}` }],
          structuredContent: { status: 200, body: resultBody },
        };
      }

      await sleepImpl(Math.min(pollIntervalSeconds * 1000, remainingMs));
    }
  }

  return {
    get_balance: handleGetBalance,
    get_topup_invoice: handleGetTopupInvoice,
    wait_for_topup: handleWaitForTopup,
  };
}
