import { setTimeout as delay } from 'node:timers/promises';
import pathfinder from 'mineflayer-pathfinder';
import vec3 from 'vec3';
import { surface } from './swimming.mjs';

const { Vec3 } = vec3;
const { GoalBlock, GoalLookAtBlock, GoalNear, GoalNearXZ, GoalGetToBlock } = pathfinder.goals;
const faces = {
  up: new Vec3(0, 1, 0), down: new Vec3(0, -1, 0),
  east: new Vec3(1, 0, 0), west: new Vec3(-1, 0, 0),
  north: new Vec3(0, 0, -1), south: new Vec3(0, 0, 1),
};

export const actionGuide = [
  'Each step is a JSON object with an action and the applicable fields below. Use exact Minecraft item/block names without the namespace.',
  'explore — optional direction in degrees, 0 east and 90 south, or leave blank for a new direction',
  'move — x, z, and optionally y (aim near a location, within 64 blocks per action)',
  'find — item (block name), reports nearby locations',
  'mine — item (block name), or precise x, y, z (moves to it and uses the best tool on hand)',
  'craft — item, optional count (number of recipe executions, up to 8); uses a nearby crafting table when needed',
  'place — item, x, y, z for the supporting block, face (up/down/east/west/north/south); omit coordinates to place nearby',
  'smelt — item, fuel, optional count (up to 4), using a nearby furnace',
  'equip — item, optional slot (hand, off-hand, head, torso, legs, feet)',
  'eat — optionally item; defaults to available food',
  'attack — entity ID from nearby entities (players require active PvP)',
  'collect — entity ID of a dropped item, or omit to collect nearest; verifies pickup',
  'drop — item and optional count (default 1), tosses into the world where anyone nearby can collect it',
  'surface — swim up to breathe when underwater',
  'use — optional item and optional x,y,z (right-click item or use it on block)',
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
    .filter(entity => entity !== bot.entity && entity.position && entity.position.distanceTo(bot.entity.position) <= 40
      && !['experience_orb', 'text_display'].includes(entity.name))
    .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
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
  return recipe.delta.every(({ id, metadata, count }) => count >= 0 || bot.inventory.count(id, metadata) >= -count * amount);
}

async function collectDrop(bot, entity, walk, signal) {
  const item = entity.getDroppedItem?.();
  const ownId = bot.entity.id;
  let collector;
  let walking = false;
  const onPickup = (player, collected) => {
    if (collected.id !== entity.id) return;
    collector = player.id;
    if (walking) bot.pathfinder.setGoal(null);
  };
  bot.on('playerCollect', onPickup);
  try {
    if (bot.entity.position.distanceTo(entity.position) > 0.8) {
      walking = true;
      try {
        const { x, y, z } = entity.position;
        await walk(new GoalBlock(Math.floor(x), Math.floor(y), Math.floor(z)));
      } catch (error) {
        if (collector === undefined) throw error;
      } finally {
        walking = false;
      }
    }
    // Minecraft starts some drops with a pickup delay. Wait for the server's collection packet.
    const deadline = performance.now() + 2500;
    while (collector === undefined && performance.now() < deadline) await delay(50, undefined, { signal });
    signal.throwIfAborted();
    if (collector === ownId) return item ? 'Picked up ' + item.name + '.' : 'Picked up the dropped item.';
    if (collector !== undefined) throw new Error('Another player picked up that item.');
    throw new Error('Reached the item, but Minecraft did not confirm pickup.');
  } finally {
    bot.off('playerCollect', onPickup);
  }
}

export function stopControls(bot) {
  bot.pathfinder?.setGoal(null);
  bot.clearControlStates?.();
  bot.stopDigging?.();
  if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
  bot.deactivateItem?.();
}

export async function executeAction(bot, action, context, signal) {
  const { action: type, item } = action;
  const { x, y, z } = bot.entity.position;
  const walk = async goal => {
    signal.throwIfAborted();
    await bot.pathfinder.goto(goal);
    signal.throwIfAborted();
  };
  const reach = async block => {
    if (!block) throw new Error('No matching block nearby.');
    if (block.position.distanceTo(bot.entity.position.offset(0, 1.62, 0)) > 4 || !bot.canSeeBlock(block)) {
      await walk(new GoalLookAtBlock(block.position, bot.world));
    }
    signal.throwIfAborted();
    return bot.blockAt(block.position);
  };
  const equip = async (name, slot = 'hand') => {
    signal.throwIfAborted();
    await bot.equip(itemInInventory(bot, name), slot);
    signal.throwIfAborted();
  };
  const place = async (name, reference, face) => {
    const block = await reach(reference);
    await equip(name);
    await bot.placeBlock(block, face);
    signal.throwIfAborted();
  };
  const selectEntity = id => nearbyEntities(bot).find(entity => entity.id === id);
  signal.throwIfAborted();

  switch (type) {
    case 'wait':
      await delay(750, undefined, { signal });
      return 'Waited.';
    case 'explore': {
      let target;
      if (Number.isFinite(action.direction)) {
        const angle = action.direction * Math.PI / 180;
        const distance = 10 + Math.random() * 8;
        target = { x: Math.floor(x + Math.cos(angle) * distance), z: Math.floor(z + Math.sin(angle) * distance) };
      } else {
        target = context.exploreTarget(bot.entity.position, bot.game.dimension);
      }
      await walk(new GoalNearXZ(target.x, target.z, 3));
      return 'Explored toward x ' + target.x + ', z ' + target.z + '.';
    }
    case 'move': {
      const pos = coordinates(bot, { ...action, y: action.y ?? y });
      await walk(action.y === undefined ? new GoalNearXZ(pos.x, pos.z, 1) : new GoalNear(pos.x, pos.y, pos.z, 1));
      return 'Reached ' + pos.toString() + '.';
    }
    case 'find': {
      const id = bot.registry.blocksByName[item]?.id;
      if (!Number.isInteger(id)) throw new Error('Unknown block.');
      const blocks = bot.findBlocks({ matching: id, maxDistance: 32, count: 6 });
      return blocks.length ? item + ' at ' + blocks.map(pos => pos.toString()).join(', ') : 'No ' + item + ' within 32 blocks.';
    }
    case 'mine': {
      const target = action.x !== undefined ? bot.blockAt(coordinates(bot, action)) : namedBlock(bot, item);
      const block = await reach(target);
      if (!block || !bot.canDigBlock(block)) throw new Error('Cannot mine that block.');
      const tool = bot.pathfinder.bestHarvestTool(block);
      if (tool) await equip(tool.name);
      if (!block.canHarvest(bot.heldItem?.type)) throw new Error('That block needs a better tool.');
      await bot.dig(block);
      const drop = nearbyEntities(bot).find(entity => entity.name === 'item' && entity.position.distanceTo(block.position) < 2);
      if (drop && drop.position.distanceTo(bot.entity.position) > 1.25) {
        await walk(new GoalNear(drop.position.x, drop.position.y, drop.position.z, 1));
      }
      return 'Mined ' + block.name + '.';
    }
    case 'craft': {
      const id = bot.registry.itemsByName[item]?.id;
      if (!Number.isInteger(id)) throw new Error('Unknown recipe item.');
      const amount = count(action.count, 8);
      const recipes = bot.recipesAll(id, null, true);
      const available = recipes.filter(recipe => canCraft(bot, recipe, amount));
      const recipe = available.find(recipe => !recipe.requiresTable) ?? available[0];
      if (!recipes.length) throw new Error('No crafting recipe for ' + item + '.');
      if (!recipe) throw new Error('Missing ingredients for ' + amount + ' craft(s) of ' + item + '.');
      const nearbyTable = recipe.requiresTable ? namedBlock(bot, 'crafting_table', 12) : null;
      if (recipe.requiresTable && !nearbyTable) throw new Error('A crafting table is needed for ' + item + '.');
      const table = nearbyTable ? await reach(nearbyTable) : null;
      if (recipe.requiresTable && table?.name !== 'crafting_table') throw new Error('The crafting table is no longer available.');
      if (!canCraft(bot, recipe, amount)) throw new Error('Ingredients changed before crafting ' + item + '.');
      signal.throwIfAborted();
      await bot.craft(recipe, amount, table);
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
        signal.throwIfAborted();
        const available = furnace.outputItem();
        if (available) {
          const taken = await furnace.takeOutput();
          return 'Collected ' + taken.name + ' from the furnace.';
        }
        if (!furnace.inputItem()) {
          const input = itemInInventory(bot, item);
          await furnace.putInput(input.type, null, Math.min(input.count, count(action.count, 4)));
        }
        signal.throwIfAborted();
        if (!furnace.fuelItem() && furnace.fuel <= 0) {
          const fuel = itemInInventory(bot, action.fuel);
          await furnace.putFuel(fuel.type, null, Math.min(fuel.count, count(action.count, 4)));
        }
        while (!furnace.outputItem()) await delay(350, undefined, { signal });
        const result = await furnace.takeOutput();
        return 'Smelted ' + result.name + '.';
      } finally {
        if (bot.currentWindow) furnace.close();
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
      const entity = selectEntity(action.entity);
      if (!entity || !['player', 'mob', 'animal', 'hostile'].includes(entity.type)) throw new Error('That target is unavailable.');
      if (entity.type === 'player' && !context.canAttack(entity.username)) throw new Error('PvP is unavailable for that player.');
      if (entity.position.distanceTo(bot.entity.position) > 3) {
        await walk(new GoalNear(entity.position.x, entity.position.y, entity.position.z, 2));
      }
      if (!selectEntity(action.entity) || entity.position.distanceTo(bot.entity.position) > 4) throw new Error('The target moved out of range.');
      if (entity.type === 'player' && !context.canAttack(entity.username)) throw new Error('PvP is unavailable for that player.');
      const weapon = bot.inventory.items().filter(stack => /_(sword|axe)$/.test(stack.name)).sort((a, b) =>
        weaponRank(b.name) - weaponRank(a.name))[0];
      if (weapon && bot.heldItem?.name !== weapon.name) await equip(weapon.name);
      await bot.lookAt(entity.position.offset(0, Math.min(entity.height || 1, 1.5), 0));
      signal.throwIfAborted();
      bot.attack(entity);
      await delay(650, undefined, { signal });
      return 'Attacked ' + (entity.username || entity.name) + '.';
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
      return surface(bot, signal);
    case 'use': {
      const block = action.x === undefined ? null : await reach(bot.blockAt(coordinates(bot, action)));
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
