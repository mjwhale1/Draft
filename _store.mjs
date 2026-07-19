// action.mts — the single write endpoint. Every intent from a phone or the
// commissioner screen comes through here as {type, ...args}. The engine
// validates and mutates; _store.mutate handles concurrent-write retries.

import type { Config } from "@netlify/functions";
import { mutate, readState, forceWrite } from "./_store.mjs";
import * as E from "./_engine.mjs";

export default async (req: Request) => {
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  let body: any;
  try { body = await req.json(); } catch { return json({ error: "bad json" }, 400); }
  const type = body?.type;
  const token = body?.token || null;

  try {
    // create is special: it may run when no state exists yet
    if (type === "create") {
      const state = E.freshState({
        teamNames: body.teamNames,
        commishToken: token,
        budget: body.budget, incr: body.incr, timerSec: body.timerSec,
        resetTo: body.resetTo, addSec: body.addSec,
        starters: body.starters, bench: body.bench, ir: body.ir,
      });
      await forceWrite(state);
      return json({ ok: true, rev: state.rev });
    }

    // reset wipes to a fresh draft, keeping team names + config, commish only
    if (type === "reset") {
      const cur = (await readState()).state;
      requireCommish(cur, token);
      const state = E.freshState({
        teamNames: cur.teams.map((t: any) => t.name),
        commishToken: cur.commishToken,
        ...cur.cfg,
      });
      // preserve claims so people don't have to rejoin
      cur.teams.forEach((t: any, i: number) => {
        state.teams[i].claimedBy = t.claimedBy;
        state.teams[i].claimName = t.claimName;
      });
      await forceWrite(state);
      return json({ ok: true, rev: state.rev });
    }

    const next = await mutate((s: any) => {
      switch (type) {
        case "claim":       return E.claimTeam(s, { teamId: body.teamId, token, name: body.name });
        case "release":     return E.releaseTeam(s, { teamId: body.teamId, token });
        case "nominate":    return E.startLot(s, { name: body.name, pos: body.pos, proj: body.proj, token });
        case "bid":         return E.placeBid(s, { teamId: body.teamId, token, amt: body.amt });
        case "sell":        requireCommish(s, token); return E.sellLot(s, { token });
        case "cancel":      requireCommish(s, token); return E.cancelLot(s);
        case "pause":       requireCommish(s, token); return E.pauseResume(s, { pause: true });
        case "resume":      requireCommish(s, token); return E.pauseResume(s, { pause: false });
        case "editPrice":   requireCommish(s, token); return E.editPrice(s, { pid: body.pid, newPrice: body.newPrice });
        case "trade":       requireCommish(s, token); return E.trade(s, body);
        case "config":      requireCommish(s, token); return applyConfig(s, body);
        default: { const e: any = new Error("unknown action: " + type); e.status = 400; throw e; }
      }
    });
    return json({ ok: true, rev: next.rev });
  } catch (e: any) {
    return json({ error: e.message || "error" }, e.status || 400);
  }
};

function applyConfig(s: any, body: any) {
  if (body.budget)   s.cfg.budget = Math.max(1, parseInt(body.budget, 10));
  if (body.incr)     s.cfg.incr = Math.max(1, parseInt(body.incr, 10));
  if (body.timerSec) s.cfg.timerSec = Math.max(3, parseInt(body.timerSec, 10));
  if (body.resetTo != null) s.cfg.resetTo = Math.max(0, parseInt(body.resetTo, 10));
  if (body.addSec != null)  s.cfg.addSec = Math.max(0, parseInt(body.addSec, 10));
  if (body.bench != null)   s.cfg.bench = Math.max(0, parseInt(body.bench, 10));
  if (body.ir != null)      s.cfg.ir = Math.max(0, parseInt(body.ir, 10));
  s.rev++; s.updatedAt = Date.now();
  return s;
}

function requireCommish(s: any, token: string) {
  if (!s.commishToken || s.commishToken !== token) {
    const e: any = new Error("commissioner only"); e.status = 403; throw e;
  }
}
function requireCommishOrClaimant(s: any, token: string, teamId: number) {
  if (s.commishToken && s.commishToken === token) return;
  const t = s.teams[teamId];
  if (t && t.claimedBy === token) return;
  const e: any = new Error("not allowed to nominate for that team"); e.status = 403; throw e;
}

function json(obj: any, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export const config: Config = { path: "/api/action" };
