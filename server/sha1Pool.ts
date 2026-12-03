import crypto from 'node:crypto';
import os from 'node:os';
import { Worker } from 'node:worker_threads';

const WORKER_CODE = `
const { parentPort } = require('node:worker_threads');
const crypto = require('node:crypto');

parentPort.on('message', (msg) => {
  try {
    const view = new Uint8Array(msg.ab, msg.byteOffset || 0, msg.byteLength);
    const hex = crypto.createHash('sha1').update(view).digest('hex');
    parentPort.postMessage({ id: msg.id, hex });
  } catch (err) {
    parentPort.postMessage({ id: msg.id, error: err && err.message ? err.message : 'sha1_error' });
  }
});
`;

interface PendingTask {
  resolve: (hex: string) => void;
  reject: (err: Error) => void;
}

interface WorkerSlot {
  worker: Worker;
  busyCount: number;
}

class Sha1WorkerPool {
  private readonly poolSize: number;
  private slots: WorkerSlot[] = [];
  private nextId = 1;
  private pending = new Map<number, PendingTask>();
  private initialized = false;
  private isShutDown = false;

  constructor(poolSize?: number) {
    const cpus = Math.max(2, os.cpus()?.length || 4);
    this.poolSize = poolSize ?? Math.min(4, Math.max(2, Math.floor(cpus / 2)));
  }

  private ensureWorkers(): void {
    if (this.initialized || this.isShutDown) return;
    this.initialized = true;

    for (let i = 0; i < this.poolSize; i++) {
      const worker = new Worker(WORKER_CODE, { eval: true });
      const slot: WorkerSlot = { worker, busyCount: 0 };

      worker.on('message', (msg: { id: number; hex?: string; error?: string }) => {
        slot.busyCount = Math.max(0, slot.busyCount - 1);
        const task = this.pending.get(msg.id);
        if (!task) return;
        this.pending.delete(msg.id);
        if (msg.error) {
          task.reject(new Error(msg.error));
        } else {
          task.resolve(msg.hex || '');
        }
      });

      worker.on('error', (err) => {
        slot.busyCount = 0;
        const idx = this.slots.indexOf(slot);
        if (idx !== -1) {
          this.slots.splice(idx, 1);
        }
        // Fail any pending promises won't hang callers—they fall back via rejection handling if needed
        void err;
      });

      worker.unref();
      this.slots.push(slot);
    }
  }

  /**
   * Computes SHA-1 hex digest.
   * Small buffers (< 256 KB) run inline in native C++ OpenSSL to avoid IPC overhead;
   * larger pieces (>= 256 KB) are offloaded to worker_threads via transferable ArrayBuffer
   * while preserving the caller's original Buffer intact for subsequent disk writes.
   */
  public hashAsync(buf: Buffer): Promise<string> {
    if (this.isShutDown || buf.length < 262144) {
      return Promise.resolve(crypto.createHash('sha1').update(buf).digest('hex'));
    }

    this.ensureWorkers();
    if (this.slots.length === 0) {
      return Promise.resolve(crypto.createHash('sha1').update(buf).digest('hex'));
    }

    let best = this.slots[0];
    for (let i = 1; i < this.slots.length; i++) {
      if (this.slots[i].busyCount < best.busyCount) {
        best = this.slots[i];
      }
    }

    const copy = new Uint8Array(buf.length);
    copy.set(buf);
    const ab = copy.buffer;
    const id = this.nextId++;
    best.busyCount += 1;

    return new Promise<string>((resolve) => {
      const timeout = setTimeout(() => {
        if (this.pending.delete(id)) {
          best.busyCount = Math.max(0, best.busyCount - 1);
          resolve(crypto.createHash('sha1').update(buf).digest('hex'));
        }
      }, 4000);

      this.pending.set(id, {
        resolve: (hex) => {
          clearTimeout(timeout);
          resolve(hex);
        },
        reject: () => {
          clearTimeout(timeout);
          resolve(crypto.createHash('sha1').update(buf).digest('hex'));
        },
      });

      try {
        best.worker.postMessage(
          { id, ab, byteOffset: 0, byteLength: buf.length },
          [ab]
        );
      } catch {
        clearTimeout(timeout);
        if (this.pending.delete(id)) {
          best.busyCount = Math.max(0, best.busyCount - 1);
        }
        resolve(crypto.createHash('sha1').update(buf).digest('hex'));
      }
    });
  }

  public shutdown(): void {
    this.isShutDown = true;
    for (const [, task] of this.pending) {
      task.reject(new Error('SHA1 pool shut down'));
    }
    this.pending.clear();
    for (const slot of this.slots) {
      try {
        void slot.worker.terminate();
      } catch {
        // Ignore
      }
    }
    this.slots = [];
  }
}

export const sha1Pool = new Sha1WorkerPool();
