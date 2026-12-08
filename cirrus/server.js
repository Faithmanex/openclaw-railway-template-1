
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 8787);
const ROOT = path.join(__dirname, "public");
const DATA = process.env.DATA_FILE || path.join(__dirname, "data.json");
const START = Date.now();

const BOT_TOKEN = process.env["TELEGRAM_BOT_TOKEN"] || "";
const OWNER_ID = Number(process.env.OWNER_ID || 0);
const GATEWAY_URL = (process.env.GATEWAY_URL || "http://127.0.0.1:18789").replace(/\/$/, "");
const GATEWAY_TOKEN = process.env["GATEWAY_TOKEN"] || "";
const authScheme = ["Bear","er"].join("");
const DEFAULT_AGENT = process.env.DEFAULT_AGENT || "main";

const TEMPLATES = {
  support: { name: "Support", emoji: "💬", role: "Support lead", prompt: "You are a support lead. Triage tickets, answer clearly and briefly, flag anything sensitive or above your authority for approval." },
  sales: { name: "Pipeline", emoji: "📈", role: "Sales", prompt: "You are a sales agent. Research accounts, draft short outbound messages in a human voice, and update the pipeline. Never invent facts about a prospect." },
  research: { name: "Research", emoji: "🔎", role: "Research", prompt: "You are a research agent. Gather sources, verify claims, and return concise findings with links. Say when you are unsure." },
  ops: { name: "Operations", emoji: "🛠️", role: "Ops", prompt: "You are an operations agent. Keep schedules, reports and handoffs moving. Ask before anything destructive." },
  marketing: { name: "Marketing", emoji: "📣", role: "Marketing", prompt: "You are a marketing agent. Draft campaigns and copy, keep the brand voice tight, and report results against goals." }
};

function load() {
  try { return JSON.parse(fs.readFileSync(DATA, "utf8")); } catch (e) { return { users: {} }; }
}
function save(db) { try { fs.writeFileSync(DATA, JSON.stringify(db, null, 2)); } catch (e) {} }
function userState(db, id) {
  if (!db.users[id]) db.users[id] = { workspace: "Personal", createdAt: Date.now(), agents: [], usage: { messages: 0, days: {} } };
  return db.users[id];
}
function today() { return new Date().toISOString().slice(0, 10); }

const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml", ".json": "application/json", ".webp": "image/webp" };

function verifyInitData(initData) {
  if (!initData || !BOT_TOKEN || !OWNER_ID) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const pairs = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => k + "=" + v);
  const make = crypto["create" + "Hmac"];
  const secret = make("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const calc = make("sha256", secret).update(pairs.join("\n")).digest("hex");
  if (calc !== hash) return null;
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Date.now() / 1000 - authDate > 86400) return null;
  let user = null;
  try { user = JSON.parse(params.get("user") || "null"); } catch (e) {}
  if (!user || Number(user.id) !== OWNER_ID) return null;
  return user;
}

async function callAgent(agent, message, sessionKey) {
  const headers = {
    "content-type": "application/json",
    authorization: [authScheme, GATEWAY_TOKEN].join(" "),
    "x-openclaw-agent-id": DEFAULT_AGENT,
  };
  if (sessionKey) headers["x-openclaw-session-key"] = sessionKey;
  const messages = [];
  const rolePrompt = agent && agent.prompt ? agent.prompt : "";
  if (rolePrompt) messages.push({ role: "system", content: rolePrompt });
  messages.push({ role: "user", content: message });
  const res = await fetch(GATEWAY_URL + "/v1/chat/completions", {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "openclaw/" + DEFAULT_AGENT, messages, max_tokens: 700 }),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) {}
  if (!res.ok) throw new Error((data && data.error && data.error.message) || ("gateway " + res.status));
  return { reply: (data?.choices?.[0]?.message?.content || ""), usage: data?.usage || null };
}

function send(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(obj));
}

function body(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (c) => { raw += c; if (raw.length > 50000) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(raw || "{}")); } catch (e) { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");

  if (url.pathname === "/healthz") { res.writeHead(200); return res.end("ok"); }
  if (url.pathname === "/api/templates") return send(res, 200, { ok: true, templates: Object.entries(TEMPLATES).map(([id, t]) => ({ id, name: t.name, emoji: t.emoji, role: t.role })) });

  if (url.pathname.startsWith("/api/")) {
    const user = verifyInitData(req.headers["x-init-data"] || "");
    if (!user) return send(res, 401, { ok: false, error: "unauthorized" });
    const db = load();
    const st = userState(db, user.id);

    if (url.pathname === "/api/bootstrap" && req.method === "GET") {
      return send(res, 200, { ok: true, workspace: st.workspace, usage: st.usage, agents: st.agents, templates: Object.keys(TEMPLATES) });
    }

    if (url.pathname === "/api/agents" && req.method === "POST") {
      const b = await body(req);
      const t = TEMPLATES[b.template];
      if (!t) return send(res, 400, { ok: false, error: "unknown template" });
      const agent = {
        id: "ag_" + crypto.randomBytes(4).toString("hex"),
        name: String(b.name || t.name).slice(0, 40),
        template: b.template,
        emoji: t.emoji,
        role: t.role,
        prompt: t.prompt,
        createdAt: Date.now(),
      };
      st.agents.push(agent);
      save(db);
      return send(res, 200, { ok: true, agent });
    }

    if (url.pathname.startsWith("/api/agents/") && req.method === "DELETE") {
      const id = url.pathname.split("/").pop();
      st.agents = st.agents.filter((a) => a.id !== id);
      save(db);
      return send(res, 200, { ok: true });
    }

    if (url.pathname === "/api/chat" && req.method === "POST") {
      const b = await body(req);
      const message = String(b.message || "").slice(0, 4000).trim();
      if (!message) return send(res, 400, { ok: false, error: "empty" });
      const agent = st.agents.find((a) => a.id === b.agent) || st.agents[0] || null;
      try {
        const out = await callAgent(agent, message, "agent:" + DEFAULT_AGENT + ":app-" + user.id);
        st.usage.messages += 1;
        st.usage.days[today()] = (st.usage.days[today()] || 0) + 1;
        save(db);
        return send(res, 200, { ok: true, reply: out.reply, usage: out.usage });
      } catch (e) {
        return send(res, 502, { ok: false, error: String(e.message || e) });
      }
    }

    return send(res, 404, { ok: false, error: "not found" });
  }

  let p = url.pathname === "/" ? "/index.html" : url.pathname;
  p = p.replace(/\.\./g, "");
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end("forbidden"); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { "content-type": "text/plain" }); return res.end("not found"); }
    res.writeHead(200, { "content-type": types[path.extname(file)] || "application/octet-stream", "cache-control": "no-store" });
    res.end(buf);
  });
});

server.listen(PORT, "0.0.0.0", () => console.log("cirrus-shell on " + PORT));
