import { digest } from './digest.mjs';
import { defaultAuthority, freezeDeep } from './attestation.mjs';

/** Hash chain is tamper-evident, not an external freshness/anti-truncation anchor. */
export class ReceiptLedger {
  #entries = [];
  #authority;
  constructor({ now = () => new Date().toISOString(), authority = defaultAuthority } = {}) {
    this.now = now; this.#authority = authority;
  }
  append(receipt) {
    const safe = structuredClone(receipt);
    if (!this.#authority.verify(safe)) throw new Error('UNAUTHENTICATED_RECEIPT');
    const prev = this.#entries.at(-1)?.hash ?? 'GENESIS';
    const body = { seq: this.#entries.length, at: this.now(), prev, receipt: safe };
    const entry = freezeDeep({ ...body, hash: digest(body) });
    this.#entries.push(entry);
    return structuredClone(entry);
  }
  entries() { return structuredClone(this.#entries); }
  latest(capsuleId) {
    if (!this.verify().ok) return null;
    for (let i = this.#entries.length - 1; i >= 0; i--) {
      if (this.#entries[i].receipt.capsuleId === capsuleId) return structuredClone(this.#entries[i].receipt);
    }
    return null;
  }
  verify() { return ReceiptLedger.verifyChain(this.#entries, this.#authority); }
  static verifyChain(entries, authority = defaultAuthority) {
    let prev = 'GENESIS';
    if (!Array.isArray(entries)) return { ok: false, brokenAt: 0 };
    for (let i = 0; i < entries.length; i++) {
      try {
        const { hash, ...body } = entries[i];
        if (body.seq !== i || body.prev !== prev || digest(body) !== hash || !authority.verify(body.receipt)) return { ok: false, brokenAt: i };
        prev = hash;
      } catch { return { ok: false, brokenAt: i }; }
    }
    return { ok: true, brokenAt: null };
  }
}
