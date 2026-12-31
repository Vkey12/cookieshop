// Rooms for two to four players. Each room is one Redis hash: "meta", one field per seat
// ("p0" to "p3", filled in order) and, once someone asks for a rematch, "next".
// Uses the Upstash REST API, so there is nothing to install. Vercel sets the variables below
// when an Upstash Redis database is connected to the project.
const crypto = require("crypto");

const DB_URL = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const DB_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

const TTL = 7 * 24 * 60 * 60;                          // rooms disappear a week after the last move
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";   // no 0/O or 1/I to mix up
const MODES = ["easy", "normal", "hard"];
const ENDINGS = ["complete", "bankrupt", "raided", "left"];
const SEATS = ["p0", "p1", "p2", "p3"];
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
// "trail" is the cash after each day. "was" ties a rematch seat to the same player's old one.
const newPlayer = (name, was) => ({ token: newToken(), name: cleanName(name), played: 0, cash: 100, over: null, trail: [], was });
const playersIn = (room) => SEATS.map(k => room[k]).filter(Boolean);

async function load(code) {
  const [flat] = await redis(["HGETALL", keyFor(code)]);
  const room = {};
  for (let i = 0; i < (flat || []).length; i += 2) room[flat[i]] = JSON.parse(flat[i + 1]);
  if (!room.meta || !room.p0) throw new Problem(404, "That room doesn't exist or has expired.");
  return room;
}

// What players may see. Tokens never leave the server except to their owner.
function view(code, room) {
  const players = playersIn(room).map(p => ({ name: p.name, played: p.played, cash: p.cash, over: p.over, trail: p.trail || [] }));
  return { code, mode: room.meta.mode, seed: room.meta.seed, players, next: room.next || null };
}

async function create(body, req, was) {
  const ip = String(req.headers["x-real-ip"] || "unknown");
  const limitKey = "cookieshop:limit:" + crypto.createHash("sha256").update(ip).digest("hex").slice(0, 24) + ":" + Math.floor(Date.now() / 3600000);
  const [count] = await redis(["INCR", limitKey], ["EXPIRE", limitKey, 3600]);
  if (count > CREATES_PER_HOUR) throw new Problem(429, "Too many new rooms. Try again in an hour.");

  const meta = { mode: MODES.includes(body.mode) ? body.mode : "normal", seed: "room-" + newToken() };
  const p0 = newPlayer(body.name, was);
  for (let i = 0; i < 5; i++) {
    const code = newCode(), key = keyFor(code);
    const [made] = await redis(["HSETNX", key, "meta", JSON.stringify(meta)], ["HSETNX", key, "p0", JSON.stringify(p0)], ["EXPIRE", key, TTL]);
    if (made) return { ...view(code, { meta, p0 }), seat: 0, token: p0.token };
  }
  throw new Error("Couldn't find a free room code");
}

async function join(body) {
  const code = cleanCode(body.code);
  return takeSeat(code, await load(code), newPlayer(body.name));
}

async function takeSeat(code, room, me) {
  const players = playersIn(room);
  if (players.every(p => p.over === "left") || (players.length > 1 && players.every(p => p.over))) throw new Problem(410, "That match has already ended. Ask your friend for a new code.");
  // Tell two players with the same name apart.
  const base = me.name;
  for (let n = 2; players.some(p => p.name === me.name); n++) me.name = `${Array.from(base).slice(0, 14).join("")} ${n}`;
  for (const [i, key] of SEATS.entries()) {
    if (room[key]) continue;
    // HSETNX gives each seat to only one person, even if several tap at once.
    const [seated] = await redis(["HSETNX", keyFor(code), key, JSON.stringify(me)], ["EXPIRE", keyFor(code), TTL]);
    if (seated) return { ...view(code, await load(code)), seat: i, token: me.token };
  }
  throw new Problem(409, `That room already has ${SEATS.length} players.`);
}

const seatOf = (room, token) => {
  const key = SEATS.find(k => room[k] && room[k].token === token);
  if (!key) throw new Problem(403, "You're not in that room.");
  return key;
};

// The first player to ask opens a new room; everyone else from the old room is sent to the same one.
async function rematch(body, req) {
  const code = cleanCode(body.code);
  for (let attempt = 0; attempt < 3; attempt++) {
    const room = await load(code), key = seatOf(room, body.token), name = room[key].name, was = code + ":" + key;
    if (room.next) {
      const next = await load(room.next.code).catch(e => { if (e.status === 404) return null; throw e; });
      if (next) {
        // Asking twice, for example after a dropped connection, returns the same seat.
        const i = SEATS.findIndex(k => next[k] && next[k].was === was && next[k].over !== "left");
        if (i >= 0) return { ...view(room.next.code, next), seat: i, token: next[SEATS[i]].token };
        if (!playersIn(next).every(p => p.over === "left")) return takeSeat(room.next.code, next, newPlayer(name, was));
      }
    }
    const made = await create({ name, mode: room.meta.mode }, req, was);
    const [first] = await redis([room.next ? "HSET" : "HSETNX", keyFor(code), "next", JSON.stringify({ code: made.code, name })], ["EXPIRE", keyFor(code), TTL]);
    if (first || room.next) return made;
    // Someone else asked at the same moment, so go round again and join theirs.
  }
  throw new Error("Couldn't set up the rematch");
}

async function update(body) {
  const code = cleanCode(body.code), room = await load(code);
  const seat = seatOf(room, body.token);
  const { played, cash, trail } = body, isCash = (n) => Number.isFinite(n) && Math.abs(n) <= 1e6, over = body.over === undefined ? null : body.over;
  if (!Number.isInteger(played) || played < 0 || played > TOTAL_DAYS || !isCash(cash) ||
      (trail !== undefined && !(Array.isArray(trail) && trail.length === played && trail.every(isCash))) ||
      (over !== null && !ENDINGS.includes(over)) || (over === "complete" && played !== TOTAL_DAYS)) throw new Problem(400, "That update doesn't look right.");
  const me = room[seat];
  // A finished game stays finished, and a late message can't undo a newer day.
  if (!me.over && played >= me.played) {
    const cents = (n) => Math.round(n * 100) / 100;
    Object.assign(me, { played, cash: cents(cash), over, trail: (trail || []).map(cents) });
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
    const run = new Map([["create", create], ["join", join], ["update", update], ["rematch", rematch]]).get(body.action);
    if (!run) throw new Problem(400, "Unknown action.");
    return res.status(200).json(await run(body, req));
  } catch (e) {
    if (!(e instanceof Problem)) console.error(e);
    return res.status(e.status || 500).json({ error: e instanceof Problem ? e.message : "Something went wrong. Try again." });
  }
};
