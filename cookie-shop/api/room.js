// Two-player rooms. Each room is one Redis hash: "meta" plus one field per seat ("p0", "p1").
// Uses the Upstash REST API, so there is nothing to install. Vercel sets the variables below
// when an Upstash Redis database is connected to the project.
const crypto = require("crypto");

const DB_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const DB_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

const TTL = 7 * 24 * 60 * 60;                          // rooms disappear a week after the last move
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";   // no 0/O or 1/I to mix up
const MODES = ["easy", "normal", "hard"];
const ENDINGS = ["complete", "bankrupt", "raided", "left"];
const TOTAL_DAYS = 30, CREATES_PER_HOUR = 30;

class Problem extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// Runs the commands as one transaction and returns their results.
async function redis(...commands) {
  const r = await fetch(DB_URL.replace(/\/$/, "") + "/multi-exec", {
    method: "POST",
    headers: { Authorization: `Bearer ${DB_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(commands)
  });
  const out = await r.json();
  if (!r.ok || !Array.isArray(out)) throw new Error("Redis: " + (out.error || r.status));
  return out.map(x => { if (x.error) throw new Error("Redis: " + x.error); return x.result; });
}

const keyFor = (code) => "cookieshop:room:" + code;
const newToken = () => crypto.randomBytes(16).toString("hex");
const newCode = () => Array.from({ length: 6 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join("");

function cleanCode(v) {
  const code = String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (code.length !== 6) throw new Problem(400, "Room codes have 6 letters and numbers.");
  return code;
}
const cleanName = (v) => Array.from(String(v || "").replace(/[\p{C}<>&"']/gu, "").trim()).slice(0, 16).join("") || "Baker";
const newPlayer = (name) => ({ token: newToken(), name: cleanName(name), played: 0, cash: 100, over: null });

async function load(code) {
  const [flat] = await redis(["HGETALL", keyFor(code)]);
  const room = {};
  for (let i = 0; i < (flat || []).length; i += 2) room[flat[i]] = JSON.parse(flat[i + 1]);
  if (!room.meta || !room.p0) throw new Problem(404, "That room doesn't exist or has expired.");
  return room;
}

// What players may see. Tokens never leave the server except to their owner.
function view(code, room) {
  const show = (p) => p ? { name: p.name, played: p.played, cash: p.cash, over: p.over } : null;
  return { code, mode: room.meta.mode, seed: room.meta.seed, players: [show(room.p0), show(room.p1)] };
}

async function create(body, req) {
  const ip = String(req.headers["x-real-ip"] || "unknown");
  const limitKey = "cookieshop:limit:" + crypto.createHash("sha256").update(ip).digest("hex").slice(0, 24) + ":" + Math.floor(Date.now() / 3600000);
  const [count] = await redis(["INCR", limitKey], ["EXPIRE", limitKey, 3600]);
  if (count > CREATES_PER_HOUR) throw new Problem(429, "Too many new rooms. Try again in an hour.");

  const meta = { mode: MODES.includes(body.mode) ? body.mode : "normal", seed: "room-" + newToken() };
  const p0 = newPlayer(body.name);
  for (let i = 0; i < 5; i++) {
    const code = newCode(), key = keyFor(code);
    const [made] = await redis(["HSETNX", key, "meta", JSON.stringify(meta)], ["HSETNX", key, "p0", JSON.stringify(p0)], ["EXPIRE", key, TTL]);
    if (made) return { ...view(code, { meta, p0 }), seat: 0, token: p0.token };
  }
  throw new Error("Couldn't find a free room code");
}

async function join(body) {
  const code = cleanCode(body.code), room = await load(code), p1 = newPlayer(body.name);
  if (room.p0.over === "left") throw new Problem(410, "Your friend has left that match. Ask them for a new code.");
  // HSETNX lets only one person take the second seat, even if two tap at once.
  const [seated] = room.p1 ? [0] : await redis(["HSETNX", keyFor(code), "p1", JSON.stringify(p1)], ["EXPIRE", keyFor(code), TTL]);
  if (!seated) throw new Problem(409, "That room already has two players.");
  return { ...view(code, { ...room, p1 }), seat: 1, token: p1.token };
}

async function update(body) {
  const code = cleanCode(body.code), room = await load(code);
  const seat = ["p0", "p1"].find(k => room[k] && room[k].token === body.token);
  if (!seat) throw new Problem(403, "You're not in that room.");
  const { played, cash } = body, over = body.over === undefined ? null : body.over;
  if (!Number.isInteger(played) || played < 0 || played > TOTAL_DAYS || !Number.isFinite(cash) || Math.abs(cash) > 1e6 ||
      (over !== null && !ENDINGS.includes(over)) || (over === "complete" && played !== TOTAL_DAYS)) throw new Problem(400, "That update doesn't look right.");
  const me = room[seat];
  // A finished game stays finished, and a late message can't undo a newer day.
  if (!me.over && played >= me.played) {
    Object.assign(me, { played, cash: Math.round(cash * 100) / 100, over });
    await redis(["HSET", keyFor(code), seat, JSON.stringify(me)], ["EXPIRE", keyFor(code), TTL]);
  }
  return view(code, room);
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    if (!DB_URL || !DB_TOKEN) throw new Problem(503, "Online play isn't set up yet.");
    if (req.method === "GET") {
      const code = cleanCode(req.query.code);
      return res.status(200).json(view(code, await load(code)));
    }
    if (req.method !== "POST") throw new Problem(405, "Method not allowed.");
    let body;
    try { body = req.body; } catch (e) {}
    if (!body || typeof body !== "object") throw new Problem(400, "Expected JSON.");
    const run = new Map([["create", create], ["join", join], ["update", update]]).get(body.action);
    if (!run) throw new Problem(400, "Unknown action.");
    return res.status(200).json(await run(body, req));
  } catch (e) {
    if (!(e instanceof Problem)) console.error(e);
    return res.status(e.status || 500).json({ error: e instanceof Problem ? e.message : "Something went wrong. Try again." });
  }
};
