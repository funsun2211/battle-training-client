#!/usr/bin/env node
// Download the arena's own local-test harness (arena-sim.mjs + local-test.mjs)
// into test/. The harness is battle.training's code, so it is not committed
// (see .gitignore); run this once after cloning, then:
//   node test/local-test.mjs src/controller.js --rules s3 --seeds 20 \
//     --vs brawler,holder,random,hunter

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = "https://api.battle.training/sdk";
const FILES = ["arena-sim.mjs", "local-test.mjs"];
const outDir = join(dirname(fileURLToPath(import.meta.url)), "..", "test");
mkdirSync(outDir, { recursive: true });

for (const file of FILES) {
  const res = await fetch(`${BASE}/${file}`, {
    headers: { "User-Agent": "battle-training-client/1.0 (node)" },
  });
  if (!res.ok) throw new Error(`failed to download ${file}: HTTP ${res.status}`);
  writeFileSync(join(outDir, file), await res.text());
  console.log(`downloaded test/${file}`);
}
console.log("Done. Run: node test/local-test.mjs src/controller.js --rules s3 --seeds 20 --vs brawler,holder,random,hunter");
