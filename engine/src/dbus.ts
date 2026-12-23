/**
 * A small D-Bus client (Linux session bus), enough to ask the desktop's
 * keyring for a browser's "Safe Storage" password: the Secret Service
 * (GNOME Keyring, KeePassXC, KWallet 6) or KWallet's own interface.
 *
 * Written here rather than shelling out: secret-tool, gdbus and busctl are
 * all optional packages, and a call that needs a session (the Secret
 * Service's) cannot span several command runs. Only what those calls need is
 * covered: method calls, their replies and errors, and signals (a keyring's
 * unlock prompt answers with one). Little-endian messages, EXTERNAL auth.
 */
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";

/** A variant to send: its signature and value. Variants read back come as the same pair. */
export type Variant = [string, unknown];

export class DBusError extends Error {
  constructor(
    readonly name: string,
    message: string,
  ) {
    super(message ? `${name}: ${message}` : name);
  }
}

/* ------------------------------------------------------------ signatures */

/** The first complete type in `sig` from `at`, and where the next one starts. */
function oneType(sig: string, at: number): number {
  const c = sig[at];
  if (c === "a") return oneType(sig, at + 1);
  if (c === "(" || c === "{") {
    const close = c === "(" ? ")" : "}";
    let i = at + 1;
    while (sig[i] !== close) {
      if (i >= sig.length) throw new Error(`bad D-Bus signature: ${sig}`);
      i = oneType(sig, i);
    }
    return i + 1;
  }
  if (!c || !"ybnqiuxtdsogvh".includes(c)) throw new Error(`bad D-Bus signature: ${sig}`);
  return at + 1;
}

export function splitTypes(sig: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < sig.length; ) {
    const next = oneType(sig, i);
    out.push(sig.slice(i, next));
    i = next;
  }
  return out;
}

function alignOf(t: string): number {
  switch (t[0]) {
    case "y":
    case "g":
    case "v":
      return 1;
    case "n":
    case "q":
      return 2;
    case "x":
    case "t":
    case "d":
    case "(":
    case "{":
      return 8;
    default:
      return 4;
  }
}

/* ------------------------------------------------------------ writing */

class Writer {
  private buf = Buffer.alloc(256);
  len = 0;

  private room(n: number) {
    if (this.len + n <= this.buf.length) return;
    const bigger = Buffer.alloc(Math.max(this.buf.length * 2, this.len + n));
    this.buf.copy(bigger, 0, 0, this.len);
    this.buf = bigger;
  }

  align(n: number) {
    const pad = (n - (this.len % n)) % n;
    this.room(pad);
    this.buf.fill(0, this.len, this.len + pad);
    this.len += pad;
  }

  bytes(b: Buffer) {
    this.room(b.length);
    b.copy(this.buf, this.len);
    this.len += b.length;
  }

  u8(v: number) {
    this.room(1);
    this.buf.writeUInt8(v, this.len++);
  }

  u32(v: number) {
    this.align(4);
    this.room(4);
    this.buf.writeUInt32LE(v >>> 0, this.len);
    this.len += 4;
  }

  /** Overwrites a u32 written earlier (an array's length). */
  setU32(at: number, v: number) {
    this.buf.writeUInt32LE(v, at);
  }

  value(t: string, v: unknown): void {
    switch (t[0]) {
      case "y":
        return this.u8(Number(v));
      case "b":
        return this.u32(v ? 1 : 0);
      case "n":
      case "q":
        this.align(2);
        this.room(2);
        if (t === "n") this.buf.writeInt16LE(Number(v), this.len);
        else this.buf.writeUInt16LE(Number(v), this.len);
        this.len += 2;
        return;
      case "i":
        this.align(4);
        this.room(4);
        this.buf.writeInt32LE(Number(v), this.len);
        this.len += 4;
        return;
      case "u":
      case "h":
        return this.u32(Number(v));
      case "x":
      case "t":
        this.align(8);
        this.room(8);
        if (t === "x") this.buf.writeBigInt64LE(BigInt(v as number | bigint), this.len);
        else this.buf.writeBigUInt64LE(BigInt(v as number | bigint), this.len);
        this.len += 8;
        return;
      case "d":
        this.align(8);
        this.room(8);
        this.buf.writeDoubleLE(Number(v), this.len);
        this.len += 8;
        return;
      case "s":
      case "o": {
        const b = Buffer.from(String(v), "utf8");
        this.u32(b.length);
        this.bytes(b);
        return this.u8(0);
      }
      case "g": {
        const b = Buffer.from(String(v), "ascii");
        this.u8(b.length);
        this.bytes(b);
        return this.u8(0);
      }
      case "v": {
        const [sig, inner] = v as Variant;
        this.value("g", sig);
        return this.value(sig, inner);
      }
      case "(": {
        this.align(8);
        const parts = splitTypes(t.slice(1, -1));
        const list = v as unknown[];
        parts.forEach((p, i) => this.value(p, list[i]));
        return;
      }
      case "a": {
        const el = t.slice(1);
        this.u32(0);
        const lenAt = this.len - 4;
        this.align(alignOf(el));
        const start = this.len;
        if (el === "y") this.bytes(Buffer.from(v as Uint8Array));
        else if (el[0] === "{") {
          const [kt, vt] = splitTypes(el.slice(1, -1));
          const entries = v instanceof Map ? [...v.entries()] : Array.isArray(v) ? (v as [unknown, unknown][]) : Object.entries(v as object);
          for (const [k, val] of entries) {
            this.align(8);
            this.value(kt, k);
            this.value(vt, val);
          }
        } else for (const item of v as unknown[]) this.value(el, item);
        this.setU32(lenAt, this.len - start);
        return;
      }
      default:
        throw new Error(`cannot write D-Bus type ${t}`);
    }
  }

  done(): Buffer {
    return this.buf.subarray(0, this.len);
  }
}

/* ------------------------------------------------------------ reading */

class Reader {
  constructor(
    private buf: Buffer,
    public pos = 0,
  ) {}

  align(n: number) {
    this.pos += (n - (this.pos % n)) % n;
  }

  private need(n: number) {
    if (this.pos + n > this.buf.length) throw new Error("truncated D-Bus message");
  }

  u32(): number {
    this.align(4);
    this.need(4);
    const v = this.buf.readUInt32LE(this.pos);
    this.pos += 4;
    return v;
  }

  value(t: string): unknown {
    switch (t[0]) {
      case "y":
        this.need(1);
        return this.buf[this.pos++];
      case "b":
        return this.u32() !== 0;
      case "n":
      case "q": {
        this.align(2);
        this.need(2);
        const v = t === "n" ? this.buf.readInt16LE(this.pos) : this.buf.readUInt16LE(this.pos);
        this.pos += 2;
        return v;
      }
      case "i": {
        this.align(4);
        this.need(4);
        const v = this.buf.readInt32LE(this.pos);
        this.pos += 4;
        return v;
      }
      case "u":
      case "h":
        return this.u32();
      case "x":
      case "t": {
        this.align(8);
        this.need(8);
        const v = t === "x" ? this.buf.readBigInt64LE(this.pos) : this.buf.readBigUInt64LE(this.pos);
        this.pos += 8;
        return v;
      }
      case "d": {
        this.align(8);
        this.need(8);
        const v = this.buf.readDoubleLE(this.pos);
        this.pos += 8;
        return v;
      }
      case "s":
      case "o": {
        const n = this.u32();
        this.need(n + 1);
        const s = this.buf.toString("utf8", this.pos, this.pos + n);
        this.pos += n + 1;
        return s;
      }
      case "g": {
        this.need(1);
        const n = this.buf[this.pos++];
        this.need(n + 1);
        const s = this.buf.toString("ascii", this.pos, this.pos + n);
        this.pos += n + 1;
        return s;
      }
      case "v": {
        const sig = this.value("g") as string;
        return [sig, this.value(sig)] as Variant;
      }
      case "(": {
        this.align(8);
        return splitTypes(t.slice(1, -1)).map((p) => this.value(p));
      }
      case "a": {
        const el = t.slice(1);
        const n = this.u32();
        this.align(alignOf(el));
        const end = this.pos + n;
        this.need(n);
        if (el === "y") {
          const b = Buffer.from(this.buf.subarray(this.pos, end));
          this.pos = end;
          return b;
        }
        const out: unknown[] = [];
        if (el[0] === "{") {
          const [kt, vt] = splitTypes(el.slice(1, -1));
          while (this.pos < end) {
            this.align(8);
            out.push([this.value(kt), this.value(vt)]);
          }
        } else while (this.pos < end) out.push(this.value(el));
        return out;
      }
      default:
        throw new Error(`cannot read D-Bus type ${t}`);
    }
  }
}

/* ------------------------------------------------------------ messages */

const CALL = 1;
const RETURN = 2;
const ERROR = 3;
const SIGNAL = 4;
const FIELD = { path: 1, interface: 2, member: 3, errorName: 4, replySerial: 5, destination: 6, sender: 7, signature: 8 } as const;
const FIELD_TYPE: Record<number, string> = { 1: "o", 2: "s", 3: "s", 4: "s", 5: "u", 6: "s", 7: "s", 8: "g" };

interface Message {
  type: number;
  serial: number;
  path?: string;
  interface?: string;
  member?: string;
  errorName?: string;
  replySerial?: number;
  signature: string;
  body: unknown[];
}

export function encodeCall(serial: number, m: { destination?: string; path: string; interface?: string; member: string; signature?: string; body?: unknown[] }): Buffer {
  const fields: [number, Variant][] = [
    [FIELD.path, ["o", m.path]],
    [FIELD.member, ["s", m.member]],
  ];
  if (m.interface) fields.push([FIELD.interface, ["s", m.interface]]);
  if (m.destination) fields.push([FIELD.destination, ["s", m.destination]]);
  if (m.signature) fields.push([FIELD.signature, ["g", m.signature]]);
  const body = new Writer();
  if (m.signature) splitTypes(m.signature).forEach((t, i) => body.value(t, m.body?.[i]));
  const head = new Writer();
  head.u8("l".charCodeAt(0));
  head.u8(CALL);
  head.u8(0);
  head.u8(1);
  head.u32(body.len);
  head.u32(serial);
  head.value("a(yv)", fields);
  head.align(8);
  head.bytes(body.done());
  return head.done();
}

/** One whole message at the start of `buf`, or null when more bytes are needed. */
export function decodeMessage(buf: Buffer): { message: Message; size: number } | null {
  if (buf.length < 16) return null;
  if (buf[0] !== "l".charCodeAt(0) && buf[0] !== "B".charCodeAt(0)) throw new Error("bad D-Bus message");
  if (buf[0] === "B".charCodeAt(0)) throw new Error("big-endian D-Bus messages are not supported");
  const bodyLen = buf.readUInt32LE(4);
  const fieldsLen = buf.readUInt32LE(12);
  const headerEnd = 16 + fieldsLen + ((8 - ((16 + fieldsLen) % 8)) % 8);
  const size = headerEnd + bodyLen;
  if (buf.length < size) return null;
  const msg = buf.subarray(0, size);
  const r = new Reader(msg, 12);
  const fields = r.value("a(yv)") as [number, Variant][];
  const message: Message = { type: msg[1], serial: msg.readUInt32LE(8), signature: "", body: [] };
  for (const [code, [, v]] of fields) {
    if (!FIELD_TYPE[code]) continue;
    const name = (Object.keys(FIELD) as (keyof typeof FIELD)[]).find((k) => FIELD[k] === code)!;
    (message as unknown as Record<string, unknown>)[name] = v;
  }
  if (message.signature) {
    const body = new Reader(msg, headerEnd);
    message.body = splitTypes(message.signature).map((t) => body.value(t));
  }
  return { message, size };
}

/* ------------------------------------------------------------ the connection */

/** Where the session bus listens: its address, or $XDG_RUNTIME_DIR/bus. */
export function sessionBusPath(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const addr of (env.DBUS_SESSION_BUS_ADDRESS ?? "").split(";")) {
    if (!addr.startsWith("unix:")) continue;
    const params = Object.fromEntries(
      addr
        .slice(5)
        .split(",")
        .map((kv) => {
          const i = kv.indexOf("=");
          return [kv.slice(0, i), decodeURIComponent(kv.slice(i + 1))];
        }),
    );
    if (params.path) return params.path;
    // Linux abstract sockets: Node.js reaches them by a path starting with NUL.
    if (params.abstract) return `\0${params.abstract}`;
  }
  const runtime = env.XDG_RUNTIME_DIR;
  if (runtime && fs.existsSync(path.join(runtime, "bus"))) return path.join(runtime, "bus");
  return null;
}

type Pending = { resolve: (m: Message) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };

export class Bus {
  private serial = 1;
  private pending = new Map<number, Pending>();
  private listeners = new Set<(m: Message) => void>();
  private inbox: Buffer = Buffer.alloc(0);
  private closed = false;

  private constructor(private sock: net.Socket) {
    sock.on("data", (d) => this.receive(d));
    sock.on("close", () => this.fail(new Error("the D-Bus connection closed")));
    sock.on("error", (e) => this.fail(e));
  }

  /** Connects to the session bus and says hello; throws when there is none. */
  static async session(timeoutMs = 5000): Promise<Bus> {
    if (process.platform !== "linux") throw new Error("no D-Bus session bus on this system");
    const where = sessionBusPath();
    if (!where) throw new Error("no D-Bus session bus");
    const sock = net.createConnection(where);
    const timer = setTimeout(() => sock.destroy(new Error("the D-Bus session bus did not answer")), timeoutMs);
    try {
      await new Promise<void>((resolve, reject) => {
        sock.once("connect", resolve);
        sock.once("error", reject);
      });
      const uid = String(process.getuid?.() ?? 0);
      sock.write(`\0AUTH EXTERNAL ${Buffer.from(uid).toString("hex")}\r\n`);
      const line = await new Promise<string>((resolve, reject) => {
        let got = "";
        const onData = (d: Buffer) => {
          got += d.toString("latin1");
          if (got.includes("\r\n")) {
            sock.off("data", onData);
            resolve(got.slice(0, got.indexOf("\r\n")));
          }
        };
        sock.on("data", onData);
        sock.once("error", reject);
        sock.once("close", () => reject(new Error("the D-Bus session bus closed the connection")));
      });
      if (!line.startsWith("OK ")) throw new Error(`the D-Bus session bus refused us: ${line}`);
      sock.write("BEGIN\r\n");
    } catch (e) {
      sock.destroy();
      throw e;
    } finally {
      clearTimeout(timer);
    }
    const bus = new Bus(sock);
    await bus.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "Hello", "", [], timeoutMs);
    return bus;
  }

  private receive(d: Buffer) {
    this.inbox = this.inbox.length ? Buffer.concat([this.inbox, d]) : d;
    for (;;) {
      let got: ReturnType<typeof decodeMessage>;
      try {
        got = decodeMessage(this.inbox);
      } catch (e) {
        this.fail(e as Error);
        this.sock.destroy();
        return;
      }
      if (!got) return;
      this.inbox = this.inbox.subarray(got.size);
      const m = got.message;
      if ((m.type === RETURN || m.type === ERROR) && m.replySerial !== undefined) {
        const p = this.pending.get(m.replySerial);
        if (!p) continue;
        this.pending.delete(m.replySerial);
        clearTimeout(p.timer);
        if (m.type === RETURN) p.resolve(m);
        else p.reject(new DBusError(m.errorName ?? "org.freedesktop.DBus.Error.Failed", typeof m.body[0] === "string" ? m.body[0] : ""));
      } else if (m.type === SIGNAL) {
        for (const l of this.listeners) l(m);
      }
    }
  }

  private fail(e: Error) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(e);
    }
    this.pending.clear();
  }

  /** Calls a method and resolves with its reply's values. */
  call(destination: string, objectPath: string, iface: string, member: string, signature: string, body: unknown[], timeoutMs = 10_000): Promise<unknown[]> {
    if (this.closed) return Promise.reject(new Error("the D-Bus connection is closed"));
    const serial = this.serial++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(serial);
        reject(new DBusError("org.freedesktop.DBus.Error.NoReply", `${iface}.${member} did not answer`));
      }, timeoutMs);
      this.pending.set(serial, { resolve: (m) => resolve(m.body), reject, timer });
      this.sock.write(encodeCall(serial, { destination, path: objectPath, interface: iface, member, signature, body }));
    });
  }

  /** The values of the first signal `member` of `iface` sent from `objectPath` (subscribed first). */
  async signal(objectPath: string, iface: string, member: string, start: () => Promise<unknown>, timeoutMs: number): Promise<unknown[]> {
    const rule = `type='signal',interface='${iface}',member='${member}',path='${objectPath}'`;
    await this.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "AddMatch", "s", [rule]);
    let listener: ((m: Message) => void) | null = null;
    let timer: NodeJS.Timeout | undefined;
    try {
      const arrived = new Promise<unknown[]>((resolve, reject) => {
        listener = (m) => {
          if (m.path === objectPath && m.interface === iface && m.member === member) resolve(m.body);
        };
        this.listeners.add(listener);
        timer = setTimeout(() => reject(new DBusError("org.freedesktop.DBus.Error.Timeout", `no ${member} signal`)), timeoutMs);
      });
      await start();
      return await arrived;
    } finally {
      clearTimeout(timer);
      if (listener) this.listeners.delete(listener);
      await this.call("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "RemoveMatch", "s", [rule]).catch(() => undefined);
    }
  }

  close() {
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("the D-Bus connection is closed"));
    }
    this.pending.clear();
    this.sock.destroy();
  }
}
