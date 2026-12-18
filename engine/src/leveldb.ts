/**
 * Read-only LevelDB: every live key of a database folder, newest value
 * winning, deletions applied. Chromium keeps localStorage in one. Enough to
 * look at a closed profile's data; never used to write.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { uncompress } from "./snappy.js";

const BLOCK = 32 * 1024;
const MAGIC = Buffer.from([0x57, 0xfb, 0x80, 0x8b, 0x24, 0x75, 0x47, 0xdb]);

interface Entry {
  seq: number;
  /** null: deleted. */
  value: Buffer | null;
}

function varint(buf: Buffer, at: number): [number, number] {
  let v = 0;
  for (let shift = 0; ; shift += 7) {
    if (at >= buf.length || shift > 49) throw new Error("leveldb: bad varint");
    const b = buf[at++];
    v += (b & 0x7f) * 2 ** shift;
    if (b < 0x80) return [v, at];
  }
}

function keep(into: Map<string, Entry>, key: Buffer, seq: number, value: Buffer | null) {
  const k = key.toString("latin1");
  const had = into.get(k);
  if (!had || had.seq <= seq) into.set(k, { seq, value });
}

/* ------------------------------------------------------------ log files */

function logRecords(buf: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let parts: Buffer[] = [];
  for (let block = 0; block < buf.length; block += BLOCK) {
    let at = block;
    const end = Math.min(block + BLOCK, buf.length);
    while (at + 7 <= end) {
      const len = buf.readUInt16LE(at + 4);
      const type = buf[at + 6];
      if (type === 0 && len === 0) break; // the rest of the block is padding
      const data = buf.subarray(at + 7, at + 7 + len);
      at += 7 + len;
      if (type === 1) out.push(Buffer.from(data));
      else if (type === 2) parts = [data];
      else if (type === 3) parts.push(data);
      else if (type === 4) {
        parts.push(data);
        out.push(Buffer.concat(parts));
        parts = [];
      }
    }
  }
  return out;
}

function readLog(file: string, into: Map<string, Entry>) {
  for (const rec of logRecords(fs.readFileSync(file))) {
    if (rec.length < 12) continue;
    let seq = Number(rec.readBigUInt64LE(0));
    const count = rec.readUInt32LE(8);
    let at = 12;
    try {
      for (let i = 0; i < count && at < rec.length; i++, seq++) {
        const tag = rec[at++];
        let len: number;
        [len, at] = varint(rec, at);
        const key = rec.subarray(at, at + len);
        at += len;
        if (tag === 1) {
          [len, at] = varint(rec, at);
          keep(into, key, seq, Buffer.from(rec.subarray(at, at + len)));
          at += len;
        } else {
          keep(into, key, seq, null);
        }
      }
    } catch {
      /* a torn last write: what came before stands */
    }
  }
}

/* ------------------------------------------------------------ table files */

function blockAt(buf: Buffer, offset: number, size: number): Buffer {
  const raw = buf.subarray(offset, offset + size);
  const kind = buf[offset + size];
  if (kind === 0) return raw;
  if (kind === 1) return uncompress(raw);
  throw new Error(`leveldb: compression ${kind} not supported`);
}

function* blockEntries(block: Buffer): Generator<[Buffer, Buffer]> {
  const restarts = block.readUInt32LE(block.length - 4);
  const end = block.length - 4 - restarts * 4;
  let at = 0;
  let last = Buffer.alloc(0);
  while (at < end) {
    let shared: number, unshared: number, vlen: number;
    [shared, at] = varint(block, at);
    [unshared, at] = varint(block, at);
    [vlen, at] = varint(block, at);
    const key = Buffer.concat([last.subarray(0, shared), block.subarray(at, at + unshared)]);
    at += unshared;
    yield [key, block.subarray(at, at + vlen)];
    at += vlen;
    last = key;
  }
}

function readTable(file: string, into: Map<string, Entry>) {
  const buf = fs.readFileSync(file);
  if (buf.length < 48 || !buf.subarray(buf.length - 8).equals(MAGIC)) return;
  let at = buf.length - 48;
  [, at] = varint(buf, at); // metaindex offset
  [, at] = varint(buf, at); // metaindex size
  let indexOffset: number, indexSize: number;
  [indexOffset, at] = varint(buf, at);
  [indexSize] = varint(buf, at);
  for (const [, handle] of blockEntries(blockAt(buf, indexOffset, indexSize))) {
    const [offset, next] = varint(handle, 0);
    const [size] = varint(handle, next);
    for (const [ikey, value] of blockEntries(blockAt(buf, offset, size))) {
      if (ikey.length < 8) continue;
      const trailer = ikey.readBigUInt64LE(ikey.length - 8);
      const seq = Number(trailer >> 8n);
      const type = Number(trailer & 0xffn);
      keep(into, ikey.subarray(0, ikey.length - 8), seq, type === 1 ? Buffer.from(value) : null);
    }
  }
}

/** Every live key and its value. Files that cannot be read are skipped. */
export function readAll(dir: string): Map<string, Buffer> {
  const entries = new Map<string, Entry>();
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return new Map();
  }
  for (const name of names.sort()) {
    const file = path.join(dir, name);
    try {
      if (/\.(ldb|sst)$/.test(name)) readTable(file, entries);
      else if (/\.log$/.test(name) && name !== "LOG") readLog(file, entries);
    } catch {
      /* a damaged file: the rest still counts */
    }
  }
  const out = new Map<string, Buffer>();
  for (const [k, e] of entries) if (e.value) out.set(k, e.value);
  return out;
}
