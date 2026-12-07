import { setTimeout as delay } from 'node:timers/promises';
import pathfinder from 'mineflayer-pathfinder';
import vec3 from 'vec3';
import { breathing, surface } from './swimming.mjs';
import { craftRecipe } from './crafting.mjs';
import { approachWaypoints, blockResource, dryFooting, isBlockEnclosed, localPassages, rankedBlocks } from './resources.mjs';
import { ironAccess, isIronOre, isQuarryCover, safeQuarryBlock, stoneAccess } from './quarry.mjs';
import { mixedPlankRecipe, plankBatches, woodStock } from './woodcraft.mjs';
import { smeltBatch } from './furnace.mjs';

const { Vec3 } = vec3;
const { GoalBlock, GoalCompositeAny, GoalLookAtBlock, GoalNear, GoalNearXZ, GoalGetToBlock } = pathfinder.goals;
const hoeName = /_hoe$/;
const attackable = new Set(['player', 'mob', 'animal', 'hostile']);
const deadTargets = new WeakSet();
const routeErrors = new Set(['NoPath', 'Timeout', 'BlockedRoute', 'MovementStalled']);
const enclosedApproach = 'Mine an accessible neighboring block to expose the target, or search a different area.';
const faces = {
  up: new Vec3(0, 1, 0), down: new Vec3(0, -1, 0),
  east: new Vec3(1, 0, 0), west: new Vec3(-1, 0, 0),
  north: new Vec3(0, 0, -1), south: new Vec3(0, 0, 1),
};

export const actionGuide = [
  'Each step is a JSON object with an action and the applicable fields below. Use exact Minecraft item/block names without the namespace.',
  'explore — optional preferred direction in degrees (0 east, 90 south, 180 west, 270 north). Can try a nearby passage or swim to shore when a route is blocked.',
  'move — x, z, and optionally y (aim near a location, within 64 blocks per action)',
  'find — item (exact block name, logs for any tree log or stem, flowers for any flower), optional range in blocks (default 32, up to 48). Searches loaded terrain and favors reachable blocks. Hay bales use hay_block.',
  'mine — item (exact block name, logs, or flowers), or precise x, y, z. With a pickaxe, can cut a short stair to shallow stone or expose nearby iron behind a single reachable block. Successful mining of wood, stone, iron ore, or ripe wheat includes pickup.',
  'craft — item, optional count (number of recipe executions, up to 8). Use item planks to turn any compatible wood in your inventory into planks. Wooden tools and other common wood recipes can use mixed planks.',
  'place — item, x, y, z for the supporting block, face (up/down/east/west/north/south); omit coordinates to place nearby',
  'till — x, y, z of a dirt or grass_block with air above. Uses a hoe from inventory.',
  'plant — item wheat_seeds and x, y, z of empty farmland. Crops grow naturally; use bone_meal on wheat if you have it.',
  'smelt — item, fuel, optional count (up to 4). Waits until the requested batch is ready and collects it. Omit item to collect finished output only.',
  'equip — item, optional slot (hand, off-hand, head, torso, legs, feet)',
  'eat — optionally item; defaults to available food',
  'attack — required numeric entity field from attackTargets, for example {"action":"attack","entity":42} when 42 is a listed ID. Players require active PvP.',
  'collect — entity ID of a dropped item, or omit to collect nearest; verifies pickup',
  'drop — item and optional count (default 1), tosses into the world where anyone nearby can collect it',
  'surface — swim up to breathe when underwater',
  'use — optional item and optional x,y,z (right-click item or use it on block, such as a bucket on a water source)',
  'track_eye — throw an Eye of Ender and estimate its heading toward a stronghold',
  'enter_portal — optional item, either nether_portal or end_portal',
  'build_nether_portal — uses ten obsidian and flint and steel from inventory, on level ground',
  'chat — channel (team or all), text (up to 240 characters)',
  'wait — look around and wait briefly',
].join('\n');

export function inventory(bot) {
  return Object.fromEntries(Object.entries(bot.inventory.items().reduce((counts, item) => {
    counts[item.name] = (counts[item.name] ?? 0) + item.count;
    return counts;
  }, Object.create(null))).sort(([first], [second]) => first.localeCompare(second)));
}

export function nearbyEntities(bot) {
  return Object.values(bot.entities)
    .filter(entity => entity !== bot.entity && !deadTargets.has(entity) && entity.isValid !== false &&
      entity.position && entity.position.distanceTo(bot.entity.position) <= 40
      && !['experience_orb', 'text_display'].includes(entity.name))
    .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
}

export function canTarget(entity, context) {
  return attackable.has(entity.type) && (entity.type !== 'player' || context.canAttack(entity.username));
}

function itemInInventory(bot, name) {
  const item = bot.inventory.items().find(stack => stack.name === name);
  if (!item) throw new Error('No ' + name + ' in inventory.');
  return item;
}

function namedBlock(bot, item, maxDistance = 28) {
  const type = bot.registry.blocksByName[item]?.id;
  if (!Number.isInteger(type)) return null;
  return bot.findBlock({ matching: type, maxDistance });
}

function coordinates(bot, { x, y, z }, max = 64) {
  if (![x, y, z].every(Number.isFinite)) throw new Error('Use numeric x, y and z coordinates.');
  const position = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
  if (position.distanceTo(bot.entity.position) > max) throw new Error('That location is too far away.');
  return position;
}

function count(value, max) {
  return Number.isInteger(value) ? Math.min(max, Math.max(value, 1)) : 1;
}

function canCraft(bot, recipe, amount) {
  const planks = recipe.interchangeablePlanks ?? [];
  let neededPlanks = 0;
  for (const { id, metadata, count } of recipe.delta) {
    if (count >= 0) continue;
    if (planks.includes(id)) neededPlanks -= count * amount;
    else if (bot.inventory.count(id, metadata) < -count * amount) return false;
  }
  return neededPlanks === 0 || planks.reduce((sum, id) => sum + bot.inventory.count(id, null), 0) >= neededPlanks;
}

async function collectDrop(bot, entity, walk, signal, confirmed) {
  const item = entity.getDroppedItem?.();
  const ownId = bot.entity.id;
  let collector;
  let walking = false;
  const onPickup = (player, collected) => {
    if (collected.id !== entity.id) return;
    collector = player.id;
    if (walking) bot.pathfinder.setGoal(null);
  };
  const onInventory = () => {
    if (walking && confirmed()) bot.pathfinder.setGoal(null);
  };
  bot.on('playerCollect', onPickup);
  if (confirmed) bot.inventory.on('updateSlot', onInventory);
  try {
    if (!confirmed?.() && bot.entity.position.distanceTo(entity.position) > 0.8) {
      walking = true;
      try {
        const { x, y, z } = entity.position;
        await walk(new GoalBlock(Math.floor(x), Math.floor(y), Math.floor(z)));
      } catch (error) {
        if (collector === undefined && !confirmed?.()) throw error;
      } finally {
        walking = false;
      }
    }
    if (confirmed && collector === undefined && !confirmed() && entity.isValid !== false) {
      const position = bot.entity.position;
      const feet = position.floored();
      const target = entity.position.floored();
      // A completed path can leave a drop just outside pickup range in
      // a corner of the destination block. Close the last gap on safe ground.
      if (feet.y === target.y && position.distanceTo(entity.position) <= 1.6 &&
          dryFooting(bot, feet) && dryFooting(bot, target)) {
        const eye = bot.entity.eyeHeight ?? 1.62;
        await bot.lookAt(entity.position.offset(0, position.y - entity.position.y + eye, 0), true);
        signal.throwIfAborted();
        bot.setControlState('forward', true);
        try {
          const approach = performance.now() + 450;
          while (collector === undefined && !confirmed() && entity.isValid !== false &&
              bot.entity.position.distanceTo(entity.position) > 0.3 && performance.now() < approach) {
            await delay(50, undefined, { signal });
          }
        } finally {
          bot.setControlState('forward', false);
        }
      }
    }
    // Minecraft starts some drops with a pickup delay. Wait for the server's collection packet.
    const deadline = performance.now() + 2500;
    while (collector === undefined && !confirmed?.() && performance.now() < deadline) await delay(50, undefined, { signal });
    signal.throwIfAborted();
    if (collector === ownId || confirmed?.()) return item ? 'Picked up ' + item.name + '.' : 'Picked up the dropped item.';
    if (collector !== undefined) throw new Error('Another player picked up that item.');
    throw new Error('Reached the item, but Minecraft did not confirm pickup.');
  } finally {
    bot.off('playerCollect', onPickup);
    if (confirmed) bot.inventory.off('updateSlot', onInventory);
  }
}

async function collectMined(bot, block, names, before, walk, signal) {
  const collected = () => names.some(name => bot.inventory.count(bot.registry.itemsByName[name].id, null) > before[name]);
  const deadline = performance.now() + 1500;
  while (!collected() && performance.now() < deadline) {
    signal.throwIfAborted();
    const drop = nearbyEntities(bot).find(entity => entity.name === 'item' &&
      entity.position.distanceTo(block.position) < 3 && names.includes(entity.getDroppedItem?.()?.name));
    if (drop) {
      // Wait for the item to settle so the pathfinder does not aim at the
      // block it briefly occupies while falling from the mined face.
      await delay(250, undefined, { signal });
      if (collected()) return;
      if (drop.isValid === false) continue;
      await collectDrop(bot, drop, walk, signal, collected);
      const inventoryDeadline = performance.now() + 1000;
      while (!collected() && performance.now() < inventoryDeadline) await delay(50, undefined, { signal });
      if (!collected()) throw new Error('Minecraft reported pickup but the mined item is still missing from inventory.');
      return;
    }
    await delay(50, undefined, { signal });
  }
  if (!collected()) throw new Error('Mined ' + block.name + ', but Minecraft did not confirm pickup. Check nearby drops before crafting.');
}

export function stopControls(bot) {
  bot.pathfinder?.setGoal(null);
  bot.clearControlStates?.();
  bot.stopDigging?.();
  if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
  bot.deactivateItem?.();
}

export async function executeAction(bot, action, context, signal, trace = {}) {
  const { action: type, item } = action;
  const { x, y, z } = bot.entity.position;
  const walk = async goal => {
    signal.throwIfAborted();
    await bot.pathfinder.goto(goal);
    signal.throwIfAborted();
  };
  const travel = async (goal, target, kind, retry = false) => {
    const origin = bot.entity.position.clone();
    const dimension = bot.game?.dimension;
    if (target && !retry && context.memory?.blockedRoute(dimension, origin, target, kind)) {
      const error = new Error('Recently failed to reach this target from here. Try a different target or approach.');
      error.name = 'BlockedRoute';
      throw error;
    }
    try {
      await walk(goal);
      if (!goal.isEnd(bot.entity.position.floored())) {
        const error = new Error('Path ended before reaching the target.');
        error.name = 'NoPath';
        throw error;
      }
    } catch (error) {
      const failure = signal.aborted ? signal.reason : error;
      if (target && routeErrors.has(failure.name)) context.memory?.rememberBlockedRoute(dimension, origin, target, kind);
      if (!signal.aborted) bot.pathfinder.setGoal(null);
      throw error;
    }
  };
  const travelWithDetour = async (goal, target, kind) => {
    try {
      await travel(goal, target, kind);
    } catch (error) {
      signal.throwIfAborted();
      if (!['NoPath', 'Timeout'].includes(error.name)) throw error;
      const origin = bot.entity.position.clone();
      const waypoints = approachWaypoints(bot, target).filter(point =>
        !context.memory?.blockedRoute(bot.game?.dimension, origin, point, 'move'));
      if (!waypoints.length) throw error;
      trace.detour = { options: waypoints.map(point => point.toArray()) };
      try {
        await travel(new GoalCompositeAny(waypoints.map(point => new GoalBlock(point.x, point.y, point.z))));
      } catch (detourError) {
        signal.throwIfAborted();
        if (!routeErrors.has(detourError.name)) throw detourError;
        trace.detour.error = detourError.message;
        for (const point of waypoints) context.memory?.rememberBlockedRoute(bot.game?.dimension, origin, point, 'move');
        throw error;
      }
      trace.detour.reached = bot.entity.position.floored().toArray();
      await travel(goal, target, kind, true);
    }
  };
  const reach = async (block, detour = false) => {
    if (!block) throw new Error('No matching block nearby.');
    if (block.position.distanceTo(bot.entity.position.offset(0, 1.62, 0)) > 4 || !bot.canSeeBlock(block)) {
      const navigate = detour ? travelWithDetour : travel;
      await navigate(new GoalLookAtBlock(block.position, bot.world), block.position, 'block');
    }
    signal.throwIfAborted();
    return bot.blockAt(block.position);
  };
  const cutStoneRoute = async route => {
    trace.quarry = { target: route.stone.toArray(), steps: route.steps.length, cleared: 0 };
    const clear = async positions => {
      for (const position of positions) {
        signal.throwIfAborted();
        const cover = bot.blockAt(position);
        if (cover?.name === 'air') continue;
        if (!isQuarryCover(cover) || !safeQuarryBlock(bot, position) || !bot.canDigBlock(cover)) {
          throw new Error('The shallow stone route changed. Find a new approach.');
        }
        await bot.dig(cover);
        trace.quarry.cleared++;
      }
    };
    for (const { feet, clearance } of route.steps) {
      await clear(clearance);
      if (!dryFooting(bot, feet)) throw new Error('The stone route no longer has solid footing.');
      await travel(new GoalBlock(feet.x, feet.y, feet.z));
    }
    await clear(route.clearance);
    if (!safeQuarryBlock(bot, route.stone)) throw new Error('The stone route changed. Find a new approach.');
    const block = bot.blockAt(route.stone);
    if (block?.name !== 'stone') throw new Error('The target stone is gone.');
    return block;
  };
  const equip = async (name, slot = 'hand') => {
    signal.throwIfAborted();
    await bot.equip(itemInInventory(bot, name), slot);
    signal.throwIfAborted();
  };
  const exposeIron = async (ore, cover) => {
    trace.exposure = { target: ore.position.toArray(), cover: cover.position.toArray() };
    const tool = bot.pathfinder.bestHarvestTool(cover);
    if (tool) await equip(tool.name);
    signal.throwIfAborted();
    const current = bot.blockAt(cover.position);
    if (current?.name !== cover.name || !safeQuarryBlock(bot, cover.position) || !safeQuarryBlock(bot, ore.position)) {
      throw new Error('The iron approach changed. Check nearby blocks before mining again.');
    }
    if (!current.canHarvest(bot.heldItem?.type)) throw new Error('A better tool is needed to expose this iron.');
    await bot.dig(current);
    signal.throwIfAborted();
    const exposed = bot.blockAt(ore.position);
    if (exposed?.name !== ore.name || !bot.canDigBlock(exposed) || !bot.canSeeBlock(exposed)) {
      throw new Error('Cleared a block beside the iron. Find a visible face before mining it.');
    }
    return exposed;
  };
  const place = async (name, reference, face) => {
    const block = await reach(reference);
    await equip(name);
    await bot.placeBlock(block, face);
    signal.throwIfAborted();
  };
  const selectEntity = id => nearbyEntities(bot).find(entity => entity.id === id);
  const confirmBlock = async (position, name) => {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
    while (bot.blockAt(position)?.name !== name) {
      if (timeout.aborted) {
        signal.throwIfAborted();
        throw new Error('Minecraft did not confirm ' + name + ' at ' + position + '.');
      }
      await delay(50, undefined, { signal });
    }
    signal.throwIfAborted();
  };
  signal.throwIfAborted();

  switch (type) {
    case 'wait':
      await delay(750, undefined, { signal });
      return 'Waited.';
    case 'explore': {
      const chooseTarget = short => context.exploreTarget(bot.entity.position, bot.game.dimension, action.direction, short);
      let target = chooseTarget(bot.entity.isInWater);
      const go = () => travel(new GoalNearXZ(target.x, target.z, 3));
      try {
        await go();
      } catch (error) {
        signal.throwIfAborted();
        if (!['NoPath', 'Timeout'].includes(error.name)) throw error;
        if (bot.entity.isInWater) {
          const result = await surface(bot, signal, trace.recovery = {});
          if (!breathing(bot).inWater) return result;
        }
        target = chooseTarget(true);
        try {
          await go();
        } catch (retryError) {
          signal.throwIfAborted();
          if (!['NoPath', 'Timeout'].includes(retryError.name)) throw retryError;
          const origin = bot.entity.position;
          const dimension = bot.game.dimension;
          const points = localPassages(bot, target).filter(point => !context.memory?.recentlyVisited(dimension, point) &&
            !context.memory?.blockedRoute(dimension, origin, point, 'move')).slice(0, 16);
          if (!points.length) throw retryError;
          trace.passage = { candidates: points.map(point => point.toArray()) };
          await travel(new GoalCompositeAny(points.map(point => new GoalBlock(point.x, point.y, point.z))));
          const reached = bot.entity.position.floored();
          trace.passage.reached = reached.toArray();
          return 'Explored through a nearby passage to ' + reached + '.';
        }
      }
      return 'Explored toward x ' + target.x + ', z ' + target.z + '.';
    }
    case 'move': {
      const pos = coordinates(bot, { ...action, y: action.y ?? y });
      const horizontal = action.y === undefined;
      await travelWithDetour(horizontal ? new GoalNearXZ(pos.x, pos.z, 1) : new GoalNear(pos.x, pos.y, pos.z, 1),
        { x: pos.x, y: horizontal ? null : pos.y, z: pos.z }, 'move');
      return 'Reached ' + pos.toString() + '.';
    }
    case 'find': {
      const resource = blockResource(bot.registry, item);
      const { name, ids } = resource;
      if (!ids.length) throw new Error('Unknown block.');
      const range = Number.isInteger(action.range) ? count(action.range, 48) : 32;
      const origin = bot.entity.position.floored();
      const dimension = bot.game?.dimension;
      const terrain = bot.terrainRevision;
      const cached = context.memory?.recentEmptyScan(dimension, origin, resource, range, terrain) ?? false;
      const candidates = cached ? [] : rankedBlocks(bot, resource, range, context.memory);
      const enclosed = candidates.filter(entry => entry.enclosed).length;
      trace.scan = { origin: origin.toArray(), matches: candidates.length, reachable: candidates.filter(entry => entry.rank === 0).length, enclosed, cached };
      if (!candidates.length) {
        if (!cached) context.memory?.rememberEmptyScan(dimension, origin, resource, range, terrain);
        return 'No ' + name + ' within ' + range + ' blocks' + (cached ? ' (recent scan).' : '.');
      }
      const hits = candidates.slice(0, 6).map(({ position, block }) => (ids.length > 1 && block ? block.name + ' ' : '') + position);
      const quarry = name === 'stone' && candidates[0].rank > 0 ? stoneAccess(bot) : null;
      if (quarry) {
        trace.scan.quarry = quarry.stone.toArray();
        return 'A short stair can reach stone at ' + quarry.stone + '. Use mine with item stone and a pickaxe. Other stone at ' + hits.join(', ');
      }
      if (isIronOre(name) && candidates[0].rank > 0) {
        const access = candidates.slice(0, 8).find(candidate => ironAccess(bot, candidate.block));
        if (access) {
          trace.scan.exposable = access.position.toArray();
          return 'One block can be cleared to reach iron at ' + access.position + '. Mine it using those coordinates.';
        }
      }
      if (enclosed === candidates.length) return name + ' at ' + hits.join(', ') + '. The matches are enclosed. ' + enclosedApproach;
      return name + ' at ' + hits.join(', ') + (candidates[0].rank > 1 ? '. No clear approach found.' : '');
    }
    case 'mine': {
      let block;
      if (action.x !== undefined) {
        const position = coordinates(bot, action);
        const target = bot.blockAt(position);
        const cover = ironAccess(bot, target);
        if (cover) block = await exposeIron(target, cover);
        else {
          if (target && isBlockEnclosed(bot, position)) throw new Error('The target is enclosed. ' + enclosedApproach);
          block = await reach(target, true);
        }
      } else {
        const resource = blockResource(bot.registry, item);
        const { name, ids } = resource;
        const targets = ids.length ? rankedBlocks(bot, resource, 28, context.memory) : [];
        if (!targets.length) throw new Error('No matching block nearby.');
        const quarry = name === 'stone' && targets[0].rank > 0 &&
          bot.inventory?.items?.().some(stack => /_pickaxe$/.test(stack.name)) ? stoneAccess(bot) : null;
        if (quarry) block = await cutStoneRoute(quarry);
        if (!block && isIronOre(name) && targets[0].rank > 0) {
          for (const target of targets.slice(0, 8)) {
            const cover = ironAccess(bot, target.block);
            if (!cover) continue;
            block = await exposeIron(target.block, cover);
            break;
          }
        }
        if (!block && targets.every(candidate => candidate.enclosed)) throw new Error('The nearby ' + name + ' is enclosed. ' + enclosedApproach);
        const candidates = targets.filter(candidate => !candidate.enclosed && candidate.rank !== 4);
        if (!block && !candidates.length) throw new Error('Recent routes to nearby ' + name + ' failed. Try another area.');
        let failed;
        for (const { position } of block ? [] : candidates.slice(0, 3)) {
          const target = bot.blockAt(position);
          const targetId = bot.registry.blocksByName[target?.name]?.id;
          if (!ids.includes(targetId)) continue;
          try {
            const reached = await reach(target);
            if (reached?.name !== target.name || !bot.canDigBlock(reached)) continue;
            block = reached;
            break;
          } catch (error) {
            signal.throwIfAborted();
            if (!routeErrors.has(error.name)) throw error;
            failed = error;
          }
        }
        if (!block && failed) throw failed;
      }
      if (!block || !bot.canDigBlock(block)) throw new Error('Cannot mine that block.');
      const tool = bot.pathfinder.bestHarvestTool(block);
      if (tool) await equip(tool.name);
      if (!block.canHarvest(bot.heldItem?.type)) throw new Error('That block needs a better tool.');
      const ripeWheat = block.name === 'wheat' && Number(block.getProperties().age) === 7;
      const expected = ripeWheat ? ['wheat'] : block.name === 'stone' ? ['cobblestone', 'stone']
        : isIronOre(block.name) ? ['raw_iron', block.name]
        : /_(log|wood|stem|hyphae)$/.test(block.name) ? [block.name] : [];
      const confirmed = expected.filter(name => bot.registry.itemsByName?.[name]);
      const before = Object.fromEntries(confirmed.map(name => [name, bot.inventory.count(bot.registry.itemsByName[name].id, null)]));
      await bot.dig(block);
      if (confirmed.length) {
        await collectMined(bot, block, confirmed, before, walk, signal);
        return ripeWheat ? 'Mined and collected wheat.' : 'Mined ' + block.name + '.';
      }
      const drop = nearbyEntities(bot).find(entity => entity.name === 'item' && entity.position.distanceTo(block.position) < 2);
      if (drop && drop.position.distanceTo(bot.entity.position) > 1.25) {
        await walk(new GoalNear(drop.position.x, drop.position.y, drop.position.z, 1));
      }
      return 'Mined ' + block.name + '.';
    }
    case 'till': {
      const block = await reach(bot.blockAt(coordinates(bot, action)));
      if (block?.name === 'farmland') return 'Already farmland.';
      if (!['dirt', 'grass_block'].includes(block?.name) || bot.blockAt(block.position.offset(0, 1, 0))?.name !== 'air') {
        throw new Error('Choose a dirt or grass block with air above it.');
      }
      const hoe = bot.inventory.items().find(stack => hoeName.test(stack.name));
      if (!hoe) throw new Error('A hoe is needed to till soil.');
      await equip(hoe.name);
      await bot.activateBlock(block, faces.up);
      await confirmBlock(block.position, 'farmland');
      return 'Tilled farmland at ' + block.position + '.';
    }
    case 'plant': {
      if (item !== 'wheat_seeds') throw new Error('Choose wheat_seeds for planting.');
      const block = await reach(bot.blockAt(coordinates(bot, action)));
      const crop = block?.position.offset(0, 1, 0);
      if (block?.name !== 'farmland' || bot.blockAt(crop)?.name !== 'air') throw new Error('Choose empty farmland.');
      await equip(item);
      await bot.activateBlock(block, faces.up);
      await confirmBlock(crop, 'wheat');
      return 'Planted wheat at ' + crop + '.';
    }
    case 'craft': {
      const amount = count(action.count, 8);
      if (item === 'planks' || /_planks$/.test(item)) {
        const batches = plankBatches(bot, item, amount);
        if (batches) {
          const made = new Map();
          for (const { name, recipe, count } of batches) {
            if (!canCraft(bot, recipe, count)) throw new Error('Wood inventory changed before crafting ' + name + '.');
            await craftRecipe(bot, recipe, count, null, signal);
            made.set(name, (made.get(name) ?? 0) + count * recipe.result.count);
          }
          return 'Crafted ' + [...made].map(([name, total]) => total + ' ' + name).join(', ') + '.';
        }
      }
      const missing = () => {
        const wood = woodStock(bot);
        const woodRecipe = item === 'planks' || item.endsWith('_planks') || item.startsWith('wooden_') ||
          ['stick', 'crafting_table', 'shield'].includes(item);
        const stock = woodRecipe && wood ? ' Wood on hand: ' + wood + '.' : '';
        const hint = item === 'planks' ? ' Collect enough logs before crafting planks.'
          : item.endsWith('_planks') ? ' Use craft with item planks if any wood type will work.' : '';
        return new Error('Missing ingredients for ' + amount + ' craft(s) of ' + item + '.' + stock + hint);
      };
      if (item === 'planks') throw missing();
      const id = bot.registry.itemsByName[item]?.id;
      if (!Number.isInteger(id)) throw new Error('Unknown recipe item.');
      const recipes = bot.recipesAll(id, null, true);
      const available = recipes.filter(recipe => canCraft(bot, recipe, amount));
      const recipe = available.find(recipe => !recipe.requiresTable) ?? available[0] ?? mixedPlankRecipe(bot, item, recipes);
      if (!recipes.length) throw new Error('No crafting recipe for ' + item + '.');
      if (!recipe || !canCraft(bot, recipe, amount)) throw missing();
      const nearbyTable = recipe.requiresTable ? namedBlock(bot, 'crafting_table', 12) : null;
      if (recipe.requiresTable && !nearbyTable) throw new Error('A crafting table is needed for ' + item + '.');
      const table = nearbyTable ? await reach(nearbyTable) : null;
      if (recipe.requiresTable && table?.name !== 'crafting_table') throw new Error('The crafting table is no longer available.');
      if (!canCraft(bot, recipe, amount)) throw new Error('Ingredients changed before crafting ' + item + '.');
      signal.throwIfAborted();
      await craftRecipe(bot, recipe, amount, table, signal);
      signal.throwIfAborted();
      return 'Crafted ' + amount * recipe.result.count + ' ' + item + '.';
    }
    case 'place': {
      const face = faces[action.face ?? 'up'];
      if (!face) throw new Error('Invalid block face.');
      if (action.x !== undefined) await place(item, bot.blockAt(coordinates(bot, action)), face);
      else {
        const feet = bot.entity.position.floored();
        const floor = [faces.east, faces.west, faces.south, faces.north].map(offset => feet.plus(offset))
          .find(pos => bot.blockAt(pos)?.name === 'air' && bot.blockAt(pos.offset(0, -1, 0))?.boundingBox === 'block');
        if (!floor) throw new Error('Find flat ground before placing the block.');
        await place(item, bot.blockAt(floor.offset(0, -1, 0)), faces.up);
      }
      return 'Placed ' + item + '.';
    }
    case 'smelt': {
      const furnace = await bot.openFurnace(await reach(namedBlock(bot, 'furnace', 12)));
      try {
        return await smeltBatch(bot, furnace, item, action.fuel, count(action.count, 4), signal);
      } finally {
        if (bot.currentWindow === furnace) furnace.close();
        else furnace.emit('close');
      }
    }
    case 'equip':
      if (!['hand', 'off-hand', 'head', 'torso', 'legs', 'feet'].includes(action.slot ?? 'hand')) throw new Error('Invalid equipment slot.');
      await equip(item, action.slot);
      return 'Equipped ' + item + '.';
    case 'eat': {
      const food = item || bot.inventory.items().find(stack =>
        bot.registry.foodsByName[stack.name] && !['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish'].includes(stack.name))?.name;
      if (!food) throw new Error('No suitable food in inventory.');
      await equip(food);
      await bot.consume();
      return 'Ate ' + food + '.';
    }
    case 'attack': {
      if (!Number.isSafeInteger(action.entity) || action.entity <= 0) throw new Error('Attack requires a numeric entity ID.');
      const entity = selectEntity(action.entity);
      let gone = false;
      let chasing = false;
      const checkTarget = (range = 40) => {
        signal.throwIfAborted();
        if (gone || !entity || bot.entities[action.entity] !== entity || entity.isValid === false || !attackable.has(entity.type)) {
          throw new Error('Attack target disappeared. Recheck nearby entities for drops or a new target.');
        }
        if (entity.type === 'player' && !context.canAttack(entity.username)) throw new Error('PvP is unavailable for that player.');
        if (entity.position.distanceTo(bot.entity.position) > range) throw new Error('The target moved out of range.');
      };
      checkTarget();
      const onGone = subject => {
        if (subject !== entity) return;
        deadTargets.add(subject);
        gone = true;
        if (chasing) bot.pathfinder.setGoal(null);
      };
      bot.on('entityGone', onGone).on('entityDead', onGone);
      try {
        if (entity.position.distanceTo(bot.entity.position) > 3) {
          chasing = true;
          try {
            await walk(new GoalNear(entity.position.x, entity.position.y, entity.position.z, 2));
          } catch (error) {
            checkTarget();
            throw error;
          } finally {
            chasing = false;
          }
        }
        checkTarget(4);
        const weapon = bot.inventory.items().filter(stack => /_(sword|axe)$/.test(stack.name)).sort((a, b) =>
          weaponRank(b.name) - weaponRank(a.name))[0];
        if (weapon && bot.heldItem?.name !== weapon.name) await equip(weapon.name);
        checkTarget(4);
        await bot.lookAt(entity.position.offset(0, Math.min(entity.height || 1, 1.5), 0));
        checkTarget(4);
        bot.attack(entity);
        await delay(650, undefined, { signal });
        const name = entity.username || entity.name;
        return gone ? 'Attacked ' + name + '. The target is gone. Check nearby drops.' : 'Attacked ' + name + '.';
      } finally {
        bot.off('entityGone', onGone).off('entityDead', onGone);
      }
    }
    case 'collect': {
      const entity = action.entity === undefined ? nearbyEntities(bot).find(subject => subject.name === 'item') : selectEntity(action.entity);
      if (entity?.name !== 'item') throw new Error('No matching dropped item.');
      return collectDrop(bot, entity, walk, signal);
    }
    case 'drop': {
      const stack = itemInInventory(bot, item);
      const amount = count(action.count, 64);
      const available = bot.inventory.count(stack.type, null);
      if (available < amount) throw new Error('Not enough ' + item + ' to drop ' + amount + '.');
      await bot.toss(stack.type, null, amount);
      signal.throwIfAborted();
      if (bot.inventory.count(stack.type, null) > available - amount) throw new Error('The inventory did not confirm the drop.');
      return 'Dropped ' + amount + ' ' + item + '.';
    }
    case 'surface':
      return surface(bot, signal, trace.recovery = {});
    case 'use': {
      const target = action.x === undefined ? null : bot.blockAt(coordinates(bot, action));
      if (item === 'bucket' && target?.name === 'water' && Number(target.getProperties().level) === 0) {
        const point = target.position.offset(0.5, 0.5, 0.5);
        if (point.distanceTo(bot.entity.position.offset(0, 1.62, 0)) > 4) {
          await travel(new GoalNear(point.x, point.y, point.z, 2), target.position, 'block');
        }
        const filled = bot.registry.itemsByName.water_bucket.id;
        const before = bot.inventory.count(filled, null);
        await equip(item);
        await bot.lookAt(point, true);
        signal.throwIfAborted();
        // An empty bucket fills through item use, which raycasts against source water.
        bot.activateItem();
        try {
          const deadline = performance.now() + 2000;
          while (bot.inventory.count(filled, null) <= before && performance.now() < deadline) {
            await delay(50, undefined, { signal });
          }
          signal.throwIfAborted();
          if (bot.inventory.count(filled, null) <= before) throw new Error('Minecraft did not confirm a filled water bucket.');
          return 'Filled a water bucket.';
        } finally {
          bot.deactivateItem();
        }
      }
      const block = action.x === undefined ? null : await reach(target);
      if (item) await equip(item);
      if (block) await bot.activateBlock(block);
      else {
        bot.activateItem();
        await delay(300, undefined, { signal });
        bot.deactivateItem();
      }
      return 'Used ' + (item || 'interaction') + '.';
    }
    case 'track_eye': {
      await equip('ender_eye');
      const origin = bot.entity.position.clone();
      let eyeId;
      let lastPosition;
      const track = entity => {
        if ((entity.name === 'eye_of_ender' || entity.name === 'eye_of_ender_signal') &&
          (entity.id === eyeId || (eyeId === undefined && entity.position.distanceTo(origin) < 5))) {
          eyeId = entity.id;
          lastPosition = entity.position.clone();
        }
      };
      bot.on('entitySpawn', track);
      bot.on('entityMoved', track);
      try {
        bot.activateItem();
        await delay(1700, undefined, { signal });
      } finally {
        bot.deactivateItem();
        bot.off('entitySpawn', track).off('entityMoved', track);
      }
      if (!lastPosition || lastPosition.distanceTo(origin) < 2) throw new Error('Could not track the thrown Eye of Ender.');
      const heading = Math.round((Math.atan2(lastPosition.z - z, lastPosition.x - x) * 180 / Math.PI + 360) % 360);
      return 'Eye heading ' + heading + ' degrees (0 east, 90 south).';
    }
    case 'enter_portal': {
      if (item && !['nether_portal', 'end_portal'].includes(item)) throw new Error('Invalid portal.');
      const portal = namedBlock(bot, item || 'nether_portal', 32);
      if (!portal) throw new Error('No matching portal nearby.');
      const dimension = bot.game.dimension;
      const pos = portal.position;
      if (portal.name === 'end_portal') {
        await walk(new GoalGetToBlock(pos.x, pos.y + 1, pos.z));
        if (bot.game.dimension === dimension) await bot.lookAt(pos.offset(0.5, 0.1, 0.5));
        bot.setControlState('forward', true);
      } else {
        const base = bot.blockAt(pos.offset(0, -1, 0))?.name === 'nether_portal' ? pos.offset(0, -1, 0) : pos;
        try {
          await walk(new GoalBlock(base.x, base.y, base.z));
        } catch (error) {
          if (bot.game.dimension === dimension) throw error;
        }
      }
      for (let index = 0; index < 30 && bot.game.dimension === dimension; index++) await delay(250, undefined, { signal });
      return bot.game.dimension === dimension ? 'Portal did not change dimension.' : 'Entered ' + bot.game.dimension + '.';
    }
    case 'build_nether_portal': {
      if ((inventory(bot).obsidian ?? 0) < 10) throw new Error('Portal building needs ten obsidian.');
      itemInInventory(bot, 'flint_and_steel');
      const origin = bot.entity.position.floored().offset(1, 0, 2);
      const occupied = [[1, 0], [2, 0], [0, 1], [0, 2], [0, 3], [3, 1], [3, 2], [3, 3], [1, 4], [2, 4]];
      const at = (dx, dy) => bot.blockAt(origin.offset(dx, dy, 0));
      if (![0, 1, 2, 3].every(dx => at(dx, -1)?.boundingBox === 'block' &&
        [0, 1, 2, 3, 4].every(dy => at(dx, dy)?.name === 'air'))) {
        throw new Error('Need a clear, level span to the southeast to build a portal.');
      }
      // The cornerless frame's sides need a temporary building block under the top row.
      const supportItem = ['cobblestone', 'dirt', 'netherrack'].find(name => inventory(bot)[name] >= 3);
      if (!supportItem) throw new Error('Keep three ordinary building blocks for support.');
      for (const [dx, dy] of occupied.slice(0, 8)) await place('obsidian', at(dx, dy - 1), faces.up);
      for (let dy = 1; dy <= 3; dy++) await place(supportItem, at(1, dy - 1), faces.up);
      await place('obsidian', at(1, 3), faces.up);
      await place('obsidian', at(1, 4), faces.east);
      for (let dy = 3; dy >= 1; dy--) {
        const block = await reach(at(1, dy));
        await bot.dig(block);
      }
      await equip('flint_and_steel');
      await bot.activateBlock(await reach(at(1, 0)));
      return 'Built and lit a Nether portal.';
    }
    case 'chat':
      context.chat(action.channel, action.text);
      return 'Sent a message.';
    default:
      throw new Error('Unknown action: ' + String(type).slice(0, 50));
  }
}

function weaponRank(name) {
  return ['wooden', 'golden', 'stone', 'iron', 'diamond', 'netherite'].indexOf(name.split('_')[0]) * 2
    + Number(name.endsWith('_sword'));
}
