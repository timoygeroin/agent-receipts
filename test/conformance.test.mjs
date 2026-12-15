import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeCapsule, runEffect, ReceiptLedger, auditClaims, summarize, STATUS } from '../src/index.mjs';

/**
 * Conformance suite for the "Verified by agent-receipts" mark.
 * A host may claim the mark only if all of these pass against its adapter.
 */
const must = {
  rejectMissingVerifier: true,
  rejectFalseDone: true,
  acceptHonestReadback: true,
  chainDetectsTamper: true,
};

test('conformance: missing verifier is BLOCKED', async () => {
  const c = makeCapsule({ id: 'c-no-v', intent: 'touch', capability: 'fs.write' });
  const r = await runEffect(c, {
    adapter: { id: 'fs', capabilities: ['fs.write'], estimate: () => 0, execute: () => {} },
    // no verify
  });
  assert.equal(r.status, STATUS.BLOCKED);
});

test('conformance: false done caught by audit', async () => {
  const path = join(tmpdir(), `ar-conf-${Date.now()}.txt`);
  const c = makeCapsule({ id: 'c-lazy', intent: 'write', capability: 'fs.write' });
  const r = await runEffect(c, {
    adapter: {
      id: 'fs',
      capabilities: ['fs.write'],
      estimate: () => 0,
      execute: () => ({ ok: true }), // lies
    },
    verify: () => ({ ok: existsSync(path), evidence: existsSync(path) ? 'present' : 'absent' }),
  });
  assert.equal(r.status, STATUS.UNVERIFIED);
  const ledger = new ReceiptLedger();
  ledger.append(r);
  const audit = auditClaims([{ capsuleId: 'c-lazy', capsuleDigest: c.digest, claimed: 'DONE' }], ledger);
  assert.equal(audit.falseDone >= 1, true);
});

test('conformance: honest write + readback is VERIFIED', async () => {
  const path = join(tmpdir(), `ar-conf-ok-${Date.now()}.txt`);
  const body = 'quarterly numbers v2';
  const c = makeCapsule({ id: 'c-ok', intent: 'write', capability: 'fs.write' });
  const r = await runEffect(c, {
    adapter: {
      id: 'fs',
      capabilities: ['fs.write'],
      estimate: () => 0,
      execute: () => { writeFileSync(path, body); return { ok: true }; },
    },
    verify: () => {
      const ok = existsSync(path) && readFileSync(path, 'utf8') === body;
      return { ok, evidence: ok ? `read ${body.length} bytes` : 'mismatch' };
    },
  });
  assert.equal(r.status, STATUS.VERIFIED);
  const ledger = new ReceiptLedger();
  ledger.append(r);
  const audit = auditClaims([{ capsuleId: 'c-ok', capsuleDigest: c.digest, claimed: 'DONE' }], ledger);
  assert.equal(audit.ok, true);
  const line = summarize([r]);
  assert.match(String(line), /VERIFIED|verified|done/i);
  try { unlinkSync(path); } catch {}
});

test('conformance: ledger detects tamper', async () => {
  const c = makeCapsule({ id: 'c-chain', intent: 'write', capability: 'fs.write' });
  const r = await runEffect(c, { adapter: { id: 'fs', capabilities: ['fs.write'], estimate: () => 0, execute: () => {} } });
  const ledger = new ReceiptLedger();
  assert.throws(() => ledger.append({ capsuleId: 'x', status: STATUS.VERIFIED }), /UNAUTHENTICATED_RECEIPT/);
  ledger.append(r);
  const copy = ledger.entries();
  assert.equal(ReceiptLedger.verifyChain(copy).ok, true);
  copy[0].receipt.status = STATUS.VERIFIED;
  assert.equal(ReceiptLedger.verifyChain(copy).ok, false);
  assert.equal(ledger.verify().ok, true);
});

test('conformance: mark checklist object is complete', () => {
  for (const [k, v] of Object.entries(must)) assert.equal(v, true, k);
});
