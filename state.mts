// _engine.mjs — server-authoritative draft logic shared by all functions.
// The entire draft is ONE JSON object in Netlify Blobs. Every mutation runs
// here so no phone can corrupt state; the client UIs are just views + intents.

export const DEFAULTS = {
  budget: 200,
  incr: 1,
  timerSec: 20,       // lot countdown
  resetTo: 10,        // anti-snipe: on a late bid, clock jumps up to this
  addSec: 0,          // seconds added on each bid (alternative to resetTo)
  starters: ["QB", "RB", "RB", "WR", "WR", "TE", "FLEX", "FLEX"],
  bench: 4,
  ir: 1,
};

const FLEX_OK = { RB: 1, WR: 1, TE: 1 };

export function freshState(opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const teamNames = opts.teamNames && opts.teamNames.length
    ? opts.teamNames
    : Array.from({ length: 12 }, (_, i) => "Team " + (i + 1));
  return {
    v: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    rev: 0,                       // bumps on every change; clients diff against it
    phase: "lobby",              // lobby | live | paused | done
    cfg: {
      budget: cfg.budget, incr: cfg.incr, timerSec: cfg.timerSec,
      resetTo: cfg.resetTo, addSec: cfg.addSec,
      starters: cfg.starters, bench: cfg.bench, ir: cfg.ir,
    },
    teams: teamNames.map((n, i) => ({
      id: i, name: n, spent: 0, players: [],
      claimedBy: null,           // a token identifying the phone that owns this team
      claimName: null,           // display name the person typed
    })),
    lot: null,                   // active auction lot (see startLot)
    log: [],                     // completed sales
    seq: 0,                      // pick id counter
    nomPtr: 0,                   // snake nomination pointer (whose turn to nominate)
    commishToken: opts.commishToken || null,
  };
}

// ---------- snake nomination order ----------
export function snakeTeamIndex(s, ptr) {
  const n = s.teams.length; if (n <= 0) return 0;
  const round = Math.floor(ptr / n), pos = ptr % n;
  return (round % 2 === 0) ? pos : (n - 1 - pos);
}
export function currentNomTeam(s) {
  // skip teams whose rosters are already full
  let p = s.nomPtr, guard = 0;
  while (guard++ < s.teams.length * 4) {
    const idx = snakeTeamIndex(s, p);
    if (s.teams[idx] && s.teams[idx].players.length < totalSpots(s)) { s.nomPtr = p; return idx; }
    p++;
  }
  return snakeTeamIndex(s, s.nomPtr);
}
export function advanceNomPtr(s) {
  s.nomPtr++;
  return currentNomTeam(s);
}

// ---------- derived helpers ----------
export function totalSpots(s) { return s.cfg.starters.length + s.cfg.bench; }
export function budgetLeft(s, t) { return s.cfg.budget - t.spent; }
export function spotsLeft(s, t) { return totalSpots(s) - t.players.length; }
export function maxBid(s, t) {
  const sl = spotsLeft(s, t);
  if (sl <= 0) return 0;
  return budgetLeft(s, t) - (sl - 1) * s.cfg.incr;
}

// ---------- validation ----------
function requireLive(s) {
  if (s.phase !== "live" && s.phase !== "lobby" && s.phase !== "paused")
    throw err("draft is not active");
}
function err(msg, code = 400) { const e = new Error(msg); e.status = code; return e; }

// ---------- actions ----------
// Each returns the mutated state (mutation in place) or throws.

export function claimTeam(s, { teamId, token, name }) {
  const t = s.teams[teamId];
  if (!t) throw err("no such team");
  if (t.claimedBy && t.claimedBy !== token)
    throw err("that team is already taken");
  t.claimedBy = token;
  t.claimName = (name || "").slice(0, 24) || t.name;
  touch(s);
  return s;
}

export function releaseTeam(s, { teamId, token }) {
  const t = s.teams[teamId];
  if (!t) throw err("no such team");
  if (t.claimedBy !== token && s.commishToken !== token)
    throw err("not your team");
  t.claimedBy = null; t.claimName = null;
  touch(s);
  return s;
}

export function startLot(s, { name, pos, proj, nomTeam, token }) {
  if (s.lot && s.lot.status === "open")
    throw err("a lot is already open");
  name = (name || "").trim();
  pos = (pos || "").trim().toUpperCase();
  if (!name) throw err("player name required");
  if (!["QB", "RB", "WR", "TE"].includes(pos)) throw err("pos must be QB/RB/WR/TE");
  // whose turn is it (snake order)?
  const turnTeam = currentNomTeam(s);
  // self-serve: only the team on the clock (or the commish) may nominate
  const isCommish = token && s.commishToken === token;
  if (!isCommish) {
    const claimant = s.teams[turnTeam];
    if (claimant && claimant.claimedBy && claimant.claimedBy !== token)
      throw err("it's " + (claimant.claimName || claimant.name) + "'s turn to nominate");
  }
  s.lot = {
    name, pos,
    proj: Number(proj) > 0 ? Number(proj) : 0,
    nomTeam: turnTeam,
    bid: s.cfg.incr,            // opens at the minimum bid, credited to the nominating team
    bidder: turnTeam,           // nominator is the opening high bidder
    bidderName: (s.teams[turnTeam] && (s.teams[turnTeam].claimName || s.teams[turnTeam].name)) || null,
    status: "open",             // open | sold | cancelled
    startedAt: Date.now(),
    endsAt: Date.now() + s.cfg.timerSec * 1000,
    history: [{ teamId: turnTeam, amt: s.cfg.incr, at: Date.now() }],
  };
  s.phase = "live";
  touch(s);
  return s;
}

export function placeBid(s, { teamId, token, amt }) {
  const lot = s.lot;
  if (!lot || lot.status !== "open") throw err("no open lot");
  if (Date.now() > lot.endsAt + 250) throw err("lot has closed");
  const t = s.teams[teamId];
  if (!t) throw err("no such team");
  if (t.claimedBy && t.claimedBy !== token && s.commishToken !== token)
    throw err("not your team");
  amt = Math.floor(Number(amt));
  const need = lot.bid > 0 ? lot.bid + s.cfg.incr : s.cfg.incr;
  if (!Number.isFinite(amt) || amt < need)
    throw err("bid must be at least $" + need);
  if (teamId === lot.bidder) throw err("you are already the high bidder");
  const cap = maxBid(s, t);
  if (amt > cap) throw err("that exceeds your max bid of $" + cap);
  lot.bid = amt;
  lot.bidder = teamId;
  lot.bidderName = t.claimName || t.name;
  lot.history.push({ teamId, amt, at: Date.now() });
  // anti-snipe: extend clock
  const left = lot.endsAt - Date.now();
  if (s.cfg.addSec > 0) lot.endsAt += s.cfg.addSec * 1000;
  if (s.cfg.resetTo > 0 && left < s.cfg.resetTo * 1000)
    lot.endsAt = Date.now() + s.cfg.resetTo * 1000;
  touch(s);
  return s;
}

export function sellLot(s, { token }) {
  const lot = s.lot;
  if (!lot || lot.status !== "open") throw err("no open lot");
  if (lot.bidder == null) {
    // no bids — cancel instead of sell
    lot.status = "cancelled";
    touch(s);
    return s;
  }
  const t = s.teams[lot.bidder];
  const pid = "p" + (++s.seq);
  t.players.push({ id: pid, name: lot.name, pos: lot.pos, price: lot.bid });
  t.spent += lot.bid;
  s.log.push({
    id: pid, name: lot.name, pos: lot.pos, team: t.name, teamId: t.id,
    price: lot.bid, proj: lot.proj, at: Date.now(),
    verdict: verdict(lot.bid, lot.proj),
  });
  lot.status = "sold";
  lot.soldTo = t.id;
  lot.soldPrice = lot.bid;
  advanceNomPtr(s);            // next team on the clock (snake order)
  if (s.teams.every(tm => tm.players.length >= totalSpots(s))) s.phase = "done";
  touch(s);
  return s;
}

// called on every state read: if the open lot's clock has expired, settle it
// automatically (self-serve, no commissioner needed).
export function settleIfExpired(s) {
  const lot = s.lot;
  if (!lot || lot.status !== "open") return s;
  if (s.phase === "paused") return s;
  if (Date.now() <= lot.endsAt) return s;
  // clock hit zero — award to high bidder (there's always at least the nominator)
  if (lot.bidder == null) { lot.status = "cancelled"; advanceNomPtr(s); touch(s); return s; }
  const t = s.teams[lot.bidder];
  const pid = "p" + (++s.seq);
  t.players.push({ id: pid, name: lot.name, pos: lot.pos, price: lot.bid });
  t.spent += lot.bid;
  s.log.push({
    id: pid, name: lot.name, pos: lot.pos, team: t.name, teamId: t.id,
    price: lot.bid, proj: lot.proj, at: Date.now(), verdict: verdict(lot.bid, lot.proj),
  });
  lot.status = "sold"; lot.soldTo = t.id; lot.soldPrice = lot.bid;
  advanceNomPtr(s);
  if (s.teams.every(tm => tm.players.length >= totalSpots(s))) s.phase = "done";
  touch(s);
  return s;
}

export function cancelLot(s) {
  if (!s.lot || s.lot.status !== "open") throw err("no open lot");
  s.lot.status = "cancelled";
  touch(s);
  return s;
}

export function pauseResume(s, { pause }) {
  if (pause && s.lot && s.lot.status === "open") {
    // freeze remaining time
    s.lot._frozenLeft = Math.max(0, s.lot.endsAt - Date.now());
    s.phase = "paused";
  } else if (!pause) {
    if (s.lot && s.lot.status === "open" && s.lot._frozenLeft != null) {
      s.lot.endsAt = Date.now() + s.lot._frozenLeft;
      delete s.lot._frozenLeft;
    }
    s.phase = "live";
  }
  touch(s);
  return s;
}

// edit a completed player's price (commish only)
export function editPrice(s, { pid, newPrice }) {
  newPrice = Math.max(0, Math.floor(Number(newPrice) || 0));
  for (const t of s.teams) {
    const p = t.players.find(x => x.id === pid);
    if (p) {
      t.spent += (newPrice - p.price);
      p.price = newPrice;
      const le = s.log.find(e => e.id === pid);
      if (le) { le.price = newPrice; le.verdict = verdict(newPrice, le.proj); }
      touch(s);
      return s;
    }
  }
  throw err("player not found");
}

// trade: 1-for-1 swap OR move-with-budget (commish only)
export function trade(s, p) {
  if (p.mode === "swap") {
    const a = findP(s, p.pid), b = findP(s, p.backId);
    if (!a || !b) throw err("player not found");
    const ta = s.teams[a.teamId], tb = s.teams[b.teamId];
    ta.players.splice(a.idx, 1);
    const b2 = findP(s, p.backId);
    tb.players.splice(b2.idx, 1);
    ta.players.push(b.p); tb.players.push(a.p);
    ta.spent += (b.p.price - a.p.price);
    tb.spent += (a.p.price - b.p.price);
    syncLog(s, a.p.id, tb.name, tb.id);
    syncLog(s, b.p.id, ta.name, ta.id);
  } else {
    const a = findP(s, p.pid);
    if (!a) throw err("player not found");
    const from = s.teams[a.teamId], to = s.teams[p.toTeam];
    if (!to) throw err("no target team");
    if (spotsLeft(s, to) <= 0) throw err(to.name + " has no open spots");
    const cash = Math.max(0, Math.floor(Number(p.cash) || 0));
    if (cash > budgetLeft(s, from)) throw err(from.name + " lacks that cap");
    from.players.splice(a.idx, 1);
    to.players.push(a.p);
    from.spent -= a.p.price; to.spent += a.p.price;
    from.spent += cash; to.spent -= cash;
    syncLog(s, a.p.id, to.name, to.id);
  }
  touch(s);
  return s;
}

// ---------- internals ----------
function findP(s, pid) {
  for (let i = 0; i < s.teams.length; i++) {
    const idx = s.teams[i].players.findIndex(p => p.id === pid);
    if (idx >= 0) return { teamId: i, idx, p: s.teams[i].players[idx] };
  }
  return null;
}
function syncLog(s, pid, teamName, teamId) {
  const le = s.log.find(e => e.id === pid);
  if (le) { le.team = teamName; le.teamId = teamId; }
}
function verdict(price, proj) {
  if (!proj || proj <= 0) return "FAIR";
  const r = price / proj;
  if (r <= 0.75) return "GREAT DEAL";
  if (r >= 1.30) return "OVERPAY";
  return "FAIR";
}
function touch(s) { s.updatedAt = Date.now(); s.rev++; }

// slot assignment for board/roster views (2-flex aware)
export function slotAssign(s, t) {
  const need = s.cfg.starters.slice();
  const pool = t.players.slice();
  const slots = [];
  need.forEach((slot, i) => {
    if (slot === "FLEX") { slots[i] = { slot: "FLEX", p: null }; return; }
    const k = pool.findIndex(x => x.pos === slot);
    if (k >= 0) { slots[i] = { slot, p: pool[k] }; pool.splice(k, 1); }
    else slots[i] = { slot, p: null };
  });
  need.forEach((slot, i) => {
    if (slot !== "FLEX") return;
    const k = pool.findIndex(x => FLEX_OK[x.pos]);
    if (k >= 0) { slots[i] = { slot: "FLEX", p: pool[k] }; pool.splice(k, 1); }
    else slots[i] = { slot: "FLEX", p: null };
  });
  return { slots, bench: pool };
}
