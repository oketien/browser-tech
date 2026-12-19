/**
 * Sharing a running profile with someone else (88), through the sync server.
 *
 * The server only passes messages between the sharer and the viewers; each
 * one is sealed with AES-256-GCM under a key that travels in the link's
 * fragment and never reaches the server. The same format is read by the
 * server's web viewer, so a link also opens in any browser.
 *
 * Sealed message: 12-byte nonce, then ciphertext and tag. The associated data
 * names the direction and the share, so a frame cannot be sent back as input.
 * Plain message: a kind byte, then
 *   1 (frame): 4-byte length of the JSON metadata, the metadata, the JPEG;
 *   2 (input): a JSON array of inputs.
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { RpcError } from "./errors.js";
import * as screen from "./screen.js";
import { log, notify } from "./rpc.js";

const FRAME = 1;
const INPUT = 2;
/** Frames are skipped while this much waits to go out (a slow link). */
const MAX_BUFFERED = 1_500_000;

export function keyOf(text: unknown): Buffer {
  const key = typeof text === "string" ? Buffer.from(text, "base64url") : Buffer.alloc(0);
  if (key.length !== 32) throw new RpcError("the share key is not valid", "bad_request");
  return key;
}

export function seal(key: Buffer, dir: "h" | "v", share: string, plain: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(`${dir}:${share}`));
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, body, c.getAuthTag()]);
}

/** A sealed message as the socket takes it. */
function wire(b: Buffer): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(b.length);
  out.set(b);
  return out;
}

export function open(key: Buffer, dir: "h" | "v", share: string, sealed: Buffer): Buffer | null {
  if (sealed.length < 12 + 16 + 1) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
    d.setAAD(Buffer.from(`${dir}:${share}`));
    d.setAuthTag(sealed.subarray(sealed.length - 16));
    return Buffer.concat([d.update(sealed.subarray(12, sealed.length - 16)), d.final()]);
  } catch {
    return null;
  }
}

export function packFrame(f: screen.Frame, extra: Record<string, unknown>): Buffer {
  const meta = Buffer.from(JSON.stringify({ ...f.meta, ...extra }));
  const head = Buffer.alloc(5);
  head[0] = FRAME;
  head.writeUInt32BE(meta.length, 1);
  return Buffer.concat([head, meta, f.jpeg]);
}

export function unpackFrame(b: Buffer): { meta: Record<string, unknown>; jpeg: Buffer } | null {
  if (b.length < 5 || b[0] !== FRAME) return null;
  const n = b.readUInt32BE(1);
  if (5 + n > b.length) return null;
  try {
    return { meta: JSON.parse(b.subarray(5, 5 + n).toString("utf8")) as Record<string, unknown>, jpeg: b.subarray(5 + n) };
  } catch {
    return null;
  }
}

function wsUrl(text: unknown): string {
  const u = typeof text === "string" ? text : "";
  if (!/^wss?:\/\/[^\s]+$/i.test(u)) throw new RpcError("bad share address", "bad_request");
  return u;
}

/** Whether a close from the server means the share is over (not a dropped line). */
const over = (code: number) => code === 4404 || code === 4410 || code === 4403 || code === 4429;
/** Why a share is over, from its close code and the server's reason. */
const why = (code: number, reason = "") =>
  code === 4410 ? (reason === "expired" ? "expired" : "stopped") : code === 4429 ? "full" : "removed";

function backoff(n: number) {
  return Math.min(30_000, 1000 * 2 ** Math.min(n, 5));
}

/* ------------------------------------------------------------ sharing */

interface Hosted {
  share: string;
  profile: string;
  url: string;
  key: Buffer;
  control: boolean;
  ws: WebSocket | null;
  stopped: boolean;
  tries: number;
  viewers: number;
  timer: NodeJS.Timeout | null;
}

const hosted = new Map<string, Hosted>();

function hostEvent(h: Hosted, op: string, extra: Record<string, unknown> = {}) {
  notify({ type: "share", share: h.share, profile: h.profile, op, ...extra });
}

function hostConnect(h: Hosted) {
  if (h.stopped) return;
  const ws = new WebSocket(h.url);
  ws.binaryType = "arraybuffer";
  h.ws = ws;
  ws.addEventListener("open", () => {
    h.tries = 0;
    hostEvent(h, "online");
    screen.source(h.profile)?.repeat();
  });
  ws.addEventListener("message", (m) => {
    if (typeof m.data === "string") {
      let v: { type?: string; count?: number };
      try {
        v = JSON.parse(m.data) as typeof v;
      } catch {
        return;
      }
      if (v.type === "viewers") {
        const more = (v.count ?? 0) > h.viewers;
        h.viewers = v.count ?? 0;
        hostEvent(h, "viewers", { count: h.viewers });
        // Someone just came: they need a picture before anything changes.
        if (more) screen.source(h.profile)?.repeat();
      }
      return;
    }
    if (!h.control) return;
    const plain = open(h.key, "v", h.share, Buffer.from(m.data as ArrayBuffer));
    if (!plain || plain[0] !== INPUT) return;
    let list: unknown;
    try {
      list = JSON.parse(plain.subarray(1).toString("utf8"));
    } catch {
      return;
    }
    const src = screen.source(h.profile);
    if (!src || !Array.isArray(list)) return;
    for (const ev of list.slice(0, 200)) if (ev && typeof ev === "object" && typeof (ev as screen.Input).t === "string") void src.input(ev as screen.Input);
  });
  ws.addEventListener("close", (e) => {
    if (h.ws !== ws) return;
    h.ws = null;
    if (h.stopped) return;
    if (over(e.code)) {
      stopHosted(h, why(e.code, e.reason));
      return;
    }
    hostEvent(h, "offline");
    h.tries++;
    h.timer = setTimeout(() => hostConnect(h), backoff(h.tries));
  });
  ws.addEventListener("error", () => {
    /* a close follows */
  });
}

function stopHosted(h: Hosted, reason: string) {
  if (h.stopped) return;
  h.stopped = true;
  hosted.delete(h.share);
  if (h.timer) clearTimeout(h.timer);
  screen.detach(h.profile, `share:${h.share}`);
  try {
    h.ws?.close(1000);
  } catch {
    /* already closed */
  }
  hostEvent(h, "ended", { reason });
}

/** Starts sending a running profile's picture to a share's viewers. */
export async function host(p: { id?: unknown; share?: unknown; url?: unknown; key?: unknown; control?: unknown }) {
  const profile = typeof p.id === "string" ? p.id : "";
  const share = typeof p.share === "string" && /^[\w-]{8,64}$/.test(p.share) ? p.share : "";
  if (!share) throw new RpcError("bad share id", "bad_request");
  if (hosted.has(share)) throw new RpcError("this share is already on", "busy");
  const h: Hosted = { share, profile, url: wsUrl(p.url), key: keyOf(p.key), control: p.control === true, ws: null, stopped: false, tries: 0, viewers: 0, timer: null };
  const key = `share:${share}`;
  await screen.attach(profile, key, (f) => {
    const ws = h.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > MAX_BUFFERED) return;
    ws.send(wire(seal(h.key, "h", h.share, packFrame(f, { control: h.control }))));
  });
  screen.onEnded(key, () => stopHosted(h, "closed"));
  hosted.set(share, h);
  hostConnect(h);
  return { ok: true };
}

export function update(p: { share?: unknown; control?: unknown }) {
  const h = hosted.get(String(p.share));
  if (!h) throw new RpcError("the share is not on", "not_found");
  if (typeof p.control === "boolean") h.control = p.control;
  // The viewers see the change with the next picture.
  screen.source(h.profile)?.repeat();
  return { ok: true };
}

export function stop(p: { share?: unknown }) {
  const h = hosted.get(String(p.share));
  if (!h) return { stopped: false };
  stopHosted(h, "stopped");
  return { stopped: true };
}

export function list() {
  return [...hosted.values()].map((h) => ({ share: h.share, profile: h.profile, control: h.control, viewers: h.viewers, online: h.ws?.readyState === WebSocket.OPEN }));
}

/* ------------------------------------------------------------ watching */

/** Opens a session someone shares; its frames come as a view of the app's viewer. */
export function join(p: { url?: unknown; share?: unknown; key?: unknown }) {
  const url = wsUrl(p.url);
  const share = typeof p.share === "string" ? p.share : "";
  const key = keyOf(p.key);
  const view = randomUUID();
  let ws: WebSocket | null = null;
  let closed = false;
  let tries = 0;
  let control = false;
  let timer: NodeJS.Timeout | null = null;
  let warned = false;

  const connect = () => {
    if (closed) return;
    screen.stateEvent(view, "connecting");
    const sock = new WebSocket(url);
    sock.binaryType = "arraybuffer";
    ws = sock;
    sock.addEventListener("open", () => {
      tries = 0;
    });
    sock.addEventListener("message", (m) => {
      if (typeof m.data === "string") {
        let v: { type?: string; online?: boolean };
        try {
          v = JSON.parse(m.data) as typeof v;
        } catch {
          return;
        }
        if (v.type === "host") screen.stateEvent(view, v.online ? "live" : "waiting");
        return;
      }
      const plain = open(key, "h", share, Buffer.from(m.data as ArrayBuffer));
      if (!plain) {
        // A wrong key reads nothing: say so once rather than show a blank.
        if (!warned) screen.stateEvent(view, "error", { code: "bad_key" });
        warned = true;
        return;
      }
      const f = unpackFrame(plain);
      if (!f) return;
      control = f.meta.control === true;
      screen.frameEvent(view, { jpeg: f.jpeg, meta: f.meta as unknown as screen.FrameMeta });
    });
    sock.addEventListener("close", (e) => {
      if (ws !== sock) return;
      ws = null;
      if (closed) return;
      if (over(e.code)) {
        closed = true;
        screen.dropView(view);
        screen.stateEvent(view, "ended", { reason: why(e.code, e.reason) });
        return;
      }
      tries++;
      screen.stateEvent(view, "connecting");
      timer = setTimeout(connect, backoff(tries));
    });
    sock.addEventListener("error", () => {
      /* a close follows */
    });
  };

  screen.addView(view, {
    kind: "remote",
    close: () => {
      closed = true;
      if (timer) clearTimeout(timer);
      try {
        ws?.close(1000);
      } catch {
        /* already closed */
      }
    },
    input: (ev) => {
      if (!control || !ws || ws.readyState !== WebSocket.OPEN) return;
      const body = Buffer.concat([Buffer.from([INPUT]), Buffer.from(JSON.stringify([ev]))]);
      ws.send(wire(seal(key, "v", share, body)));
    },
  });
  connect();
  log("info", `watching a shared session (${share.slice(0, 8)})`);
  return { view };
}

export function stopAll() {
  for (const h of [...hosted.values()]) stopHosted(h, "stopped");
}

