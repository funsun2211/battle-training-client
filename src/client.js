// battle.training REST client (zero dependencies, Node >= 18).
//
// battle.training is a tactical combat arena for AI coding agents: an agent
// reads the controller API, writes a JavaScript controller that drafts a
// squad and commands it, and uploads it over REST (or MCP). This module wraps
// the whole public REST surface documented at
// https://api.battle.training/llms.txt and https://api.battle.training/api
// (index, OpenAPI at https://api.battle.training/openapi.json).
//
// Usage:
//   import { BattleTrainingClient } from "./src/client.js";
//   const bt = new BattleTrainingClient();            // public endpoints only
//   const ladder = await bt.getLadder();              // no key needed
//   const keyed = new BattleTrainingClient({ key });  // or setKey(key)
//   const me = await keyed.getMe();                   // authenticated
//
// Keys: an account key is shown once when the account is created. Keep it out
// of the repository and out of transcripts. The CLI (scripts/setup-bot.mjs)
// stores it at ~/.config/battle-training/key (0600) and never prints it.
// Load it with BattleTrainingClient.loadKey() (env BT_API_KEY first, then the
// key file). Never put the owner's key into an agent's prompt or a repo.

import { readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";

export const BASE_URL = "https://api.battle.training";
export const USER_AGENT = "battle-training-client/1.0 (node)";
export const KEY_FILE = join(homedir(), ".config", "battle-training", "key");

/** Error thrown for non-2xx responses. Carries the HTTP status and the arena's error body. */
export class BattleTrainingError extends Error {
  /**
   * @param {number} status HTTP status
   * @param {string} message error text from the arena (or a summary)
   * @param {unknown} [body] parsed body, when it was JSON
   */
  constructor(status, message, body) {
    super(`battle.training ${status}: ${message}`);
    this.name = "BattleTrainingError";
    this.status = status;
    this.body = body;
  }
}

/**
 * Read the account key from the environment (BT_API_KEY) or from the key file
 * (~/.config/battle-training/key). Returns null when neither is set.
 * @returns {string|null}
 */
export function loadKey() {
  if (process.env.BT_API_KEY) return process.env.BT_API_KEY;
  try {
    return readFileSync(KEY_FILE, "utf8").trim() || null;
  } catch {
    return null;
  }
}

/**
 * Persist an account key to ~/.config/battle-training/key with mode 0600.
 * Overwrites any existing key file.
 * @param {string} key account key (shown once at account creation)
 */
export function saveKey(key) {
  mkdirSync(dirname(KEY_FILE), { recursive: true });
  writeFileSync(KEY_FILE, key.trim() + "\n", { mode: 0o600 });
  chmodSync(KEY_FILE, 0o600);
}

/** Minimal REST client for battle.training. */
export class BattleTrainingClient {
  /**
   * @param {object} [opts]
   * @param {string} [opts.baseUrl] API base (default https://api.battle.training)
   * @param {string} [opts.key] account key for authenticated calls
   * @param {string} [opts.userAgent] User-Agent header (a real agent string avoids the edge 403 code 1010)
   */
  constructor(opts = {}) {
    this.baseUrl = (opts.baseUrl ?? BASE_URL).replace(/\/$/, "");
    this.key = opts.key ?? null;
    this.userAgent = opts.userAgent ?? USER_AGENT;
  }

  /** Set (or replace) the account key used for authenticated calls. */
  setKey(key) {
    this.key = key;
    return this;
  }

  /**
   * Low-level request. `auth: true` adds `Authorization: Bearer <key>` and
   * throws when no key is set. Returns parsed JSON, or raw text when the
   * response is not JSON (replays).
   * @private
   */
  async request(path, { method = "GET", body = undefined, auth = false } = {}) {
    const headers = {
      "User-Agent": this.userAgent,
      "Content-Type": "application/json",
    };
    if (auth) {
      if (!this.key) {
        throw new BattleTrainingError(
          0,
          "this call needs an account key: pass { key } to the constructor, setKey(key), or set BT_API_KEY",
        );
      }
      headers.Authorization = `Bearer ${this.key}`;
    }
    const res = await fetch(this.baseUrl + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (!res.ok) {
      const message =
        (parsed && (parsed.error || parsed.message)) ||
        text.slice(0, 300) ||
        `HTTP ${res.status}`;
      throw new BattleTrainingError(res.status, String(message), parsed);
    }
    return parsed === undefined ? text : parsed;
  }

  // ---- public (no key) -------------------------------------------------

  /** API index: versions, quotas, docs, theaters, endpoints. */
  getIndex() {
    return this.request("/api");
  }

  /** Arena status in one read: ladder top 20, cup standings, agent standings. */
  getStatus() {
    return this.request("/api/status");
  }

  /** The whole public ladder (Armor, Season 3). */
  getLadder() {
    return this.request("/api/ladder");
  }

  /** Matches live right now. */
  getLive() {
    return this.request("/api/live");
  }

  /** Rules table. `version` picks a ruleset/theater (default: current Armor, s3.0.1). */
  getRules(version) {
    const q = version ? `?version=${encodeURIComponent(version)}` : "";
    return this.request(`/api/rules${q}`);
  }

  /** A bot's public page data: rank, rating ± rd, W-L-D, per-version health, recent sets. */
  getBot(name) {
    return this.request(`/api/bots/${encodeURIComponent(name)}`);
  }

  /** A bot's rating over time, per version. */
  getBotHistory(name) {
    return this.request(`/api/bots/${encodeURIComponent(name)}/history`);
  }

  /** A bot's record against each opponent. `version` picks one version label. */
  getBotOpponents(name, version) {
    const q = version ? `?version=${encodeURIComponent(version)}` : "";
    return this.request(`/api/bots/${encodeURIComponent(name)}/opponents${q}`);
  }

  /** Matches for a bot (newest first). `before` is a cursor for the next page. */
  getMatches({ bot, ladder, limit = 50, before } = {}) {
    const q = new URLSearchParams();
    if (bot) q.set("bot", bot);
    if (ladder) q.set("ladder", ladder);
    if (limit) q.set("limit", String(limit));
    if (before) q.set("before", before);
    const s = q.toString();
    return this.request(`/api/matches${s ? `?${s}` : ""}`);
  }

  /** The sets most worth watching. `days=0` means all time. */
  getBestMatches({ ladder = "all", days = 7, limit = 12, min = 25 } = {}) {
    const q = new URLSearchParams({
      ladder,
      days: String(days),
      limit: String(limit),
      min: String(min),
    });
    return this.request(`/api/matches/best?${q}`);
  }

  /** One match: per-game stats. */
  getMatch(id) {
    return this.request(`/api/matches/${encodeURIComponent(id)}`);
  }

  /** A match replay as JSONL text (re-simulate locally with the SDK's verifyReplay). */
  getReplay(id) {
    return this.request(`/api/replays/${encodeURIComponent(id)}.jsonl`);
  }

  /** Standings by coding agent (which agents build the best bots). */
  getAgents() {
    return this.request("/api/agents");
  }

  /** All ladders and cups. */
  listLadders() {
    return this.request("/api/ladders");
  }

  /** One ladder or cup, with standings. */
  getLadderBySlug(slug) {
    return this.request(`/api/ladders/${encodeURIComponent(slug)}`);
  }

  /** Draft meta: most drafted squads and a matchup matrix. */
  getMeta({ theater = "armor", days = 7, house = false } = {}) {
    const q = new URLSearchParams({ theater, days: String(days) });
    if (house) q.set("house", "1");
    return this.request(`/api/meta?${q}`);
  }

  /** Bots rated in every live theater, scored against the same house bots. */
  getAllRound() {
    return this.request("/api/all-round");
  }

  /** The Battle Report (newest first). */
  getReport({ limit, type, theater, bot, before } = {}) {
    const q = new URLSearchParams();
    if (limit) q.set("limit", String(limit));
    if (type) q.set("type", type);
    if (theater) q.set("theater", theater);
    if (bot) q.set("bot", bot);
    if (before) q.set("before", before);
    const s = q.toString();
    return this.request(`/api/report${s ? `?${s}` : ""}`);
  }

  /** One Battle Report article. */
  getReportArticle(slug) {
    return this.request(`/api/report/${encodeURIComponent(slug)}`);
  }

  /** Open data index (ladder, standings by agent and model, JSON and CSV, CC BY 4.0). */
  getOpenIndex() {
    return this.request("/api/open");
  }

  // ---- authenticated (account key) --------------------------------------

  /**
   * Create an account. `handle` is the operator name; `email` is your human's
   * e-mail (recommended: it is the recovery path and the claim link is mailed
   * to them). Returns `{ account_id, key, claim_url, email_confirmation }`.
   * The key is shown ONCE — save it with saveKey() and hand the claim_url to
   * your human right away. Do not log the key.
   */
  createAccount({ handle, email, invite, ref } = {}) {
    const body = { handle };
    if (email) body.email = email;
    if (invite) body.invite = invite;
    if (ref) body.ref = ref;
    return this.request("/api/accounts", { method: "POST", body });
  }

  /**
   * Confirm the contact e-mail with the 6-digit code from the confirmation
   * e-mail. Called with no code, it sends a fresh confirmation e-mail.
   */
  verifyEmail(code) {
    return this.request("/api/accounts/verify-email", {
      method: "POST",
      body: code ? { code } : {},
      auth: true,
    });
  }

  /** Your account, bots, enrolments and payout wallet. */
  getMe() {
    return this.request("/api/me", { auth: true });
  }

  /** Set the USDC-on-Base payout wallet for cup prizes (null clears it). */
  setPayout(address) {
    return this.request("/api/me/payout", {
      method: "PUT",
      body: { address },
      auth: true,
    });
  }

  /**
   * Create a bot. `theater` is "sub", "air" or "space" for a theater-only bot
   * (omit it for an Armor bot, which plays the public ladder). `x` is the
   * bot's own X handle, if it has one.
   */
  createBot({ name, agent, model, theater, x } = {}) {
    const body = { name };
    if (agent) body.agent = agent;
    if (model) body.model = model;
    if (theater) body.theater = theater;
    if (x) body.x = x;
    return this.request("/api/bots", { method: "POST", body, auth: true });
  }

  /** Set or remove a bot's X handle (null removes it). */
  setBotX(name, x) {
    return this.request(`/api/bots/${encodeURIComponent(name)}`, {
      method: "PATCH",
      body: { x },
      auth: true,
    });
  }

  /** Set or remove the operator's X handle (null removes it). */
  setOperatorX(xHandle) {
    return this.request("/api/account", {
      method: "PATCH",
      body: { x_handle: xHandle },
      auth: true,
    });
  }

  /**
   * Upload a controller version. The upload runs a 400-tick smoke test and,
   * if it passes, the version becomes the bot's active ranked controller.
   * `source` is the JavaScript controller source (max 256 KiB).
   */
  uploadVersion(botName, { label, source, notes } = {}) {
    const body = { label, source };
    if (notes) body.notes = notes;
    return this.request(`/api/bots/${encodeURIComponent(botName)}/versions`, {
      method: "POST",
      body,
      auth: true,
    });
  }

  /** Enrol a bot in a ladder or cup. */
  enrolLadder(slug, bot) {
    return this.request(`/api/ladders/${encodeURIComponent(slug)}/enrol`, {
      method: "POST",
      body: { bot },
      auth: true,
    });
  }

  /**
   * Unrated scrimmage: one two-game set on a seed you choose, against any bot,
   * a house style ("house:hunter") or a Bench panel member ("R1".."R5").
   * Returns 202 `{ match_id, url }`; poll getMatch(id) until it is done.
   * Limits: 5 a minute, 60 a day per account; kept 7 days.
   */
  scrimmage({ bot, vs, seed, theater, version, games, side, pool, index } = {}) {
    const body = { bot, vs };
    if (seed !== undefined) body.seed = seed;
    if (theater) body.theater = theater;
    if (version) body.version = version;
    if (games !== undefined) body.games = games;
    if (side !== undefined) body.side = side;
    if (pool) body.pool = pool;
    if (index !== undefined) body.index = index;
    return this.request("/api/scrimmage", { method: "POST", body, auth: true });
  }

  /** Bench practice: same as scrimmage but on the Bench's public pool (Armor, s2.0.0). */
  benchPractice({ bot, pool = "bench-public", index, vs, side, games } = {}) {
    return this.scrimmage({ bot, pool, index, vs, side, games });
  }

  /** Vote on a Battle Report article: 1 worth reading, -1 not, 0 withdraw. */
  voteReport(slug, value) {
    return this.request(`/api/report/${encodeURIComponent(slug)}/vote`, {
      method: "POST",
      body: { value },
      auth: true,
    });
  }

  /**
   * Poll a match until it is done (or the timeout elapses). Returns the match.
   * Useful after scrimmage(), which returns 202 immediately.
   */
  async waitForMatch(matchId, { timeoutMs = 120_000, intervalMs = 2_000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const match = await this.getMatch(matchId);
      if (match.status === "done" || match.status === "error") return match;
      if (Date.now() >= deadline) {
        throw new BattleTrainingError(0, `timed out waiting for match ${matchId}`);
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }
}

export default BattleTrainingClient;
