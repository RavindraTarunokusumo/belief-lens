// Persistent spend ledger (CONTRACT section 4). Refuses calls once spent >= cap.
import fs from 'node:fs';
import path from 'node:path';

export class Ledger {
  constructor({ dir, capUsd, logger = () => {} }) {
    this.file = path.join(dir, 'ledger.json');
    this.capUsd = capUsd;
    this.logger = logger;
    this.spentUsd = 0;
    this.calls = 0;
    this.#load();
  }

  #load() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      return; // no ledger yet
    }
    try {
      const data = JSON.parse(raw);
      this.spentUsd = Number.isFinite(data.spentUsd) ? Math.max(0, data.spentUsd) : 0;
      this.calls = Number.isFinite(data.calls) ? data.calls : 0;
    } catch {
      // Corrupt ledger: keep a copy rather than silently discarding it.
      try { fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}`); } catch { /* ignore */ }
      this.logger('[ledger] ledger.json was unreadable; starting from 0 (old file kept)');
    }
  }

  isExceeded() {
    return this.spentUsd >= this.capUsd;
  }

  add(costUsd) {
    const cost = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
    this.spentUsd += cost;
    this.calls += 1;
    this.#save();
  }

  snapshot() {
    return { spentUsd: Math.round(this.spentUsd * 1e6) / 1e6, capUsd: this.capUsd };
  }

  #save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ spentUsd: this.spentUsd, calls: this.calls, updatedAt: new Date().toISOString() }, null, 2),
      );
      fs.renameSync(tmp, this.file);
    } catch (err) {
      this.logger(`[ledger] could not persist ledger: ${err.code || 'error'}`);
    }
  }
}
