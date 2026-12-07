import { dryFooting } from './resources.mjs';
import { isWater } from './swimming.mjs';

const sides = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];
const cover = new Set(['grass_block', 'dirt', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium', 'moss_block', 'clay']);
const hazards = new Set(['lava', 'magma_block', 'powder_snow', 'sand', 'red_sand', 'gravel']);

export function safeQuarryBlock(bot, position) {
  return [[0, 0, 0], [0, 1, 0], ...sides].every(offset => {
    const block = bot.blockAt(position.offset(...offset));
    return block && !isWater(block) && !hazards.has(block.name);
  });
}

export function isQuarryCover(block) {
  return cover.has(block?.name);
}

export function stoneAccess(bot) {
  const start = bot.entity.position.floored();
  if (bot.entity.isInWater || !dryFooting(bot, start)) return null;
  const routes = [];
  for (const [dx, , dz] of sides) {
    const steps = [];
    let removed = 0;
    for (let depth = 1; depth <= 5; depth++) {
      const feet = start.offset(dx * depth, -depth, dz * depth);
      const head = feet.offset(0, 1, 0);
      const lip = feet.offset(0, 2, 0);
      const floor = bot.blockAt(feet.offset(0, -1, 0));
      if (floor?.boundingBox !== 'block' || ![lip, head, feet].every(position => safeQuarryBlock(bot, position))) break;
      const clearance = [];
      let stone;
      let blocked = false;
      // Clear the upper lip so the bot can move forward before it drops onto the next stair.
      for (const position of [lip, head, feet]) {
        const block = bot.blockAt(position);
        if (block.name === 'stone') {
          stone = position;
          break;
        }
        if (isQuarryCover(block)) clearance.push(position);
        else if (block.boundingBox !== 'empty') {
          blocked = true;
          break;
        }
      }
      removed += clearance.length;
      if (blocked || removed > 8) break;
      if (stone) {
        if (removed > 0) routes.push({ steps, clearance, stone, removed });
        break;
      }
      steps.push({ feet, clearance });
    }
  }
  return routes.sort((a, b) => a.steps.length - b.steps.length || a.removed - b.removed)[0] ?? null;
}
