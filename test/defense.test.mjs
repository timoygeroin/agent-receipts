import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync } from 'node:fs';
import { makeCapsule, runEffect, ReceiptLedger, auditClaims, summarize, createReceiptAuthority, MemoryOperationRegistry, FileOperationRegistry, digest } from '../src/index.mjs';

function scenario(id = 'x', overrides = {}) {
  const capsule = makeCapsule({ id, intent: 'one effect', capability: 'local.write', ...overrides });
  let calls = 0;
  const options = {
    adapter: { id: 'test', capabilities: ['local.write'], estimate: () => 0, execute: () => ++calls },
    verify: () => ({ ok: calls === 1, evidence: 'independent count readback' }),
    operations: new MemoryOperationRegistry(),
  };
  return { capsule, options, calls: () => calls };
}
const done = c => ({ capsuleId: c.id, capsuleDigest: c.digest, claimed: 'DONE' });

test('forged receipts cannot be appended or summarized as DONE', async () => {
  const s = scenario('forge');
  const honest = await runEffect(s.capsule, s.options);
  const forged = { ...honest, host: 'forged' };
  const ledger = new ReceiptLedger();
  assert.throws(() => ledger.append(forged), /UNAUTHENTICATED_RECEIPT/);
  assert.throws(() => ledger.append({ capsuleId: 'forge', status: 'VERIFIED' }), /UNAUTHENTICATED_RECEIPT/);
  assert.match(summarize([forged]), /^NOT DONE/);
  assert.equal(auditClaims([done(s.capsule)], () => forged).ok, false);
  assert.equal(auditClaims([done(s.capsule)], ledger).ok, false);
});

test('ledger and signed receipt cannot be changed through append/readback aliases', async () => {
  const s = scenario('immutable');
  s.options.verify = () => ({ ok: false, evidence: 'not observed' });
  const r = await runEffect(s.capsule, s.options);
  assert.throws(() => { r.verification.ok = true; }, TypeError);
  const raw = structuredClone(r);
  const l = new ReceiptLedger();
  const appended = l.append(raw);
  raw.status = 'VERIFIED'; raw.verification.ok = true;
  appended.receipt.status = 'VERIFIED';
  const latest = l.latest(s.capsule.id); latest.status = 'VERIFIED';
  assert.equal(l.latest(s.capsule.id).status, 'UNVERIFIED');
  assert.equal(l.verify().ok, true);
  assert.equal(auditClaims([done(s.capsule)], l).ok, false);
});

test('even recomputed hash chain rejects forged signed receipt', async () => {
  const s = scenario('chain');
  const l = new ReceiptLedger();
  l.append(await runEffect(s.capsule, s.options));
  const entries = l.entries();
  entries[0].receipt.host = 'other';
  const { hash, ...body } = entries[0]; entries[0].hash = digest(body);
  assert.equal(ReceiptLedger.verifyChain(entries).ok, false);
});

test('claim must refer to expected capsule digest and valid enum', async () => {
  const s = scenario('revision');
  const l = new ReceiptLedger(); l.append(await runEffect(s.capsule, s.options));
  assert.equal(auditClaims([done(s.capsule)], l).ok, true);
  const edited = makeCapsule({ id: s.capsule.id, intent: 'changed', capability: 'local.write' });
  assert.equal(auditClaims([done(edited)], l).ok, false);
  assert.equal(auditClaims([{ capsuleId: s.capsule.id, claimed: 'DONE' }], l).ok, false);
  assert.equal(auditClaims([{ ...done(s.capsule), claimed: 'ARBITRARY' }], l).ok, false);
});

test('sequential and concurrent duplicate requests execute at most once; changed content rejected', async () => {
  const s = scenario('dedup');
  const receipts = await Promise.all(Array.from({ length: 15 }, () => runEffect(s.capsule, s.options)));
  assert.equal(s.calls(), 1);
  assert.ok(receipts.some(r => r.status === 'VERIFIED'));
  const again = await runEffect(s.capsule, s.options);
  assert.equal(again.status, 'VERIFIED'); assert.equal(s.calls(), 1);
  const edited = makeCapsule({ id: s.capsule.id, intent: 'other', capability: 'local.write' });
  assert.equal((await runEffect(edited, s.options)).code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(s.calls(), 1);
});

test('durable registry across instances and independently provisioned same key prevents replay', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'receipt-durable-')); const key = randomBytes(32);
  try {
    const s = scenario('persistent', { sideEffect: 'external' });
    s.options.authorize = () => true;
    s.options.operations = new FileOperationRegistry(dir);
    s.options.authority = createReceiptAuthority(key);
    const r = await runEffect(s.capsule, s.options);
    assert.equal(r.status, 'VERIFIED');
    const replay = await runEffect(s.capsule, { ...s.options, operations: new FileOperationRegistry(dir), authority: createReceiptAuthority(key) });
    assert.deepEqual(replay, r); assert.equal(s.calls(), 1);
    const l = new ReceiptLedger({ authority: createReceiptAuthority(key) }); l.append(replay);
    assert.equal(auditClaims([done(s.capsule)], l).ok, true);
    const wrongKey = createReceiptAuthority(randomBytes(32));
    const notTrusted = await runEffect(s.capsule, { ...s.options, operations: new FileOperationRegistry(dir), authority: wrongKey });
    assert.equal(notTrusted.code, 'RECONCILIATION_REQUIRED'); assert.equal(s.calls(), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('pending crash claim and ambiguous execution both deny blind reruns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'receipt-pending-'));
  try {
    const s = scenario('pending');
    const registry = new FileOperationRegistry(dir);
    assert.equal(registry.claim(s.capsule).fresh, true);
    const r = await runEffect(s.capsule, { ...s.options, operations: new FileOperationRegistry(dir) });
    assert.equal(r.code, 'RECONCILIATION_REQUIRED'); assert.equal(s.calls(), 0);
    const a = scenario('ambiguous');
    let n = 0; a.options.adapter.execute = () => { n++; throw Error('timeout after possible write'); };
    assert.equal((await runEffect(a.capsule, a.options)).code, 'EXECUTION_AMBIGUOUS');
    assert.equal((await runEffect(a.capsule, a.options)).code, 'EXECUTION_AMBIGUOUS');
    assert.equal(n, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('separate Node worker processes share one durable claim', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'receipt-workers-'));
  try {
    const moduleUrl = new URL('../src/index.mjs', import.meta.url).href;
    const script = `
      import { makeCapsule, runEffect, FileOperationRegistry, createReceiptAuthority } from ${JSON.stringify(moduleUrl)};
      import { appendFileSync } from 'node:fs';
      import { join } from 'node:path';
      const [dir, key] = process.argv.slice(1);
      const capsule = makeCapsule({ id: 'worker', intent: 'one write', capability: 'local.write' });
      const r = await runEffect(capsule, {
        authority: createReceiptAuthority(Buffer.from(key, 'hex')),
        operations: new FileOperationRegistry(dir),
        adapter: { id: 'test', capabilities: ['local.write'], estimate: () => 0, execute: async () => {
          appendFileSync(join(dir, 'effect.log'), 'one\\n');
          await new Promise(r => setTimeout(r, 25));
        } },
        verify: () => ({ ok: true, evidence: 'test execution observed' }),
      });
      console.log(r.status);
    `;
    const key = randomBytes(32).toString('hex');
    const run = promisify(execFile);
    const results = await Promise.all(Array.from({ length: 8 }, () => run(process.execPath, ['--input-type=module', '-e', script, dir, key])));
    assert.ok(results.some(r => r.stdout.trim() === 'VERIFIED'));
    assert.equal(readFileSync(join(dir, 'effect.log'), 'utf8'), 'one\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
