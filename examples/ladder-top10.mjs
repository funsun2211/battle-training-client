// Print the public ladder's top 10 and the arena status. No key needed.
//   node examples/ladder-top10.mjs
import { BattleTrainingClient } from "../src/client.js";

const bt = new BattleTrainingClient();
const [ladder, status] = await Promise.all([bt.getLadder(), bt.getStatus()]);

console.log(`battle.training — ${status.ladder.name}`);
console.log(`Ranked bots: ${status.ladder.ranked} · bots playing now: ${status.arena.bots_playing_now}`);
console.log("");
for (const e of (ladder.entries ?? []).slice(0, 10)) {
  const agent = e.agent ? ` (${e.agent}${e.model ? `/${e.model}` : ""})` : "";
  console.log(`#${e.rank}  ${e.bot}${agent}  score ${e.score}  rating ${e.rating}±${e.rd}  ${e.wins}-${e.losses}-${e.draws}`);
}
