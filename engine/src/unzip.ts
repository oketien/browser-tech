/**
 * Streaming zip extraction: low memory, never blocks the event loop (so the
 * engine keeps answering and a cancel lands), keeps Unix modes and symlinks
 * (macOS app bundles need them), and refuses entries that escape the folder.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";
import { RpcError } from "./errors.js";

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const S_IFDIR = 0o040000;

function openZip(file: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) =>
    yauzl.open(file, { lazyEntries: true, autoClose: true, decodeStrings: true, validateEntrySizes: true }, (err, zip) =>
      err || !zip ? reject(err ?? new Error("cannot open zip")) : resolve(zip),
    ),
  );
}

function openEntry(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<NodeJS.ReadableStream> {
  return new Promise((resolve, reject) =>
    zip.openReadStream(entry, (err, stream) => (err || !stream ? reject(err ?? new Error("cannot read entry")) : resolve(stream))),
  );
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string));
  return Buffer.concat(chunks).toString("utf8");
}

/** Resolve `name` under `root`, or throw when it would land outside. */
export function safeJoin(root: string, name: string): string {
  const normalized = name.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) throw new RpcError(`unsafe path in archive: ${name}`, "bad_archive");
  const target = path.resolve(root, normalized);
  const rel = path.relative(root, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new RpcError(`unsafe path in archive: ${name}`, "bad_archive");
  return target;
}

export interface ExtractProgress {
  entries: number;
  totalEntries: number;
}

export async function extractZip(
  file: string,
  dest: string,
  signal: AbortSignal,
  onProgress: (p: ExtractProgress) => void,
): Promise<void> {
  const root = path.resolve(dest);
  fs.mkdirSync(root, { recursive: true });
  const zip = await openZip(file);
  const total = zip.entryCount;
  const links: [string, string][] = [];
  const dirModes: [string, number][] = [];
  let done = 0;
  let lastReport = 0;

  await new Promise<void>((resolve, reject) => {
    const fail = (e: unknown) => {
      zip.close();
      reject(e);
    };
    zip.on("error", fail);
    zip.on("end", resolve);
    zip.on("entry", (entry: yauzl.Entry) => {
      void (async () => {
        if (signal.aborted) throw new RpcError("cancelled", "cancelled");
        const target = safeJoin(root, entry.fileName);
        const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
        const isDir = entry.fileName.endsWith("/") || (mode & S_IFMT) === S_IFDIR;
        if (isDir) {
          fs.mkdirSync(target, { recursive: true });
          if (mode & 0o777) dirModes.push([target, mode & 0o777]);
        } else if ((mode & S_IFMT) === S_IFLNK) {
          links.push([target, (await readAll(await openEntry(zip, entry))).trim()]);
        } else {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          await pipeline(await openEntry(zip, entry), fs.createWriteStream(target, { mode: mode & 0o777 ? mode & 0o777 : 0o644 }));
        }
        done++;
        const now = Date.now();
        if (now - lastReport > 250) {
          lastReport = now;
          onProgress({ entries: done, totalEntries: total });
        }
        zip.readEntry();
      })().catch(fail);
    });
    zip.readEntry();
  });

  // Links last, so a link cannot redirect a later file outside the folder.
  for (const [at, to] of links) {
    const resolved = path.resolve(path.dirname(at), to);
    const rel = path.relative(root, resolved);
    if (path.isAbsolute(to) || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new RpcError(`unsafe link in archive: ${path.relative(root, at)} -> ${to}`, "bad_archive");
    }
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.rmSync(at, { force: true });
    fs.symlinkSync(to, at);
  }
  for (const [dir, mode] of dirModes) fs.chmodSync(dir, mode | 0o700);
  onProgress({ entries: total, totalEntries: total });
}

/** A folder holding a single folder: move that one's contents up. */
export function flattenSingleRoot(dir: string): void {
  const entries = fs.readdirSync(dir);
  if (entries.length !== 1) return;
  const only = path.join(dir, entries[0]);
  if (!fs.lstatSync(only).isDirectory() || only.endsWith(".app")) return;
  const tmp = `${only}.__flatten`;
  fs.renameSync(only, tmp);
  for (const name of fs.readdirSync(tmp)) fs.renameSync(path.join(tmp, name), path.join(dir, name));
  fs.rmdirSync(tmp);
}
