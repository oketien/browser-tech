/**
 * Streaming download to a file: progress, cancel, and a SHA-256 of the bytes
 * as they arrive (no second read of a large file).
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { finished } from "node:stream/promises";
import { RpcError } from "./errors.js";

export interface DownloadProgress {
  downloaded: number;
  total: number;
  /** Bytes per second over the last second or so. */
  speed: number;
}

export interface DownloadResult {
  sha256: string;
  size: number;
}

const USER_AGENT = "camou-manager";
const STALL_MS = 60_000;

function githubHeaders(url: string): Record<string, string> {
  const headers: Record<string, string> = { "User-Agent": USER_AGENT };
  const token = process.env.GITHUB_TOKEN;
  if (token && /^https:\/\/(api\.)?github\.com\//.test(url)) headers.Authorization = `Bearer ${token}`;
  return headers;
}

export async function downloadToFile(
  url: string,
  dest: string,
  signal: AbortSignal,
  onProgress: (p: DownloadProgress) => void,
): Promise<DownloadResult> {
  // A stalled connection aborts instead of hanging forever.
  const stall = new AbortController();
  let stallTimer = setTimeout(() => stall.abort(), STALL_MS);
  const combined = AbortSignal.any([signal, stall.signal]);

  const response = await fetch(url, { headers: githubHeaders(url), redirect: "follow", signal: combined }).catch((e: unknown) => {
    clearTimeout(stallTimer);
    if (signal.aborted) throw new RpcError("download cancelled", "cancelled");
    throw new RpcError(`download failed: ${e instanceof Error ? e.message : String(e)}`, "network");
  });
  if (!response.ok || !response.body) {
    clearTimeout(stallTimer);
    throw new RpcError(`download failed: HTTP ${response.status} for ${url}`, "http");
  }

  const total = Number(response.headers.get("content-length") ?? 0);
  const hash = createHash("sha256");
  const out = fs.createWriteStream(dest);
  const written = finished(out);
  written.catch(() => {});
  let downloaded = 0;
  let windowStart = Date.now();
  let windowBytes = 0;
  let speed = 0;
  let lastReport = 0;

  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => stall.abort(), STALL_MS);
      hash.update(chunk);
      downloaded += chunk.length;
      windowBytes += chunk.length;
      if (!out.write(chunk)) await new Promise<void>((resolve) => out.once("drain", resolve));
      const now = Date.now();
      if (now - windowStart >= 1000) {
        speed = Math.round((windowBytes * 1000) / (now - windowStart));
        windowStart = now;
        windowBytes = 0;
      }
      if (now - lastReport >= 200) {
        lastReport = now;
        onProgress({ downloaded, total, speed });
      }
    }
  } catch (e) {
    out.destroy();
    if (signal.aborted) throw new RpcError("download cancelled", "cancelled");
    if (stall.signal.aborted) throw new RpcError("download stalled: no data for 60 s", "network");
    throw new RpcError(`download interrupted: ${e instanceof Error ? e.message : String(e)}`, "network");
  } finally {
    clearTimeout(stallTimer);
  }
  out.end();
  await written;
  if (total && downloaded !== total) {
    throw new RpcError(`download incomplete: ${downloaded} of ${total} bytes`, "network");
  }
  onProgress({ downloaded, total: total || downloaded, speed });
  return { sha256: hash.digest("hex"), size: downloaded };
}

/** SHA-256 of a file, streamed. */
export async function sha256File(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Fetch a small text file, or throw with what the server answered
 * ("HTTP 403 rate limit exceeded: API rate limit exceeded for …"). */
export async function fetchTextChecked(url: string, signal?: AbortSignal): Promise<string> {
  let r: Response;
  try {
    r = await fetch(url, { headers: githubHeaders(url), redirect: "follow", signal: signal ?? AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new RpcError(`cannot reach ${new URL(url).host}: ${e instanceof Error ? e.message : String(e)}`, "network");
  }
  const text = await r.text().catch(() => "");
  if (r.ok) return text;
  let detail = "";
  try {
    detail = String((JSON.parse(text) as { message?: unknown }).message ?? "");
  } catch {
    /* not GitHub's JSON */
  }
  throw new RpcError(`HTTP ${r.status}${r.statusText ? ` ${r.statusText}` : ""}${detail ? `: ${detail}` : ""}`, "http");
}

/** Fetch a small text file (a .sha256 sidecar). */
export async function fetchText(url: string, signal?: AbortSignal): Promise<string | null> {
  try {
    const r = await fetch(url, { headers: githubHeaders(url), redirect: "follow", signal });
    return r.ok ? await r.text() : null;
  } catch {
    return null;
  }
}
