// x402 v2 readiness check: fetches an unpaid quote and validates it before recommending the payment rail.
// This module never signs, submits or stores a payment, and never sends the API key to the purchase endpoint.

import { isDeepStrictEqual } from 'node:util';

export const X402_PURCHASE_ENDPOINT = 'https://api.blockvectra.com/v1/topup/x402/purchase';
export const X402_NETWORK = 'eip155:8453';
export const X402_BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
export const X402_BENEFICIARY_NOTE =
  'x402 credits the BlockVectra account of the wallet that signs the payment. It restores this API key only when that wallet owns the same account (for example, the wallet used for SIWE sign-up).';

const QUOTE_TIMEOUT_MS = 10_000;
const AMOUNT_STEP = 100n;
const PAY_TO_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDR_RE = /^0x0{40}$/;

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function describeX402() {
  return {
    method: 'POST',
    url_template: `${X402_PURCHASE_ENDPOINT}?amount={usdc_atomic_units}`,
    network: X402_NETWORK,
    asset: X402_BASE_USDC,
    amount_rule: 'USDC atomic units (1 USD = 1000000), a multiple of 100',
    beneficiary: 'payer_wallet_account',
    beneficiary_note: X402_BENEFICIARY_NOTE,
    client_notes: [
      'On HTTP 202 or 503, resend the identical signed payment after Retry-After. Signing a second payment can charge the wallet twice.',
      'The first purchase by a new wallet may return an api_key in the response body. Treat it as a secret and keep it out of logs and chat.',
    ],
  };
}

// The v2 HTTP header is authoritative. A nonempty body must describe the same quote.
function readPaymentRequired({ headers, body, hasBody = body !== undefined }) {
  try {
    const encoded = headers?.get('PAYMENT-REQUIRED');
    if (!encoded) return null;
    const bytes = Buffer.from(encoded, 'base64');
    // Buffer.from alone silently ignores invalid Base64 characters and padding.
    if (bytes.toString('base64') !== encoded) return null;
    const quote = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (hasBody && !isDeepStrictEqual(body, quote)) return null;
    return quote;
  } catch {
    return null;
  }
}

// Returns the single accepted payment option, or null when any payment-critical field deviates from the request.
export function validateX402Quote(body, { amountRaw, purchaseUrl }) {
  if (!isObject(body) || body.x402Version !== 2 || body.resource?.url !== purchaseUrl) return null;
  if (!Array.isArray(body.accepts) || body.accepts.length !== 1) return null;
  const [option] = body.accepts;
  if (!isObject(option) || option.scheme !== 'exact' || option.network !== X402_NETWORK) return null;
  if (option.amount !== amountRaw) return null;
  if (typeof option.asset !== 'string' || option.asset.toLowerCase() !== X402_BASE_USDC) return null;
  if (typeof option.payTo !== 'string' || !PAY_TO_RE.test(option.payTo) || ZERO_ADDR_RE.test(option.payTo)) return null;
  if (!Number.isSafeInteger(option.maxTimeoutSeconds) || option.maxTimeoutSeconds <= 0) return null;
  // This endpoint supports Base USDC via EIP-3009. Check its signing domain even for the default method.
  const { extra } = option;
  if (!isObject(extra) || extra.name !== 'USD Coin' || extra.version !== '2') return null;
  if (extra.assetTransferMethod !== undefined && extra.assetTransferMethod !== 'eip3009') return null;
  return option;
}

// status: available (validated quote) | unavailable (definitive refusal) | unknown (could not be determined).
export async function quoteX402(amountMicroUsd, { requestJson, ctx }) {
  const base = describeX402();
  if (amountMicroUsd % AMOUNT_STEP !== 0n) {
    return { ...base, status: 'unavailable', reason: 'amount_not_multiple_of_100' };
  }
  const amountRaw = amountMicroUsd.toString();
  const purchaseUrl = `${X402_PURCHASE_ENDPOINT}?amount=${amountRaw}`;
  let res;
  try {
    res = await requestJson(purchaseUrl, {
      ...ctx,
      apiKey: undefined,
      method: 'POST',
      timeoutMs: Math.min(ctx.timeoutMs, QUOTE_TIMEOUT_MS),
    });
  } catch {
    return { ...base, status: 'unknown', reason: 'request_failed' };
  }
  if (res.status === 404) return { ...base, status: 'unavailable', reason: 'x402_disabled' };
  if (res.status === 400) return { ...base, status: 'unavailable', reason: 'amount_rejected' };
  if (res.status !== 402) return { ...base, status: 'unknown', reason: `http_${res.status}` };
  const option = validateX402Quote(readPaymentRequired(res), { amountRaw, purchaseUrl });
  if (!option) return { ...base, status: 'unavailable', reason: 'invalid_quote' };
  return {
    ...base,
    status: 'available',
    reason: null,
    purchase_url: purchaseUrl,
    amount_raw: amountRaw,
    payment_requirements: option,
  };
}
