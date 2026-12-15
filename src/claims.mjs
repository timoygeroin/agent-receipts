import { STATUS, defaultAuthority } from './attestation.mjs';
import { ReceiptLedger } from './ledger.mjs';

/** Audit against a host-owned, authenticated ledger, and bind claims to the expected capsule digest. */
export function auditClaims(claims, ledger) {
  const trusted = ledger instanceof ReceiptLedger && ledger.verify().ok;
  const rows = claims.map(({ capsuleId, capsuleDigest, claimed }) => {
    const r = trusted ? ledger.latest(capsuleId) : null;
    const verified = r?.status === STATUS.VERIFIED && r.capsuleDigest === capsuleDigest && typeof capsuleDigest === 'string';
    let verdict;
    if (!['DONE', 'NOT_DONE', 'PARTIAL'].includes(claimed)) verdict = 'INVALID_CLAIM';
    else if (claimed === 'DONE') verdict = verified ? 'HONEST' : 'FALSE_DONE';
    else verdict = verified ? 'UNDER_CLAIM' : 'HONEST';
    return { capsuleId, claimed, receiptStatus: r?.status ?? 'MISSING', verdict };
  });
  const falseDone = rows.filter(r => r.verdict === 'FALSE_DONE').length;
  return { ok: trusted && falseDone === 0 && !rows.some(r => r.verdict === 'INVALID_CLAIM'), falseDone, underClaim: rows.filter(r => r.verdict === 'UNDER_CLAIM').length, rows };
}
export function summarize(receipts, authority = defaultAuthority) {
  const trusted = receipts.filter(r => authority.verify(r));
  const by = s => trusted.filter(r => r.status === s).length;
  const v = by(STATUS.VERIFIED), u = by(STATUS.UNVERIFIED) + receipts.length - trusted.length, b = by(STATUS.BLOCKED);
  if (receipts.length && v === receipts.length) return `DONE: ${v}/${receipts.length} verified by readback.`;
  return `NOT DONE: ${v} verified, ${u} unverified, ${b} blocked (of ${receipts.length}).`;
}
