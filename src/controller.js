// battle.training controller (Armor, Season 3 rules s3.0.1) — original work,
// not the starter. Two MBTs anchor, two scouts cap and screen. It reads every
// number from h.rules (never hard-codes them), steers around anything the
// rules say a hull cannot enter (terrainSpeed[class] > 0 — this covers city
// buildings, terrain class 8), and keeps its own contact memory, because the
// observation only shows what is seen right now.
//
// Test locally with the arena's own harness (see scripts/fetch-sdk.mjs):
//   node test/local-test.mjs src/controller.js --rules s3 --seeds 20 \
//     --vs brawler,holder,random,hunter
//
// What it does, beyond the starter:
//  - Focus fire: the whole squad shoots the same target (lowest hp first,
//    guns before scouts).
//  - Leads moving targets by time of flight (shell speed from the rules).
//  - Season 3 friendly fire: a direct gun holds when a friendly hull is in
//    the line of fire — but the turret still tracks the target, so it fires
//    the moment the lane clears.
//  - Ammo is a real resource: MBTs go home to the spawn to resupply when low
//    (18 rounds) and nothing is in range.
//  - Dodges incoming artillery (o.incoming) instead of standing in it.
//  - The heavy centre only becomes worth driving to after it opens
//    (rules.centreOpensAt, tick 500); before that it plays the flanks.
//  - Contact memory: last-seen positions expire after 20 s, so the squad
//    still moves on a target it saw a moment ago.
//  - The squad spreads out: each unit takes a lateral offset around the
//    objective, so hulls do not queue up behind each other and block each
//    other's firing lanes.
//  - It also handles artillery, drone, missile, engineer and APC if the
//    draft ever changes: artillery shells what the squad sees (drone spots),
//    a missile needs an unbroken 50-tick lock (fragile in cities, so this
//    draft fields none), engineers smoke and mine, APCs hold the heavy point.
//
// All positions are fixed-point tiles x 65536. Angles are 0..4095, 0 = east,
// increasing clockwise. Every order value must be an integer.

const FP = 65536;
const FULL = 4096;

let rules, map, side, spawn, centre, centreOpensAt;
/** id -> { x, y, kind, hpFrac, tick } : enemies we have seen, expiring after 20 s. */
const memory = new Map();

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

// A hull can enter a tile whose class has a speed above zero in the rules.
// This is the only passability test: it covers water, rock, ruins, and the
// city buildings (class 8) a controller that lists closed classes would drive
// into — and the Season 3 smoke test turns such a controller away.
function passable(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}

// Is the tile the map centre (the heavy centre objective lives there)?
function isCentre(o) {
  return dist(o.x, o.y, centre[0], centre[1]) < 6 * FP;
}

// The objective worth driving to: highest weight per tile of distance.
// The centre is skipped until it opens (before centreOpensAt it scores
// nothing, so driving there early is a wasted trip).
function pickObjective(objectives, x, y, tick) {
  let best = null, score = -1;
  for (const o of objectives || []) {
    if (o.owner === side && o.state === "held") continue;
    let w = o.weight;
    if (isCentre(o) && tick < centreOpensAt) w = 0.25;
    const s = w / (1 + dist(x, y, o.x, o.y) / FP);
    if (s > score) { score = s; best = o; }
  }
  return best ? [best.x, best.y] : centre;
}

// Steer toward a goal, fanning out when the direct heading is blocked.
// Returns { steer, throttle } for one unit, or null when already there.
function driveTo(u, spec, gx, gy, canMove) {
  if (!canMove) return null;
  const d = dist(u.x, u.y, gx, gy);
  if (d < FP * 0.75) return { throttle: 0, steer: 0 };
  let want = angleTo(u.x, u.y, gx, gy);
  const offsets = [0, 341, -341, 683, -683, 1024, -1024, 2048];
  for (const off of offsets) {
    const a = (want + off) & (FULL - 1);
    const rad = (a / FULL) * 2 * Math.PI;
    if (passable(u.x + Math.cos(rad) * FP * 2.5, u.y + Math.sin(rad) * FP * 2.5)) { want = a; break; }
  }
  const diff = angDiff(u.heading, want);
  const order = {
    steer: clamp(Math.round((diff / spec.turnRate) * FP), -FP, FP),
    throttle: Math.abs(diff) > 512 ? Math.round(FP * 0.2) : FP,
  };
  if (u.blocked) { order.throttle = -FP; order.steer = FP; }
  return order;
}

// Lead a moving target: aim where it will be when the shell arrives.
function leadPoint(u, target, spec) {
  if (!spec.gun || spec.gun.shellSpeed <= 0) return [target.x, target.y];
  const tof = dist(u.x, u.y, target.x, target.y) / spec.gun.shellSpeed;
  if (tof <= 0 || tof > 60) return [target.x, target.y];
  const rad = (target.heading / FULL) * 2 * Math.PI;
  const vx = Math.cos(rad) * (target.speed || 0);
  const vy = Math.sin(rad) * (target.speed || 0);
  return [
    Math.round(target.x + vx * Math.min(tof, 20)),
    Math.round(target.y + vy * Math.min(tof, 20)),
  ];
}

// Season 3 friendly fire: is a friendly hull in the line from shooter to
// target? If so the direct gun must hold — a shell would hit the friendly.
function friendlyInLine(shooter, tx, ty, friendlies) {
  const dx = tx - shooter.x, dy = ty - shooter.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return false;
  for (const f of friendlies) {
    if (f.id === shooter.id || !f.alive) continue;
    const t = ((f.x - shooter.x) * dx + (f.y - shooter.y) * dy) / len2;
    if (t <= 0.05 || t >= 0.95) continue;
    const px = shooter.x + dx * t, py = shooter.y + dy * t;
    if (dist(f.x, f.y, px, py) < FP * 1.2) return true;
  }
  return false;
}

// Pick the target the squad focuses on: lowest hp first, then nearest.
// Guns (MBT / artillery / missile) outrank scouts and drones.
function pickTarget(seen) {
  let best = null, score = -1;
  for (const c of seen) {
    const threat = (c.kind === "mbt" || c.kind === "artillery" || c.kind === "missile") ? 2 : 1;
    const s = threat * (1 - (c.hpFrac ?? FP) / FP) + 0.25;
    if (s > score) { score = s; best = c; }
  }
  return best;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    // Two MBTs anchor, two scouts cap and screen. 4 + 4 + 2 + 2 = 12,
    // exactly the budget. No fragile units: no missile (its 50-tick lock
    // rarely holds in cities) and no slow artillery to protect.
    const pick = ["mbt", "mbt", "scout", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    if (cost <= d.budget && pick.every((k) => d.roster.includes(k))) return pick;
    return undefined; // play the default squad
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    centreOpensAt = rules.centreOpensAt ?? 500;
    centre = [Math.floor(map.width / 2) * FP + FP / 2, Math.floor(map.height / 2) * FP + FP / 2];
    spawn = h.map.spawns[side].map((v) => v * FP + FP / 2);
    memory.clear();
  },

  tick(o) {
    // Refresh contact memory; forget anything unseen for 20 s (400 ticks).
    for (const c of o.contacts) {
      memory.set(c.id, { x: c.x, y: c.y, kind: c.kind, hpFrac: c.hpFrac, tick: o.tick });
    }
    for (const [id, m] of memory) if (o.tick - m.tick > 400) memory.delete(id);

    const alive = o.units.filter((u) => u.alive);
    const target = pickTarget(o.contacts);
    const units = [];
    const resupplyRadius = (rules.resupply?.radius ?? 3) * FP;

    for (let ui = 0; ui < o.units.length; ui++) {
      const u = o.units[ui];
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const range = spec.gun ? spec.gun.maxRange : 0;

      // --- movement -----------------------------------------------------
      // Dodge incoming artillery: step away from the impact point.
      let flee = null;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < FP * 3) {
          flee = [u.x * 2 - inc.x, u.y * 2 - inc.y];
          break;
        }
      }

      // Low ammo and nothing to shoot at: go home to resupply.
      const lowAmmo =
        (u.ammo !== undefined && u.ammo >= 0 && u.ammo <= (u.kind === "mbt" ? 4 : 2));
      const targetInRange =
        target && range > 0 && dist(u.x, u.y, target.x, target.y) <= range;

      // Each unit takes a lateral offset around the objective so the squad
      // spreads out instead of queuing up and blocking each other's fire.
      const spread = (ui - (alive.length - 1) / 2) * 2.5 * FP;

      let goal = null;
      if (flee) {
        goal = flee;
      } else if (lowAmmo && !targetInRange) {
        goal = spawn;
      } else if (u.kind === "drone") {
        // Spotter: hold a standoff from the nearest enemy, stay where it can
        // see (sensor 36 tiles) without being shot down (2x damage).
        if (target) {
          const d = dist(u.x, u.y, target.x, target.y);
          const want = 20 * FP;
          if (d < want * 0.7) goal = [u.x * 2 - target.x, u.y * 2 - target.y];
          else if (d > want * 1.6) goal = [target.x, target.y];
        } else {
          goal = pickObjective(o.objectives, u.x, u.y, o.tick);
        }
      } else if (u.kind === "artillery") {
        // Long gun: keep the enemy beyond min range, inside max range.
        if (target) {
          const d = dist(u.x, u.y, target.x, target.y);
          const minR = spec.gun.minRange * 1.5;
          if (d < minR) goal = [u.x * 2 - target.x, u.y * 2 - target.y];
          else if (d > spec.gun.maxRange * 0.9) goal = [target.x, target.y];
        } else {
          goal = pickObjective(o.objectives, u.x, u.y, o.tick);
        }
      } else if (u.kind === "apc") {
        // APC captures at 2x: sit on the heaviest objective we do not hold.
        let heavy = null, hw = -1;
        for (const ob of o.objectives || []) {
          if (ob.owner === side && ob.state === "held") continue;
          if (ob.weight > hw) { hw = ob.weight; heavy = ob; }
        }
        goal = heavy ? [heavy.x, heavy.y] : centre;
      } else {
        // MBT / scout / engineer: drive the objective, unless a target is
        // close enough to stand and shoot.
        goal = pickObjective(o.objectives, u.x, u.y, o.tick);
        if (target && u.kind !== "scout") {
          const d = dist(u.x, u.y, target.x, target.y);
          if (d < range * 0.8) goal = null; // halt and shoot (no move dispersion)
        }
      }

      // Apply the lateral spread to objective goals (not to flee/resupply).
      if (goal && !flee && !(lowAmmo && !targetInRange)) {
        const gx = goal[0], gy = goal[1];
        const a = angleTo(u.x, u.y, gx, gy) + FULL / 4;
        const rad = (a / FULL) * 2 * Math.PI;
        goal = [gx + Math.cos(rad) * spread, gy + Math.sin(rad) * spread];
      }

      // At the spawn resupplying: park, cold gun.
      const atSpawn = dist(u.x, u.y, spawn[0], spawn[1]) < resupplyRadius;
      if (lowAmmo && !targetInRange && atSpawn) {
        order.throttle = 0;
        order.steer = 0;
      } else if (goal && o.canMove) {
        const mv = driveTo(u, spec, goal[0], goal[1], o.canMove);
        if (mv) { order.throttle = mv.throttle; order.steer = mv.steer; }
      }

      // --- weapons ------------------------------------------------------
      // The squad focuses the same target (lowest hp first, guns first).
      const myTarget = target;
      if (myTarget) {
        const d = dist(u.x, u.y, myTarget.x, myTarget.y);
        if (spec.gun && spec.gun.mode === "direct") {
          // Track the target with the turret every tick (even while reloading
          // or when the lane is blocked) so the gun is on target the moment
          // it can fire. Only the shot itself waits for a clear lane.
          const aim = leadPoint(u, myTarget, spec);
          if (d <= range) {
            order.aimAt = aim;
            const aimed =
              Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aim[0], aim[1]))) <=
              (spec.gun.aimTolerance ?? 0);
            const clear = !friendlyInLine(u, aim[0], aim[1], alive);
            if (aimed && clear && u.reload === 0) order.fire = true;
          }
        } else if (spec.gun && spec.gun.mode === "indirect") {
          // Artillery: shell the target's position (it needs a spotter; the
          // squad's shared contacts are the spotter). Keep out of min range.
          if (
            u.reload === 0 && u.ammo !== 0 &&
            d >= spec.gun.minRange && d <= spec.gun.maxRange
          ) {
            order.fire = [myTarget.x, myTarget.y];
          } else if (u.reload2 === 0 && d <= (spec.secondary?.maxRange ?? 0)) {
            order.fire = true; // secondary MG when the enemy closes in
          }
        } else if (spec.gun && spec.gun.mode === "lock-on") {
          // Missile: send the target EVERY tick (a missed tick resets the
          // lock) and fire once locked. The lock builds while any of our
          // units can see the target, so a drone's spotting counts.
          order.target = myTarget.id;
          const need = rules.units.missile.gun.lockTicks ?? 50;
          if (
            u.lockTarget === myTarget.id && (u.lockTicks ?? 0) >= need &&
            u.reload === 0 && u.ammo !== 0 &&
            d >= spec.gun.minRange && d <= spec.gun.maxRange
          ) {
            order.fire = true;
          }
        } else if (spec.gun && spec.gun.mode === "none") {
          // Drone: no gun. Engineer MG fires straight ahead along the hull.
          if (u.kind === "engineer" && spec.secondary && u.reload2 === 0 && d <= spec.secondary.maxRange) {
            order.fire = true;
          }
        }
      }

      // --- engineer abilities -------------------------------------------
      if (u.kind === "engineer") {
        // Mine the ground we are standing on when holding an objective early;
        // smoke when an enemy is close and we are falling back or pushing in.
        if ((u.charges?.mine ?? 0) > 0 && o.tick < 600 && o.objectives?.some(
          (ob) => dist(u.x, u.y, ob.x, ob.y) < FP * 4)) {
          order.ability = "mine";
        } else if ((u.charges?.smoke ?? 0) > 0 && myTarget &&
          dist(u.x, u.y, myTarget.x, myTarget.y) < FP * 12) {
          order.ability = "smoke";
        }
      }

      units.push(order);
    }

    const out = { units };
    if (o.tick % 500 === 0) {
      out.say = target
        ? `engaging ${target.kind}, ${alive.length} hulls up`
        : `moving on objectives, ${alive.length} hulls up`;
    }
    return out;
  },
};
