import pathfinder from 'mineflayer-pathfinder';
import vec3 from 'vec3';
import { flowers } from './flowers.mjs';
import { isWater } from './swimming.mjs';

const { Vec3 } = vec3;
const { GoalLookAtBlock } = pathfinder.goals;
const horizontal = [[1, 0], [0, 1], [-1, 0], [0, -1]];
const faces = [...horizontal.map(([x, z]) => [x, 0, z]), [0, 1, 0], [0, -1, 0]];
const standOffsets = [[0, 0], ...horizontal];
const searchDirections = [...horizontal, [1, 1], [-1, 1], [-1, -1], [1, -1]];
const groups = {
  logs: name => /_log$|^(?:stripped_)?(?:crimson|warped)_stem$/.test(name),
  flowers: name => flowers.includes(name),
};
const groupCache = new WeakMap();

export function blockResource(registry, item) {
  const raw = typeof item === 'string' ? item.replace(/^minecraft:/, '') : '';
  const name = raw === 'hay_bale' ? 'hay_block' : raw;
  const id = registry.blocksByName[name]?.id;
  if (Number.isInteger(id)) return { name, ids: [id] };
  if (!Object.hasOwn(groups, name)) return { name, ids: [] };
  if (!groupCache.has(registry)) groupCache.set(registry, new Map());
  const cache = groupCache.get(registry);
  if (!cache.has(name)) cache.set(name, Object.values(registry.blocksByName).filter(block => groups[name](block.name)).map(block => block.id));
  return { name, ids: cache.get(name) };
}

function open(block) {
  return block?.boundingBox === 'empty' && !isWater(block) &&
    !['lava', 'powder_snow', 'fire', 'soul_fire'].includes(block.name);
}

export function dryFooting(bot, position) {
  if (!bot.blockAt) return false;
  const floor = bot.blockAt(position.offset(0, -1, 0));
  return floor?.boundingBox === 'block' && !['magma_block', 'cactus', 'powder_snow'].includes(floor.name) &&
    open(bot.blockAt(position)) && open(bot.blockAt(position.offset(0, 1, 0)));
}

function exposedSamples(bot, origin, ids, range) {
  const matches = [];
  for (const distance of [3, 6, 9, 12]) {
    if (distance > range) break;
    for (const [dx, dz] of searchDirections) {
      for (const dy of [0, -1, 1, -2, 2]) {
        const feet = origin.offset(dx * distance, dy, dz * distance);
        if (!dryFooting(bot, feet)) continue;
        for (const [nx, nz] of standOffsets) {
          for (const y of [-1, 0, 1]) {
            const target = feet.offset(nx, y, nz);
            if (target.distanceTo(origin) <= range && ids.includes(bot.blockAt(target)?.type)) matches.push(target);
          }
        }
      }
    }
  }
  return matches;
}

export function approachWaypoints(bot, target) {
  const origin = bot.entity.position.floored();
  const dx = target.x - origin.x;
  const dz = target.z - origin.z;
  const distance = Math.hypot(dx, dz);
  const otherLevel = Number.isFinite(target.y) && Math.abs(target.y - origin.y) >= 2;
  if (distance < 4 && !otherLevel) return [];
  const radius = Math.max(4, Math.min(7, distance));
  const heading = Math.atan2(dz, dx);
  const points = [];
  for (const turn of [Math.PI / 4, -Math.PI / 4, Math.PI / 2, -Math.PI / 2]) {
    const x = Math.round(origin.x + radius * Math.cos(heading + turn));
    const z = Math.round(origin.z + radius * Math.sin(heading + turn));
    for (const dy of [0, -1, 1, -2, 2]) {
      const point = new Vec3(x, origin.y + dy, z);
      if (dryFooting(bot, point)) {
        points.push(point);
        break;
      }
    }
  }
  return points;
}

export function localPassages(bot, target) {
  if (!bot.blockAt) return [];
  const origin = bot.entity.position.floored();
  const heading = Math.atan2(target.z - origin.z, target.x - origin.x);
  const positions = [];
  for (const range of [4, 6, 8]) {
    for (const turn of [0, Math.PI / 4, -Math.PI / 4, Math.PI / 2, -Math.PI / 2, Math.PI]) {
      const x = Math.round(Math.cos(heading + turn) * range);
      const z = Math.round(Math.sin(heading + turn) * range);
      for (const y of [0, 1, 2, 3, 4, -1, -2, -3]) {
        const feet = origin.offset(x, y, z);
        if (dryFooting(bot, feet)) positions.push(feet);
      }
    }
  }
  return positions;
}

export function isBlockEnclosed(bot, position) {
  return faces.every(([x, y, z]) => bot.blockAt?.(position.offset(x, y, z))?.shapes?.some(shape =>
    shape[0] === 0 && shape[1] === 0 && shape[2] === 0 && shape[3] === 1 && shape[4] === 1 && shape[5] === 1));
}

export function rankedBlocks(bot, resource, range, memory) {
  const origin = bot.entity.position;
  const matching = resource.ids.length === 1 ? resource.ids[0] : resource.ids;
  const positions = bot.findBlocks({ matching, maxDistance: range, count: 36 });
  const candidate = position => {
    const block = bot.blockAt?.(position);
    const blocked = memory?.blockedRoute(bot.game?.dimension, origin, position, 'block');
    const enclosed = isBlockEnclosed(bot, position);
    const adjacent = !enclosed && standOffsets.some(([dx, dz]) =>
      [0, -1, -2, 1].some(dy => dryFooting(bot, position.offset(dx, dy, dz))));
    const visible = !enclosed && block && position.distanceTo(origin.offset(0, 1.62, 0)) <= 4 && bot.canSeeBlock?.(block);
    const rank = blocked || enclosed ? 4 : visible ? 0 : adjacent ? 1 : 2;
    return { position, block, enclosed, rank, distance: position.distanceTo(origin) };
  };
  const candidates = positions.map(candidate);
  if (positions.length === 36 && !candidates.some(entry => entry.rank <= 1)) {
    // Dense resources can fill the nearest matches with buried blocks.
    // Check a bounded set of standing positions for exposed alternatives.
    const seen = new Set(positions.map(position => position.toString()));
    for (const position of exposedSamples(bot, origin.floored(), resource.ids, range)) {
      const key = position.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(candidate(position));
    }
  }
  const byApproach = (a, b) => a.rank - b.rank || a.distance - b.distance;
  candidates.sort(byApproach);

  if (bot.pathfinder?.getPathFromTo && bot.pathfinder.movements) {
    // A brief probe promotes known routes and leaves a partial search
    // eligible, since an unfinished probe does not establish reachability.
    for (const entry of candidates.filter(candidate => candidate.rank === 1).slice(0, 4)) {
      const goal = new GoalLookAtBlock(entry.position, bot.world);
      const result = bot.pathfinder.getPathFromTo(bot.pathfinder.movements, origin, goal,
        { timeout: 25, tickTimeout: 8, searchRadius: 8, optimizePath: false }).next().value?.result;
      if (result?.status === 'success') entry.rank = 0;
      if (result?.status === 'noPath') entry.rank = 3;
    }
    candidates.sort(byApproach);
  }
  return candidates;
}
