export class AdminBridgeDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.latestSnapshot = {
      players: [],
      resources: [],
      bans: [],
      server: {},
      chat: [],
      lastSyncAt: 0,
    };
    this.commandQueue = [];
    this.resultsMap = new Map();
    this.sessions = new Map();
  }

  corsHeaders() {
    return {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, x-bridge-secret",
    };
  }

  json(status, data) {
    return new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json", ...this.corsHeaders() },
    });
  }

  async enqueueAndWait(username, action, payload, timeoutMs = 7000) {
    const id = crypto.randomUUID();
    this.commandQueue.push({ id, username, action, payload });

    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (this.resultsMap.has(id)) {
        const res = this.resultsMap.get(id);
        this.resultsMap.delete(id);
        return res;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return { ok: false, error: "MTA server sync timeout. Is the server running?" };
  }

  getSession(request) {
    const auth = request.headers.get("Authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const sess = this.sessions.get(token);
    if (!sess || sess.expiresAt < Date.now()) {
      this.sessions.delete(token);
      return null;
    }
    return sess;
  }

  async fetch(request) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: this.corsHeaders() });
    }

    const url = new URL(request.url).pathname;
    const secret = this.env.BRIDGE_SECRET || "CHANGE_ME_SECRET_KEY";

    if (request.method === "GET" && url === "/") {
      return this.json(200, {
        ok: true,
        service: "ECRP MTA Admin Bridge (Cloudflare Worker)",
        mtaConnected: Date.now() - this.latestSnapshot.lastSyncAt < 10000,
      });
    }

    if (request.method === "POST" && url === "/mta/sync") {
      if (request.headers.get("x-bridge-secret") !== secret) {
        return this.json(403, { ok: false, error: "Invalid bridge secret" });
      }
      let rawBody = {};
      try {
        rawBody = await request.json();
      } catch {}
      const snap = Array.isArray(rawBody) ? rawBody[0] : rawBody;
      if (snap && typeof snap === "object") {
        if (Array.isArray(snap.results)) {
          for (const r of snap.results) {
            if (r && r.id) this.resultsMap.set(r.id, r);
          }
        }
        this.latestSnapshot = {
          players: Array.isArray(snap.players) ? snap.players : [],
          resources: Array.isArray(snap.resources) ? snap.resources : [],
          bans: Array.isArray(snap.bans) ? snap.bans : [],
          server: snap.server || {},
          chat: Array.isArray(snap.chat) ? snap.chat : [],
          lastSyncAt: Date.now(),
        };
      }
      const cmds = this.commandQueue.splice(0, this.commandQueue.length);
      return this.json(200, { ok: true, commands: cmds });
    }

    if (request.method === "POST" && url === "/api/login") {
      const body = await request.json().catch(() => ({}));
      const username = String(body.username || "").trim();
      const password = String(body.password || "");
      if (!username || !password) {
        return this.json(400, { ok: false, error: "Username and password required." });
      }
      const result = await this.enqueueAndWait(username, "login", { password });
      if (!result.ok) {
        return this.json(401, result);
      }
      const token = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
      this.sessions.set(token, { username, expiresAt: Date.now() + 12 * 60 * 60 * 1000 });
      return this.json(200, { ok: true, token, username, server: this.latestSnapshot.server });
    }

    const sess = this.getSession(request);
    if (!sess) {
      return this.json(401, { ok: false, error: "Session expired. Please log in again." });
    }

    if (request.method === "GET" && url === "/api/dashboard") {
      return this.json(200, {
        ok: true,
        mtaConnected: Date.now() - this.latestSnapshot.lastSyncAt < 10000,
        ...this.latestSnapshot,
      });
    }

    if (request.method === "POST" && url === "/api/action") {
      const body = await request.json().catch(() => ({}));
      const result = await this.enqueueAndWait(sess.username, body.action, body.payload || {});
      return this.json(result.ok ? 200 : 400, result);
    }

    return this.json(404, { ok: false, error: "Not found" });
  }
}

export default {
  async fetch(request, env) {
    const id = env.ADMIN_BRIDGE.idFromName("ecrp-main");
    const stub = env.ADMIN_BRIDGE.get(id);
    return stub.fetch(request);
  },
};
