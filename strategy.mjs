import { flowers } from './flowers.mjs';

const flowerItems = new Set(flowers);
const log = /(?:_log|_stem)$/;
const planks = /_planks$/;
const foodMobs = new Set(['pig', 'cow', 'chicken', 'sheep', 'rabbit', 'cod', 'salmon']);
const woodRecipes = { oak: 'oak', birch: 'birch', spruce: 'spruce', jungle: 'jungle',
  acacia: 'acacia', dark_oak: 'dark_oak', mangrove: 'mangrove', cherry: 'cherry',
  pale_oak: 'pale_oak', crimson: 'crimson', warped: 'warped' };

const choose = (action, item, options = {}) => ({ action, ...(item ? { item } : {}), ...options });

export function survivalDecision(bot, observation, recent, attempt) {
  const { items, nearby, pendingGoals, chatChannels, dimension, food, pvp } = observation;
  const last = recent.at(-1);
  const has = name => Boolean(items[name]);
  const visible = name => observation.blocks.some(block => block.name === name);
  const stack = pattern => Object.keys(items).find(key => pattern.test(key));
  const itemCount = pattern => Object.entries(items).reduce((sum, [name, amount]) => sum + (pattern.test(name) ? amount : 0), 0);
  const attack = entity => choose('attack', undefined, { entity: entity.id });
  const collect = entity => choose('collect', undefined, { entity: entity.id });
  const craft = key => choose('craft', key);
  const mine = name => choose('mine', name);
  const explore = () => choose('explore');
  const chooseFresh = (action, key) => {
    if (last?.action === action && last.item === key && !last.success) return explore();
    return choose(action, key);
  };

  if (chatChannels.length && (attempt === 1 || attempt % 55 === 0)) {
    return choose('chat', undefined, {
      channel: chatChannels.includes('team') ? 'team' : 'all',
      text: pendingGoals.length ? 'I’m working toward ' + pendingGoals.map(goal => ({
        nether: 'the Nether', end: 'the End', trident: 'a trident',
        diamond: 'a diamond', bread: 'eating bread', enemy_kill: 'defeating a rival',
        craft_iron_sword: 'crafting an iron sword', equip_gold_boots: 'equipping golden boots',
        die_to_iron_golem: 'dying to an iron golem',
        give_flower: 'giving a rival a flower',
      })[goal]).join(', ') + '.' : 'I completed the selected goals.',
    });
  }
  if (pendingGoals.includes('bread') && food < 20 && has('bread')) return chooseFresh('eat', 'bread');
  const swordGoal = pendingGoals.includes('craft_iron_sword');
  const bootsGoal = pendingGoals.includes('equip_gold_boots');
  if (bootsGoal && has('golden_boots')) return choose('equip', 'golden_boots', { slot: 'feet' });
  if (pendingGoals.length === 1 && pendingGoals.includes('die_to_iron_golem')) {
    const golem = nearby.find(entity => entity.name === 'iron_golem');
    return golem ? attack(golem) : explore();
  }
  if (food < 16 && Object.keys(items).some(name => bot.registry.foodsByName[name] && !['rotten_flesh', 'spider_eye', 'pufferfish', 'poisonous_potato'].includes(name))) {
    return chooseFresh('eat', undefined);
  }
  if (last?.action === 'attack') {
    const drop = nearby.find(entity => entity.name === 'item' && entity.distance <= 6);
    if (drop) return collect(drop);
  }
  const hungry = food < 11 && nearby.find(entity => foodMobs.has(entity.name) && entity.distance < 15);
  if (hungry) return attack(hungry);
  if (last?.action === 'attack' && !last.success) return explore();

  if (pendingGoals.includes('give_flower')) {
    const justDropped = recent.slice(-3).some(step => step.action === 'drop' && flowerItems.has(step.item) && step.success);
    if (!justDropped) {
      const drop = nearby.find(entity => flowerItems.has(entity.item));
      if (drop && (last?.action !== 'collect' || last.success)) return collect(drop);
      const held = Object.keys(items).find(name => flowerItems.has(name));
      const rival = nearby.find(entity => entity.type === 'player' && entity.player && entity.player !== 'Spectator' &&
        !observation.teammates.includes(entity.player));
      if (held && rival?.distance <= 3) return choose('drop', held);
      if (held && rival) {
        const [x, y, z] = rival.position;
        return choose('move', undefined, { x, y, z });
      }
      const flower = observation.blocks.find(block => flowerItems.has(block.name));
      if (!held && flower) {
        const [x, y, z] = flower.position;
        return choose('mine', flower.name, { x, y, z });
      }
    }
    if (pendingGoals.length === 1) return justDropped ? choose('wait') : explore();
  }

  const opponent = nearby.find(entity => entity.type === 'player' && entity.player !== 'Spectator' &&
    !observation.teammates.includes(entity.player) && entity.distance <= 8);
  if (opponent && pvp.status === 'grace' && pvp.remainingSeconds <= 20 && attempt % 3 === 0) {
    const weapon = stack(/_sword$/) ?? stack(/_axe$/);
    if (weapon && bot.heldItem?.name !== weapon) return chooseFresh('equip', weapon);
    if (!weapon && has('stick') && itemCount(planks) >= 2 && visible('crafting_table')) return chooseFresh('craft', 'wooden_sword');
  }
  if (opponent && pvp.status === 'active' && observation.health >= 14 &&
    (pendingGoals.includes('enemy_kill') || attempt % 5 === 0)) {
    if (stack(/_sword$/)) return attack(opponent);
    if (pendingGoals.includes('enemy_kill') && has('stick') && itemCount(planks) >= 2 && visible('crafting_table')) {
      return chooseFresh('craft', 'wooden_sword');
    }
  }

  const netherGoal = pendingGoals.includes('nether') || pendingGoals.includes('end');
  if (dimension === 'overworld' && netherGoal && visible('nether_portal') && (!has('blaze_rod') || pendingGoals.includes('nether'))) {
    return chooseFresh('enter_portal', 'nether_portal');
  }
  if (pendingGoals.includes('end') && visible('end_portal')) return chooseFresh('enter_portal', 'end_portal');

  if (pendingGoals.includes('bread') && !has('bread')) {
    if ((items.wheat ?? 0) >= 3) {
      if (visible('crafting_table')) return chooseFresh('craft', 'bread');
      if (has('crafting_table')) return chooseFresh('place', 'crafting_table');
      if (itemCount(planks) >= 4) return craft('crafting_table');
    }
    if (has('hay_block')) return chooseFresh('craft', 'wheat');
    if (visible('hay_block')) return chooseFresh('mine', 'hay_block');
    const crop = observation.blocks.find(block => block.name === 'wheat' && Number(block.properties?.age) === 7);
    if (crop) {
      const [x, y, z] = crop.position;
      return choose('mine', 'wheat', { x, y, z });
    }
  }

  const logStock = stack(log);
  const wood = stack(planks);
  const pick = stack(/_pickaxe$/);
  const swordReady = swordGoal && (items.iron_ingot ?? 0) >= 2;
  const bootsReady = bootsGoal && (items.gold_ingot ?? 0) >= 4;
  const needsGoldPick = bootsGoal && (items.gold_ingot ?? 0) + (items.raw_gold ?? 0) < 4 &&
    !stack(/^(iron|diamond|netherite)_pickaxe$/);
  const ironPickReady = needsGoldPick && (items.iron_ingot ?? 0) >= 3;
  const needsStonePick = (swordGoal || needsGoldPick) && pick === 'wooden_pickaxe';
  const table = visible('crafting_table');
  if (table) {
    if (swordReady && has('stick')) return chooseFresh('craft', 'iron_sword');
    if (bootsReady) return chooseFresh('craft', 'golden_boots');
    if (ironPickReady && (items.stick ?? 0) >= 2) return chooseFresh('craft', 'iron_pickaxe');
    if (needsStonePick && (items.cobblestone ?? 0) >= 3 && (items.stick ?? 0) >= 2) return chooseFresh('craft', 'stone_pickaxe');
  }
  const needsSticks = (swordReady && !has('stick')) || ((ironPickReady || needsStonePick) && (items.stick ?? 0) < 2);
  if (needsSticks && itemCount(planks) >= 2) return craft('stick');
  const needsTable = (swordReady || bootsReady || ironPickReady || needsStonePick) && !table;
  if (!pick || needsTable || needsSticks || attempt % 11 === 0 && !wood && !logStock) {
    if (!wood && logStock) {
      const base = logStock.replace(/^stripped_/, '').replace(log, '');
      if (woodRecipes[base]) return chooseFresh('craft', woodRecipes[base] + '_planks');
    }
    if (!wood && !logStock) {
      const tree = observation.blocks.find(block => log.test(block.name));
      return tree ? chooseFresh('mine', tree.name) : explore();
    }
    if (!has('crafting_table') && !visible('crafting_table') && itemCount(planks) >= 4) return craft('crafting_table');
    if (has('crafting_table') && !visible('crafting_table')) return chooseFresh('place', 'crafting_table');
    if (!has('stick') && itemCount(planks) >= 2) return craft('stick');
    if (!pick && itemCount(planks) >= 3 && (items.stick ?? 0) >= 2 && visible('crafting_table')) return chooseFresh('craft', 'wooden_pickaxe');
    if (logStock && itemCount(planks) < 3) {
      const base = logStock.replace(/^stripped_/, '').replace(log, '');
      if (woodRecipes[base]) return chooseFresh('craft', woodRecipes[base] + '_planks');
    }
    const tree = observation.blocks.find(block => log.test(block.name));
    if (tree) return chooseFresh('mine', tree.name);
  }

  if (pick && dimension === 'overworld' && (swordGoal || bootsGoal)) {
    if (needsStonePick && visible('stone')) return chooseFresh('mine', 'stone');
    const needsIron = (swordGoal && !swordReady) || (needsGoldPick && !ironPickReady);
    const metal = needsIron ? 'iron' : bootsGoal && !bootsReady && !needsGoldPick ? 'gold' : null;
    if (metal) {
      const raw = 'raw_' + metal;
      const ore = observation.blocks.find(block => block.name === metal + '_ore' || block.name === 'deepslate_' + metal + '_ore');
      if (!has(raw) && ore && !needsStonePick) return chooseFresh('mine', ore.name);
      if (has(raw)) {
        const fuel = ['coal', 'charcoal', wood].find(name => name && has(name));
        if (visible('furnace') && fuel) return choose('smelt', raw, { fuel });
        if (has('furnace') && !visible('furnace')) return chooseFresh('place', 'furnace');
        if (table && (items.cobblestone ?? 0) >= 8 && !visible('furnace')) return chooseFresh('craft', 'furnace');
        if ((items.cobblestone ?? 0) < 8 && visible('stone') && !visible('furnace')) return chooseFresh('mine', 'stone');
        const coal = observation.blocks.find(block => /^(deepslate_)?coal_ore$/.test(block.name));
        if (!fuel && coal) return chooseFresh('mine', coal.name);
      }
    }
  }

  if (dimension === 'the_nether' && pendingGoals.includes('end')) {
    const target = nearby.find(entity => entity.name === 'blaze' || entity.name === 'enderman' && !has('ender_pearl'));
    if (target) return attack(target);
    if ((items.blaze_rod ?? 0) >= 6 && visible('nether_portal')) return chooseFresh('enter_portal', 'nether_portal');
  }
  if (pendingGoals.includes('trident')) {
    const drowned = nearby.find(entity => entity.name === 'drowned');
    if (drowned) return attack(drowned);
    if (nearby.some(entity => ['cod', 'salmon', 'squid', 'dolphin', 'tropical_fish'].includes(entity.name)) && attempt % 3 === 0) return explore();
  }
  if (pendingGoals.includes('end') && has('blaze_rod')) {
    if (!has('blaze_powder')) return craft('blaze_powder');
    if (has('ender_pearl') && has('blaze_powder')) return craft('ender_eye');
    const enderman = nearby.find(entity => entity.name === 'enderman');
    if (enderman) return attack(enderman);
    const frame = observation.blocks.find(block => block.name === 'end_portal_frame' && block.properties?.eye === false);
    if (frame && has('ender_eye')) {
      const [x, y, z] = frame.position;
      return choose('use', 'ender_eye', { x, y, z });
    }
    if (has('ender_eye') && dimension === 'overworld') {
      const reading = recent.findLast(step => step.action === 'track_eye');
      const heading = reading?.result.match(/Eye heading (\d+)/);
      if (!reading || attempt % 12 === 0) return chooseFresh('track_eye', undefined);
      if (heading) return choose('explore', undefined, { direction: Number(heading[1]) });
    }
  }
  if ((netherGoal || pendingGoals.includes('diamond')) && dimension === 'overworld' && pick) {
    if (netherGoal && has('flint') && has('iron_ingot') && !has('flint_and_steel')) return craft('flint_and_steel');
    if (netherGoal && has('flint_and_steel') && (items.obsidian ?? 0) >= 10 && itemCount(/^(dirt|cobblestone)$/) >= 3) {
      return chooseFresh('build_nether_portal', undefined);
    }
    if (netherGoal && !has('flint') && !has('flint_and_steel') && visible('gravel')) return chooseFresh('mine', 'gravel');
    if (pick === 'wooden_pickaxe' && (items.cobblestone ?? 0) < 3 && visible('stone')) return chooseFresh('mine', 'stone');
    if (pick === 'wooden_pickaxe' && (items.cobblestone ?? 0) >= 3 && (items.stick ?? 0) >= 2 && visible('crafting_table')) return craft('stone_pickaxe');
    const ironOre = observation.blocks.find(block => /^(?:deepslate_)?iron_ore$/.test(block.name));
    if (pick !== 'wooden_pickaxe' && !has('raw_iron') && ironOre) return chooseFresh('mine', ironOre.name);
    if (!has('coal') && visible('coal_ore')) return chooseFresh('mine', 'coal_ore');
    if (has('raw_iron') && has('coal')) {
      if (visible('furnace') && !has('iron_pickaxe')) return choose('smelt', 'raw_iron', { fuel: 'coal', count: 3 });
      if (has('furnace')) return chooseFresh('place', 'furnace');
      if ((items.cobblestone ?? 0) >= 8 && visible('crafting_table')) return craft('furnace');
    }
    if ((items.iron_ingot ?? 0) >= 3 && (items.stick ?? 0) >= 2 && visible('crafting_table') && !has('iron_pickaxe')) return craft('iron_pickaxe');
    const diamondOre = observation.blocks.find(block => /^(?:deepslate_)?diamond_ore$/.test(block.name));
    if ((has('iron_pickaxe') || has('diamond_pickaxe') || has('netherite_pickaxe')) &&
      (pendingGoals.includes('diamond') || !has('diamond_pickaxe')) && diamondOre) return chooseFresh('mine', diamondOre.name);
    if ((items.diamond ?? 0) >= 3 && (items.stick ?? 0) >= 2 && visible('crafting_table')) return craft('diamond_pickaxe');
    if (has('diamond_pickaxe') && (items.obsidian ?? 0) < 10 && visible('obsidian')) return chooseFresh('mine', 'obsidian');
  }
  return explore();
}
