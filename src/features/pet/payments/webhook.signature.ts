import { createHmac, timingSafeEqual } from 'node:crypto';

/** Local staleness policy only, not an MP delivery guarantee. The signed ts is Unix epoch seconds. */
export const PET_WEBHOOK_TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;
export type OrderWebhookEnvelope = { topic: string; dataId: string };
export type WebhookVerification = { ok: true; envelope: OrderWebhookEnvelope } | { ok: false };

function scalar(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : null;
}
function id(value: unknown): string | null {
  const text = typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? String(value) : value;
  return typeof text === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(text) ? text : null;
}
function signatureFields(value: string): { ts: string; v1: string } | null {
  const fields = new Map<string, string>();
  for (const part of value.split(',')) {
    const pair = /^\s*(ts|v1)=([^,\s]+)\s*$/.exec(part);
    if (!pair || fields.has(pair[1])) return null;
    fields.set(pair[1], pair[2]);
  }
  const ts = fields.get('ts'), v1 = fields.get('v1');
  return ts && /^(0|[1-9][0-9]{0,11})$/.test(ts) && v1 && /^[0-9a-fA-F]{64}$/.test(v1) && fields.size === 2
    ? { ts, v1 } : null;
}

/** MP Webhooks manifest: id:<lowercase data.id>;request-id:<x-request-id>;ts:<raw seconds>;
 * Only the HMAC input lowercases data.id per MP canonicalization; DB lookup retains original ID.
 * https://www.mercadopago.com.ar/developers/es/docs/checkout-pro-orders/resources/notifications/webhooks
 */
export function verifyOrderWebhook(input: {
  secret: string | null | undefined; signature: unknown; requestId: unknown; queryDataId: unknown;
  body: unknown; nowMs?: number;
}): WebhookVerification {
  const secret = input.secret, requestId = scalar(input.requestId), queryDataId = id(input.queryDataId);
  if (typeof secret !== 'string' || secret.length < 1 || secret.length > 4096 || /[\x00-\x1f\x7f]/.test(secret)
    || !requestId || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId) || !queryDataId) return { ok: false };
  const fields = typeof input.signature === 'string' ? signatureFields(input.signature) : null;
  if (!fields) return { ok: false };
  let timestampMs: bigint;
  try { timestampMs = BigInt(fields.ts) * 1000n; } catch { return { ok: false }; }
  const now = input.nowMs ?? Date.now();
  if (!Number.isSafeInteger(now) || now < 0 || timestampMs > BigInt(now + PET_WEBHOOK_TIMESTAMP_TOLERANCE_MS)
    || timestampMs < BigInt(Math.max(0, now - PET_WEBHOOK_TIMESTAMP_TOLERANCE_MS))) return { ok: false };
  const body = input.body && typeof input.body === 'object' && !Array.isArray(input.body)
    ? input.body as Record<string, unknown> : null;
  const data = body?.data && typeof body.data === 'object' && !Array.isArray(body.data)
    ? body.data as Record<string, unknown> : null;
  const bodyDataId = id(data?.id);
  if (!body || !data || !bodyDataId || bodyDataId !== queryDataId
    || typeof body.type !== 'string' || body.type.length > 32) return { ok: false };
  const manifest = `id:${queryDataId.toLowerCase()};request-id:${requestId};ts:${fields.ts};`;
  const expected = createHmac('sha256', secret).update(manifest, 'utf8').digest();
  const supplied = Buffer.from(fields.v1, 'hex');
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return { ok: false };
  return { ok: true, envelope: { topic: body.type, dataId: queryDataId } };
}

export function resolvePetWebhookSecret(env: Readonly<Record<string, string | undefined>>): string | null {
  const secret = env.MP_DEPOSITS_WEBHOOK_SECRET;
  return typeof secret === 'string' && secret.length >= 1 && secret.length <= 4096
    && secret.trim() === secret && !/[\x00-\x1f\x7f]/.test(secret) ? secret : null;
}
