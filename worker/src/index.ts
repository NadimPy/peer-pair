// peer-pair relay: pairs two Claude Code sessions via a short-lived code and
// relays messages between them over WebSockets. It never sees credentials for
// anything other than itself, and it has no access to either side's systems.
import { DurableObject } from "cloudflare:workers";

export interface Env {
  ROOM: DurableObjectNamespace<Room>;
  PAIR_KEY: string;
}

const JOIN_WINDOW_MS = 30 * 60 * 1000; // code must be redeemed within 30 min
const ROOM_TTL_MS = 12 * 60 * 60 * 1000; // a pairing lives at most 12h
const MAX_MSG_BYTES = 64 * 1024;
const MAX_QUEUE = 100;

type Role = "host" | "guest";
type Attachment = { role: Role | null; name: string | null; authed: boolean };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function randomToken(bytes = 32): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// Human-friendly code: 3 groups of 4 chars from an unambiguous alphabet (~62 bits).
function randomCode(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const b = crypto.getRandomValues(new Uint8Array(12));
  const s = [...b].map((x) => alphabet[x % alphabet.length]).join("");
  return `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
}

function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function validCode(code: unknown): code is string {
  return typeof code === "string" && /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/.test(code);
}

function cleanName(name: unknown): string {
  return typeof name === "string" ? name.replace(/[^\w .@-]/g, "").slice(0, 40) || "peer" : "peer";
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    // WebSocket: authenticated by a per-role token sent as the first message.
    if (url.pathname === "/ws") {
      const code = url.searchParams.get("code");
      if (!validCode(code)) return json({ error: "bad code" }, 400);
      if (req.headers.get("Upgrade") !== "websocket") return json({ error: "expected websocket" }, 426);
      const stub = env.ROOM.get(env.ROOM.idFromName(code));
      return stub.fetch(new Request("https://room/ws", req));
    }

    // Everything else requires the shared relay key.
    const auth = req.headers.get("Authorization") ?? "";
    if (!env.PAIR_KEY || !safeEqual(auth, `Bearer ${env.PAIR_KEY}`)) {
      return json({ error: "unauthorized" }, 401);
    }
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);

    let body: Record<string, unknown> = {};
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      /* empty body is fine for /pair */
    }

    if (url.pathname === "/pair") {
      const code = randomCode();
      const stub = env.ROOM.get(env.ROOM.idFromName(code));
      const token = await stub.init(cleanName(body.name));
      return json({ code, token, joinWindowMinutes: JOIN_WINDOW_MS / 60000 });
    }

    if (url.pathname === "/join") {
      if (!validCode(body.code)) return json({ error: "bad code" }, 400);
      const stub = env.ROOM.get(env.ROOM.idFromName(body.code));
      const res = await stub.claim(cleanName(body.name));
      return "error" in res ? json(res, 410) : json(res);
    }

    if (url.pathname === "/end") {
      if (!validCode(body.code) || typeof body.token !== "string") return json({ error: "bad request" }, 400);
      const stub = env.ROOM.get(env.ROOM.idFromName(body.code));
      const ok = await stub.end(body.token);
      return ok ? json({ ok: true }) : json({ error: "unauthorized" }, 401);
    }

    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;

type Meta = {
  createdAt: number;
  joinBy: number;
  hostToken: string;
  hostName: string;
  guestToken: string | null;
  guestName: string | null;
  ended: boolean;
};

export class Room extends DurableObject<Env> {
  private async meta(): Promise<Meta | undefined> {
    return this.ctx.storage.get<Meta>("meta");
  }

  async init(hostName: string): Promise<string> {
    const now = Date.now();
    const hostToken = randomToken();
    await this.ctx.storage.put<Meta>("meta", {
      createdAt: now,
      joinBy: now + JOIN_WINDOW_MS,
      hostToken,
      hostName,
      guestToken: null,
      guestName: null,
      ended: false,
    });
    await this.ctx.storage.setAlarm(now + ROOM_TTL_MS);
    return hostToken;
  }

  // Codes are single-use: the first valid join claims the guest seat.
  async claim(guestName: string): Promise<{ token: string; hostName: string } | { error: string }> {
    const m = await this.meta();
    if (!m || m.ended) return { error: "unknown or ended code" };
    if (m.guestToken) return { error: "code already used" };
    if (Date.now() > m.joinBy) return { error: "code expired" };
    m.guestToken = randomToken();
    m.guestName = guestName;
    await this.ctx.storage.put("meta", m);
    this.sendTo("host", { type: "presence", event: "joined", name: guestName });
    return { token: m.guestToken, hostName: m.hostName };
  }

  async end(token: string): Promise<boolean> {
    const m = await this.meta();
    if (!m) return true;
    const ok = safeEqual(token, m.hostToken) || (m.guestToken !== null && safeEqual(token, m.guestToken));
    if (!ok) return false;
    await this.shutdown("ended by peer");
    return true;
  }

  async alarm(): Promise<void> {
    await this.shutdown("pairing expired");
  }

  private async shutdown(reason: string): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(JSON.stringify({ type: "ended", reason }));
        ws.close(4000, reason);
      } catch {
        /* already closed */
      }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.put("meta", { ended: true } as Partial<Meta>);
  }

  async fetch(req: Request): Promise<Response> {
    const m = await this.meta();
    if (!m || m.ended) return json({ error: "unknown or ended code" }, 410);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ role: null, name: null, authed: false } satisfies Attachment);
    // Unauthenticated sockets get 10s to prove themselves.
    setTimeout(() => {
      const a = server.deserializeAttachment() as Attachment | null;
      if (!a?.authed) try { server.close(4001, "auth timeout"); } catch { /* closed */ }
    }, 10_000);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (typeof raw !== "string" || raw.length > MAX_MSG_BYTES) {
      ws.close(4002, "message too large or binary");
      return;
    }
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    const att = ws.deserializeAttachment() as Attachment;
    const m = await this.meta();
    if (!m || m.ended) {
      ws.close(4000, "ended");
      return;
    }

    if (!att.authed) {
      if (data.type !== "auth" || typeof data.token !== "string") {
        ws.close(4001, "auth required");
        return;
      }
      let role: Role | null = null;
      if (safeEqual(data.token, m.hostToken)) role = "host";
      else if (m.guestToken && safeEqual(data.token, m.guestToken)) role = "guest";
      if (!role) {
        ws.close(4001, "bad token");
        return;
      }
      // A reconnect replaces any older socket for the same role.
      for (const old of this.socketsFor(role)) {
        if (old === ws) continue;
        try { old.close(4003, "replaced by new connection"); } catch { /* closed */ }
      }
      const name = role === "host" ? m.hostName : (m.guestName ?? "peer");
      ws.serializeAttachment({ role, name, authed: true } satisfies Attachment);
      const other: Role = role === "host" ? "guest" : "host";
      const peerOnline = this.socketsFor(other).length > 0;
      ws.send(JSON.stringify({
        type: "ready",
        role,
        peerName: role === "host" ? m.guestName : m.hostName,
        peerOnline,
      }));
      this.sendTo(other, { type: "presence", event: "online", name });
      // Flush anything queued while this side was offline.
      const queue = (await this.ctx.storage.get<string[]>(`queue:${role}`)) ?? [];
      for (const item of queue) ws.send(item);
      await this.ctx.storage.delete(`queue:${role}`);
      return;
    }

    if (data.type === "msg" && typeof data.text === "string" && data.text.length > 0) {
      const role = att.role as Role;
      const other: Role = role === "host" ? "guest" : "host";
      const id = typeof data.id === "string" ? data.id.slice(0, 64) : randomToken(8);
      const out = JSON.stringify({ type: "msg", id, from: att.name, text: data.text, ts: Date.now() });
      const delivered = this.sendRaw(other, out);
      if (!delivered) {
        const key = `queue:${other}`;
        const queue = (await this.ctx.storage.get<string[]>(key)) ?? [];
        if (queue.length >= MAX_QUEUE) {
          ws.send(JSON.stringify({ type: "ack", id, status: "dropped", reason: "peer queue full" }));
          return;
        }
        queue.push(out);
        await this.ctx.storage.put(key, queue);
      }
      ws.send(JSON.stringify({ type: "ack", id, status: delivered ? "delivered" : "queued" }));
      return;
    }

    if (data.type === "ping") ws.send(JSON.stringify({ type: "pong" }));
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const att = ws.deserializeAttachment() as Attachment | null;
    if (!att?.authed || !att.role) return;
    // Only announce offline if no other socket for this role remains.
    const remaining = this.socketsFor(att.role).filter((s) => s !== ws);
    if (remaining.length === 0) {
      this.sendTo(att.role === "host" ? "guest" : "host", { type: "presence", event: "offline", name: att.name });
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  private socketsFor(role: Role): WebSocket[] {
    return this.ctx.getWebSockets().filter((s) => {
      const a = s.deserializeAttachment() as Attachment | null;
      return a?.authed && a.role === role && s.readyState === WebSocket.OPEN;
    });
  }

  private sendRaw(role: Role, out: string): boolean {
    let sent = false;
    for (const s of this.socketsFor(role)) {
      try {
        s.send(out);
        sent = true;
      } catch {
        /* closed */
      }
    }
    return sent;
  }

  private sendTo(role: Role, msg: unknown): boolean {
    return this.sendRaw(role, JSON.stringify(msg));
  }
}
