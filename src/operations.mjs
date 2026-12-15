import { createHash } from 'node:crypto';
import { mkdirSync, openSync, writeFileSync, closeSync, fsyncSync, readFileSync, linkSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export class MemoryOperationRegistry {
  #ops = new Map();
  get durable() { return false; }
  claim(c) {
    const r = this.#ops.get(c.id);
    if (r) return r.digest === c.digest ? { fresh: false, receipt: r.receipt ?? null } : { conflict: true };
    this.#ops.set(c.id, { digest: c.digest }); return { fresh: true };
  }
  complete(c, receipt) {
    const r = this.#ops.get(c.id);
    if (r?.digest !== c.digest || r.receipt) throw new Error('OPERATION_NOT_CLAIMED');
    r.receipt = structuredClone(receipt);
  }
}

// A private directory on durable local storage shared by cooperating workers.
// Exclusive claim precedes the effect. An interrupted claim is never automatically reclaimed.
export class FileOperationRegistry {
  #dir;
  constructor(directory) { this.#dir = resolve(directory); mkdirSync(this.#dir, { recursive: true, mode: 0o700 }); }
  get durable() { return true; }
  #file(id, suffix) { return join(this.#dir, createHash('sha256').update(id).digest('hex') + suffix); }
  #read(path) { try { return JSON.parse(readFileSync(path, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
  #syncDir() { const fd = openSync(this.#dir, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } }
  #publish(path, value) {
    const tmp = join(this.#dir, '.' + randomUUID());
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
      linkSync(tmp, path); this.#syncDir();
    } finally { unlinkSync(tmp); }
  }
  claim(c) {
    const path = this.#file(c.id, '.claim');
    try { this.#publish(path, { digest: c.digest }); return { fresh: true }; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const prior = this.#read(path);
      if (prior?.digest !== c.digest) return { conflict: true };
      return { fresh: false, receipt: this.#read(this.#file(c.id, '.receipt')) };
    }
  }
  complete(c, receipt) {
    if (this.#read(this.#file(c.id, '.claim'))?.digest !== c.digest) throw new Error('OPERATION_NOT_CLAIMED');
    this.#publish(this.#file(c.id, '.receipt'), receipt);
  }
}
export const defaultOperations = new MemoryOperationRegistry();
