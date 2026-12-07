/**
 * Minimal FTP client (RFC 959 / 2228 / 2428 / 3659) over `cloudflare:sockets`.
 *
 * Workers cannot share sockets between requests, so every driver call opens its own
 * control connection and closes it when done.
 */
import { connect } from "cloudflare:sockets";
import { DriverError } from "@cf-pan/sdk";
import type { Charset } from "./charset";

export type TlsMode = "off" | "explicit" | "implicit";

export interface FtpOptions {
  host: string;
  port: number;
  username: string;
  password: string;
  tls: TlsMode;
  cs: Charset;
}

export interface Reply {
  code: number;
  text: string;
  /** Raw lines of a multi-line reply (without the trailing CRLF). */
  lines: Uint8Array[];
}

export interface Entry {
  name: string;
  size: number;
  isDir: boolean;
  modified?: number;
}

const ascii = new TextEncoder();
const latin = (b: Uint8Array) => String.fromCharCode(...b);

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (!a.length) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** Map an FTP error reply to a DriverError. */
export function ftpError(r: Reply, what: string): DriverError {
  const msg = `${what}: ${r.code} ${r.text}`;
  if (r.code === 530) return new DriverError("UNAUTHORIZED", msg);
  if (r.code === 550 || r.code === 450) {
    if (/exist/i.test(r.text) && !/not exist|no such/i.test(r.text)) return new DriverError("ALREADY_EXISTS", msg);
    if (/permission|denied|not allowed/i.test(r.text)) return new DriverError("FORBIDDEN", msg);
    return new DriverError("NOT_FOUND", msg);
  }
  if (r.code === 552) return new DriverError("FORBIDDEN", msg);
  if (r.code === 421) return new DriverError("RATE_LIMITED", msg);
  if (r.code === 500 || r.code === 502 || r.code === 504) return new DriverError("NOT_SUPPORTED", msg);
  return new DriverError("UPSTREAM", msg);
}

export class FtpConn {
  private sock!: Socket;
  private reader!: ReadableStreamDefaultReader<Uint8Array>;
  private writer!: WritableStreamDefaultWriter<Uint8Array>;
  private buf: Uint8Array = new Uint8Array(0);
  private epsv = true;
  /** A transfer is in progress and its final 226 reply is still unread. */
  private pendingFinal = false;
  /** Server advertised MLST/MLSD in FEAT. */
  mlsd = false;

  private constructor(private o: FtpOptions) {}

  static async open(o: FtpOptions): Promise<FtpConn> {
    const c = new FtpConn(o);
    try {
      await c.login();
    } catch (e) {
      c.close();
      throw e;
    }
    return c;
  }

  private attach(s: Socket) {
    this.sock = s;
    this.reader = s.readable.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    this.writer = s.writable.getWriter() as WritableStreamDefaultWriter<Uint8Array>;
  }

  private async login() {
    const { host, port, tls } = this.o;
    const secureTransport = tls === "implicit" ? "on" : tls === "explicit" ? "starttls" : "off";
    try {
      this.attach(connect({ hostname: host, port }, { secureTransport, allowHalfOpen: false }));
      await this.sock.opened;
    } catch (e) {
      throw new DriverError("UPSTREAM", `cannot connect to ${host}:${port}: ${e instanceof Error ? e.message : e}`);
    }
    let r = await this.read();
    if (r.code !== 220) throw ftpError(r, "greeting");
    if (tls === "explicit") {
      r = await this.cmd("AUTH TLS");
      if (r.code !== 234) throw ftpError(r, "AUTH TLS");
      this.reader.releaseLock();
      this.writer.releaseLock();
      this.attach(this.sock.startTls({ expectedServerHostname: host }));
    }
    r = await this.cmd("USER", this.o.username || "anonymous");
    if (r.code === 331 || r.code === 332) r = await this.cmd("PASS", this.o.password);
    if (r.code !== 230 && r.code !== 202) throw ftpError(r, "login");
    if (tls !== "off") {
      await this.cmd("PBSZ 0");
      r = await this.cmd("PROT P");
      if (r.code !== 200) throw ftpError(r, "PROT P");
    }
    r = await this.cmd("FEAT");
    if (r.code === 211) {
      const feats = r.lines.map((l) => latin(l).trim().toUpperCase());
      this.mlsd = feats.some((f) => f.startsWith("MLST"));
      if (this.o.cs.utf8 && feats.some((f) => f === "UTF8")) await this.cmd("OPTS UTF8 ON");
    }
    r = await this.cmd("TYPE I");
    if (r.code !== 200) throw ftpError(r, "TYPE I");
  }

  private async readLine(): Promise<Uint8Array> {
    for (;;) {
      const i = this.buf.indexOf(10);
      if (i >= 0) {
        const line = this.buf.subarray(0, i > 0 && this.buf[i - 1] === 13 ? i - 1 : i);
        this.buf = this.buf.subarray(i + 1);
        return line;
      }
      const { done, value } = await this.reader.read();
      if (done) throw new DriverError("UPSTREAM", "FTP control connection closed");
      this.buf = concat(this.buf, value);
    }
  }

  /** Read one (possibly multi-line) reply. */
  async read(): Promise<Reply> {
    const first = await this.readLine();
    const head = latin(first.subarray(0, 4));
    const code = Number(head.slice(0, 3));
    if (!Number.isInteger(code)) throw new DriverError("UPSTREAM", "malformed FTP reply");
    const lines: Uint8Array[] = [];
    if (head[3] === "-") {
      for (;;) {
        const l = await this.readLine();
        if (latin(l.subarray(0, 4)) === `${code} `) break;
        lines.push(l);
      }
    }
    return { code, text: this.o.cs.decode(first.subarray(4)).trim(), lines };
  }

  /** Send a command (`arg` is encoded with the configured charset) and read the reply. */
  async cmd(verb: string, arg?: string): Promise<Reply> {
    await this.send(verb, arg);
    return this.read();
  }

  private async send(verb: string, arg?: string) {
    if (arg !== undefined && /[\r\n]/.test(arg)) throw new DriverError("INVALID_CONFIG", "line breaks are not allowed in FTP paths");
    let line: Uint8Array = ascii.encode(verb);
    if (arg !== undefined) line = concat(concat(line, ascii.encode(" ")), this.o.cs.encode(arg));
    await this.writer.write(concat(line, ascii.encode("\r\n")));
  }

  /** Open a passive data connection (EPSV, falling back to PASV). */
  private async dataSocket(): Promise<Socket> {
    let port = 0;
    if (this.epsv) {
      const r = await this.cmd("EPSV");
      const m = /\(([^\d])\1\1(\d+)\1\)/.exec(r.text);
      if (r.code === 229 && m) port = Number(m[2]);
      else this.epsv = false;
    }
    if (!port) {
      const r = await this.cmd("PASV");
      const m = /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/.exec(r.text);
      if (r.code !== 227 || !m) throw ftpError(r, "PASV");
      port = Number(m[5]) * 256 + Number(m[6]);
    }
    // The address returned by PASV is ignored (it is often a private/NATed IP); the control host is used.
    return connect({ hostname: this.o.host, port }, { secureTransport: this.o.tls === "off" ? "off" : "on", allowHalfOpen: true });
  }

  /**
   * Run a transfer command over a fresh data connection. Returns the data socket once the
   * server accepted the command (1xx); the caller must call `finish()` after the transfer.
   */
  async transfer(verb: string, arg?: string, rest?: number): Promise<Socket> {
    const data = await this.dataSocket();
    try {
      if (rest) {
        const r = await this.cmd("REST", String(rest));
        if (r.code !== 350) throw ftpError(r, "REST");
      }
      const r = await this.cmd(verb, arg);
      if (r.code === 226 || r.code === 250) {
        // Some servers answer an empty listing with an immediate completion reply.
        this.pendingFinal = false;
        return data;
      }
      if (r.code !== 125 && r.code !== 150) throw ftpError(r, verb);
      this.pendingFinal = true;
      return data;
    } catch (e) {
      data.close().catch(() => {});
      throw e;
    }
  }

  /** Read the final reply of a transfer. */
  async finish(what: string) {
    if (!this.pendingFinal) return;
    this.pendingFinal = false;
    const r = await this.read();
    if (r.code !== 226 && r.code !== 250) throw ftpError(r, what);
  }

  /** Read a whole data connection into memory (used for listings only). */
  async readAll(verb: string, arg?: string): Promise<Uint8Array> {
    const data = await this.transfer(verb, arg);
    let out: Uint8Array = new Uint8Array(0);
    try {
      const rd = data.readable.getReader() as ReadableStreamDefaultReader<Uint8Array>;
      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        out = concat(out, value);
      }
    } finally {
      data.close().catch(() => {});
    }
    await this.finish(verb);
    return out;
  }

  /** List a directory (absolute path, or the current directory when `path` is undefined). */
  async list(path?: string): Promise<Entry[]> {
    const raw = await this.readAll(this.mlsd ? "MLSD" : "LIST", path);
    const out: Entry[] = [];
    for (const line of splitLines(raw)) {
      const e = this.mlsd ? parseMlsx(this.o.cs.decode(line)) : parseList(this.o.cs.decode(line));
      if (e && e.name !== "." && e.name !== ".." && !e.name.includes("/")) out.push(e);
    }
    return out;
  }

  /** Stat a single path via MLST. Returns null if it does not exist, undefined if MLST is unavailable. */
  async stat(path: string): Promise<Entry | null | undefined> {
    if (!this.mlsd) return undefined;
    const r = await this.cmd("MLST", path);
    if (r.code === 550) return null;
    if (r.code !== 250) return undefined;
    for (const l of r.lines) {
      const e = parseMlsx(this.o.cs.decode(l).replace(/^ /, ""));
      if (e) return e;
    }
    return undefined;
  }

  async ok(verb: string, arg: string | undefined, codes: number[]) {
    const r = await this.cmd(verb, arg);
    if (!codes.includes(r.code)) throw ftpError(r, verb);
  }

  close() {
    this.writer?.write(ascii.encode("QUIT\r\n")).catch(() => {});
    this.sock?.close().catch(() => {});
  }
}

function* splitLines(b: Uint8Array) {
  let start = 0;
  for (let i = 0; i <= b.length; i++) {
    if (i === b.length || b[i] === 10) {
      let end = i;
      if (end > start && b[end - 1] === 13) end--;
      if (end > start) yield b.subarray(start, end);
      start = i + 1;
    }
  }
}

/** RFC 3659 fact line: `type=file;size=12;modify=20240101120000; name`. */
export function parseMlsx(line: string): Entry | null {
  const sp = line.indexOf(" ");
  if (sp < 0) return null;
  const facts: Record<string, string> = {};
  for (const f of line.slice(0, sp).split(";")) {
    const eq = f.indexOf("=");
    if (eq > 0) facts[f.slice(0, eq).toLowerCase()] = f.slice(eq + 1);
  }
  const type = (facts.type ?? "").toLowerCase();
  if (type === "cdir" || type === "pdir") return null;
  let name = line.slice(sp + 1);
  name = name.slice(name.lastIndexOf("/") + 1) || name;
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d{1,3}))?/.exec(facts.modify ?? "");
  return {
    name,
    size: Number(facts.size ?? facts.sizd ?? 0) || 0,
    isDir: type === "dir",
    modified: m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], m[7] ? Number(m[7].padEnd(3, "0")) : 0) : undefined,
  };
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** UNIX `ls -l` style or DOS/IIS style LIST line. */
export function parseList(line: string): Entry | null {
  const unix = /^([-dlbcpsD])\S{9}\S*\s+.*?(\d+)\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{1,2}:\d{2}|\d{4})\s+(.+)$/.exec(line);
  if (unix) {
    const mon = MONTHS.indexOf(unix[3].toLowerCase());
    if (mon < 0) return null;
    const day = Number(unix[4]);
    let modified: number;
    if (unix[5].includes(":")) {
      const [h, mi] = unix[5].split(":").map(Number);
      const now = new Date();
      modified = Date.UTC(now.getUTCFullYear(), mon, day, h, mi);
      if (modified > now.getTime() + 86400_000) modified = Date.UTC(now.getUTCFullYear() - 1, mon, day, h, mi);
    } else modified = Date.UTC(Number(unix[5]), mon, day);
    let name = unix[6];
    if (unix[1] === "l") {
      const arrow = name.indexOf(" -> ");
      if (arrow >= 0) name = name.slice(0, arrow);
    }
    return { name, size: Number(unix[2]), isDir: unix[1] === "d" || unix[1] === "D", modified };
  }
  const dos = /^(\d{2})-(\d{2})-(\d{2,4})\s+(\d{1,2}):(\d{2})\s*([AP]M)?\s+(<DIR>|\d+)\s+(.+)$/i.exec(line);
  if (dos) {
    let year = Number(dos[3]);
    if (year < 100) year += year < 70 ? 2000 : 1900;
    let h = Number(dos[4]) % 12;
    if (!dos[6]) h = Number(dos[4]);
    else if (dos[6].toUpperCase() === "PM") h += 12;
    const isDir = dos[7].toUpperCase() === "<DIR>";
    return {
      name: dos[8],
      size: isDir ? 0 : Number(dos[7]),
      isDir,
      modified: Date.UTC(year, Number(dos[1]) - 1, Number(dos[2]), h, Number(dos[5])),
    };
  }
  return null;
}
