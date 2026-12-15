import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { stable } from './digest.mjs';

export const RECEIPT_SCHEMA = 'agent-receipts.receipt.v1';
export const STATUS = Object.freeze({ VERIFIED: 'VERIFIED', UNVERIFIED: 'UNVERIFIED', BLOCKED: 'BLOCKED' });
const hex = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const text = x => typeof x === 'string' && x.trim().length > 0;
const keys = ['schema','capsuleId','capsuleDigest','status','code','host','estimatedCostUsd','verification','error','signature'];
export function validReceipt(r) {
  return !!r && typeof r === 'object' && !Array.isArray(r) &&
    Object.keys(r).every(k => keys.includes(k)) && r.schema === RECEIPT_SCHEMA &&
    Object.values(STATUS).includes(r.status) &&
    (r.capsuleId === null || text(r.capsuleId)) &&
    (r.capsuleDigest === null || hex(r.capsuleDigest)) &&
    (r.host === null || text(r.host)) &&
    (r.estimatedCostUsd === null || Number.isFinite(r.estimatedCostUsd) && r.estimatedCostUsd >= 0) &&
    (r.error === undefined || typeof r.error === 'string') &&
    (r.verification === null || r.verification && Object.keys(r.verification).length === 2 &&
      typeof r.verification.ok === 'boolean' && text(r.verification.evidence) && r.verification.evidence.length <= 2000) &&
    (r.status === STATUS.VERIFIED ? text(r.capsuleId) && hex(r.capsuleDigest) && text(r.host) &&
      Number.isFinite(r.estimatedCostUsd) && r.code === null && r.verification?.ok === true
      : text(r.code) && r.verification?.ok !== true);
}
export function freezeDeep(o) {
  if (o && typeof o === 'object') { for (const v of Object.values(o)) freezeDeep(v); Object.freeze(o); }
  return o;
}

// Key provisioning and verifier selection are trusted-host responsibilities, not agent inputs.
export function createReceiptAuthority(key = randomBytes(32)) {
  if (!Buffer.isBuffer(key) && !(key instanceof Uint8Array)) throw new TypeError('AUTHORITY_KEY_REQUIRED');
  if (key.length < 32) throw new Error('AUTHORITY_KEY_TOO_SHORT');
  const secret = Buffer.from(key);
  const sign = body => createHmac('sha256', secret).update(stable(body)).digest('hex');
  return Object.freeze({
    issue(body) {
      if (!validReceipt(body)) throw new Error('INVALID_RECEIPT');
      const { signature: ignored, ...data } = structuredClone(body);
      return freezeDeep({ ...data, signature: sign(data) });
    },
    verify(receipt) {
      try {
        if (!validReceipt(receipt) || !hex(receipt.signature)) return false;
        const { signature, ...body } = receipt;
        return timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(sign(body), 'hex'));
      } catch { return false; }
    },
  });
}
export const defaultAuthority = createReceiptAuthority();
