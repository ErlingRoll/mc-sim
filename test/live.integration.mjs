import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { executeAction } from '../actions.mjs';
import { claimCheckpoint } from '../checkpoints.mjs';
import { defaults, readConfig } from '../config.mjs';
import { checkSetup } from '../minecraft.mjs';
import { Run } from '../run.mjs';

async function until(predicate, description, timeout = 15_000) {
  const end = performance.now() + timeout;
  do {
    if (predicate()) return;
    await delay(100);
  } while (performance.now() < end);
  assert.fail('Timed out: ' + description);
}

test('Minecraft completes a furnace batch, exposes cave iron, and reaches shore around a bend', { timeout: 120_000 }, async t => {
  await checkSetup();
  const input = structuredClone(defaults);
  input.teams = [input.teams[0]];
  input.teams[0].agents.pop();
  input.world = { mode: 'seeded', seed: '6040928' };
  input.tickRate = 50;
  const fixture = createServer((request, response) => {
    request.resume();
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: '{"action":"wait"}' } }] }));
  }).listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const stateDir = await mkdtemp(join(tmpdir(), 'mc-sim-furnace-cave-'));
  const run = new Run(readConfig(input, { modelReady: true }), {
    port: Number(process.env.MC_SIM_TEST_PORT || '25579'), stateDir,
    model: { name: 'fictional', url: new URL('http://127.0.0.1:' + fixture.address().port + '/chat/completions') },
  });
  t.after(async () => {
    await run.exclusive(() => run.finish('stopped'));
    await new Promise(resolve => fixture.close(resolve));
  });
  await run.start();
  assert.equal(run.phase, 'running', run.error);
  const [bot] = run.bots.values();
  const act = (action, trace) => executeAction(bot, action, {}, AbortSignal.timeout(24_000), trace);
  const countItem = name => bot.inventory.count(bot.registry.itemsByName[name].id, null);
  const base = bot.entity.position.floored();
  base.y = 181;
  const at = (x, y, z) => base.offset(x, y, z);
  const point = value => value.toArray().join(' ');
  const fill = (first, last, name) => 'fill ' + point(first) + ' ' + point(last) + ' minecraft:' + name;
  const set = (position, name) => 'setblock ' + point(position) + ' minecraft:' + name;
  const teleport = position => 'tp SimAgent1 ' + point(position.offset(0.5, 0, 0.5));
  await run.minecraft.batch([
    'gamerule doMobSpawning false',
    fill(at(-6, -1, -6), at(6, -1, 6), 'stone'),
    teleport(base),
    set(at(0, 0, 2), 'furnace'),
    set(at(0, 0, -2), 'crafting_table'),
    'give SimAgent1 minecraft:raw_iron 2',
    'give SimAgent1 minecraft:coal 1',
    'give SimAgent1 minecraft:stick 1',
    'give SimAgent1 minecraft:stone_pickaxe 1',
  ]);
  await until(() => countItem('raw_iron') === 2 && bot.blockAt(at(0, 0, 2))?.name === 'furnace', 'raw iron and furnace are visible');
  await assert.rejects(act({ action: 'smelt', item: 'raw_iron', fuel: 'coal', count: 3 }), /Need 1 more raw_iron/);
  assert.equal(countItem('raw_iron'), 2);
  assert.equal(await act({ action: 'smelt', item: 'raw_iron', fuel: 'coal', count: 2 }), 'Smelted 2 iron_ingot.');
  await until(() => countItem('iron_ingot') === 2, 'both ingots are in the inventory');
  assert.equal(await act({ action: 'craft', item: 'iron_sword' }), 'Crafted 1 iron_sword.');

  const wall = at(1, 1, 0);
  const ore = at(2, 1, 0);
  await run.minecraft.batch([teleport(base), set(wall, 'stone'), set(ore, 'iron_ore')]);
  await until(() => bot.blockAt(wall)?.name === 'stone' && bot.blockAt(ore)?.name === 'iron_ore', 'ore and its cover are visible to the world client');
  const exposure = {};
  assert.equal(await act({ action: 'mine', ...ore }, exposure), 'Mined iron_ore.');
  assert.deepEqual(exposure.exposure.cover, wall.toArray());
  await until(() => countItem('raw_iron') === 1, 'the exposed raw iron is collected');

  await run.setTickRate(20);
  const pool = at(0, 12, 0);
  const poolAt = (dx, dy, dz) => pool.offset(dx, dy, dz);
  const water = [[0, 0], [1, 0], [2, 0], [2, 1], [2, 2]];
  await run.minecraft.batch([
    fill(poolAt(-1, -1, -1), poolAt(3, -1, 4), 'stone'),
    fill(poolAt(-1, 0, -1), poolAt(3, 1, 4), 'stone'),
    ...water.flatMap(([dx, dz], index) => [
      set(poolAt(dx, 0, dz), index === 0 ? 'water' : 'air'), set(poolAt(dx, 1, dz), 'air'),
    ]),
    set(poolAt(2, 1, 3), 'air'),
    teleport(pool),
  ]);
  await until(() => bot.entity.isInWater && bot.blockAt(poolAt(2, 0, 2))?.name === 'water' &&
    bot.blockAt(poolAt(2, 1, 3))?.name === 'air', 'flowing water has reached the bend and the ledge is clear');
  const escape = {};
  assert.equal(await act({ action: 'surface' }, escape), 'Surfaced and recovered air.', JSON.stringify(escape));
  assert.equal(bot.entity.isInWater, false);
  assert.deepEqual(bot.entity.position.floored().toArray(), poolAt(2, 1, 3).toArray());
  assert.deepEqual(escape.recovery.shore, poolAt(2, 1, 3).toArray());
});

test('the ten additional goals are awarded for their Minecraft actions', { timeout: 150_000 }, async t => {
  const input = structuredClone(defaults);
  input.goals = ['obtain_log', 'craft_crafting_table', 'defeat_zombie', 'craft_campfire', 'equip_shield',
    'fill_water_bucket', 'obtain_emerald', 'equip_iron_armor', 'obtain_blaze_rod', 'craft_eye_of_ender'];
  input.teams = [input.teams[0]];
  input.teams[0].agents.pop();
  input.world = { mode: 'seeded', seed: '6040928' };
  const fixture = createServer((request, response) => {
    request.resume();
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: '{"action":"wait"}' } }] }));
  }).listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const stateDir = await mkdtemp(join(tmpdir(), 'mc-sim-twenty-goals-'));
  const run = new Run(readConfig(input, { modelReady: true }), {
    port: Number(process.env.MC_SIM_TEST_PORT || '25579'), stateDir,
    model: { name: 'fictional', url: new URL('http://127.0.0.1:' + fixture.address().port + '/chat/completions') },
  });
  t.after(async () => {
    await run.exclusive(() => run.finish('stopped'));
    await new Promise(resolve => fixture.close(resolve));
  });
  await run.start();
  assert.equal(run.phase, 'running', run.error);
  const [cedar] = [...run.bots.values()];
  const progress = run.teams[0].progress;
  const act = action => executeAction(cedar, action, {}, AbortSignal.timeout(16_000));
  const has = name => cedar.inventory.items().some(item => item.name === name);
  const position = point => [point.x, point.y, point.z].join(' ');
  await run.minecraft.batch([
    'gamerule doMobSpawning false',
    'gamerule doDaylightCycle false',
    'time set midnight',
    'execute at SimAgent1 run fill ~-6 180 ~-6 ~6 180 ~6 minecraft:stone',
    'execute at SimAgent1 run tp SimAgent1 ~ 181 ~',
    'execute at SimAgent1 run setblock ~ ~ ~2 minecraft:crafting_table',
    ...Object.entries({
      oak_planks: 4, crafting_table: 1, campfire: 1, ender_eye: 1, water_bucket: 1, bucket: 1,
      shield: 1, iron_helmet: 1, iron_chestplate: 1, iron_leggings: 1, iron_boots: 1,
      stick: 3, coal: 1, blaze_powder: 1, ender_pearl: 1, iron_sword: 1,
    }).map(([item, count]) => 'give SimAgent1 minecraft:' + item + ' ' + count),
  ]);
  await until(() => cedar.entity.position.y === 181 && has('ender_pearl'), 'arena and starting items');
  assert.deepEqual(progress, {});
  const arena = cedar.entity.position.floored().offset(0.5, 0, 0.5);

  await run.minecraft.batch(['give SimAgent1 minecraft:birch_wood 3', 'give SimAgent1 minecraft:emerald',
    'give SimAgent1 minecraft:blaze_rod']);
  await until(() => progress.obtain_log && progress.obtain_emerald && progress.obtain_blaze_rod, 'resource goals');
  for (const [item, goal] of [['crafting_table', 'craft_crafting_table'], ['campfire', 'craft_campfire'], ['ender_eye', 'craft_eye_of_ender']]) {
    assert.equal(progress[goal], undefined);
    await act({ action: 'craft', item });
    await until(() => progress[goal], goal);
  }

  await act({ action: 'equip', item: 'shield', slot: 'hand' });
  assert.equal(progress.equip_shield, undefined);
  await act({ action: 'equip', item: 'shield', slot: 'off-hand' });
  await until(() => progress.equip_shield, 'shield equipped in the off hand');
  for (const [item, slot] of [
    ['iron_helmet', 'head'], ['iron_chestplate', 'torso'], ['iron_leggings', 'legs'], ['iron_boots', 'feet'],
  ]) {
    assert.equal(progress.equip_iron_armor, undefined);
    await act({ action: 'equip', item, slot });
  }
  await until(() => progress.equip_iron_armor, 'all four iron armor pieces equipped');

  const water = arena.floored().offset(2, -1, 0);
  await run.minecraft.batch(['setblock ' + position(water) + ' minecraft:water',
    'tp SimAgent1 ' + position(arena.offset(1, 0, 0))]);
  await until(() => cedar.blockAt(water)?.name === 'water', 'water source is present');
  await act({ action: 'use', item: 'bucket', x: water.x, y: water.y, z: water.z });
  await until(() => progress.fill_water_bucket, 'filled the water bucket');

  const defeat = async name => {
    await run.minecraft.batch(['summon minecraft:' + name + ' ' + position(arena.offset(0, 0, -2)) + ' {NoAI:1b,Health:1.0f}']);
    let target;
    await until(() => target = Object.values(cedar.entities).find(entity => entity.name === name), name + ' appeared');
    await act({ action: 'attack', entity: target.id });
    await until(() => !cedar.entities[target.id], name + ' removed after the attack');
  };
  await defeat('husk');
  assert.equal(progress.defeat_zombie, undefined);
  await defeat('zombie');
  await until(() => progress.defeat_zombie, 'defeated a zombie');
  assert.deepEqual(Object.keys(progress).sort(), [...input.goals].sort());
  assert.ok(Object.values(progress).every(hit => hit.agent === 'Cedar'));
});

test('Minecraft confirms sword crafting, boots in the feet slot, and fatal iron golem damage', { timeout: 120_000 }, async t => {
  const input = structuredClone(defaults);
  input.goals = ['craft_iron_sword', 'equip_gold_boots', 'die_to_iron_golem'];
  input.teams = [input.teams[0]];
  input.world = { mode: 'seeded', seed: '6040928' };
  const fixture = createServer((request, response) => {
    request.resume();
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: '{"action":"wait"}' } }] }));
  }).listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const stateDir = await mkdtemp(join(tmpdir(), 'mc-sim-medium-goals-'));
  const run = new Run(readConfig(input, { modelReady: true }), {
    port: Number(process.env.MC_SIM_TEST_PORT || '25579'), stateDir,
    model: { name: 'fictional', url: new URL('http://127.0.0.1:' + fixture.address().port + '/chat/completions') },
  });
  t.after(async () => {
    await run.exclusive(() => run.finish('stopped'));
    await new Promise(resolve => fixture.close(resolve));
  });
  await run.start();
  assert.equal(run.phase, 'running', run.error);
  const [cedar, ember] = [...run.bots.values()];
  const progress = run.teams[0].progress;
  const has = (bot, name) => bot.inventory.items().some(item => item.name === name);
  const act = (bot, action) => executeAction(bot, action, {}, AbortSignal.timeout(12_000));
  await run.minecraft.batch([
    'gamerule doMobSpawning false',
    'execute at SimAgent1 run fill ~-8 180 ~-8 ~8 180 ~8 minecraft:stone',
    'execute at SimAgent1 run tp SimAgent1 ~ 181 ~',
    'execute at SimAgent1 run tp SimAgent2 ~-5 ~ ~',
    'execute at SimAgent1 run setblock ~1 ~ ~ minecraft:crafting_table',
    'give SimAgent1 minecraft:iron_sword',
    'give SimAgent1 minecraft:iron_ingot 2',
    'give SimAgent1 minecraft:stick',
    'give SimAgent2 minecraft:golden_boots',
  ]);
  await until(() => has(cedar, 'iron_sword') && has(cedar, 'iron_ingot') && has(cedar, 'stick') &&
    has(ember, 'golden_boots') && cedar.entity.position.y === 181, 'items delivered to the arena');
  await act(ember, { action: 'equip', item: 'golden_boots', slot: 'hand' });
  assert.deepEqual(progress, {});
  await act(cedar, { action: 'craft', item: 'iron_sword' });
  await until(() => progress.craft_iron_sword, 'crafted sword goal');
  assert.equal(progress.craft_iron_sword.agent, 'Cedar');
  await act(ember, { action: 'equip', item: 'golden_boots', slot: 'feet' });
  await until(() => progress.equip_gold_boots, 'equipped boots goal');
  assert.equal(progress.equip_gold_boots.agent, 'Ember');

  const arena = cedar.entity.position.floored().offset(0.5, 0, 0.5);
  const golemPosition = arena.offset(0, 0, 2);
  const coordinates = pos => [pos.x, pos.y, pos.z].join(' ');
  const golemSelector = '@e[type=minecraft:iron_golem,tag=fixture_golem,limit=1]';
  await run.minecraft.batch([
    'summon minecraft:iron_golem ' + coordinates(golemPosition) + ' {NoAI:1b,Tags:["fixture_golem"]}',
    'damage SimAgent1 1 minecraft:mob_attack by ' + golemSelector,
  ]);
  await until(() => cedar.health < 20, 'nonfatal golem hit');
  assert.equal(progress.die_to_iron_golem, undefined);
  const unrelatedDeath = once(cedar, 'death', { signal: AbortSignal.timeout(8000) });
  await run.minecraft.batch(['kill SimAgent1']);
  await unrelatedDeath;
  await until(() => cedar.isAlive && cedar.health > 0, 'respawn after a different cause of death');
  assert.equal(progress.die_to_iron_golem, undefined);

  await run.minecraft.batch([
    'tp SimAgent1 ' + coordinates(arena),
    'data merge entity ' + golemSelector + ' {NoAI:0b}',
    'attribute ' + golemSelector + ' minecraft:attack_damage base set 40',
  ]);
  let golem;
  await until(() => cedar.entity.position.distanceTo(arena) < 0.5 &&
    (golem = Object.values(cedar.entities).find(entity => entity.name === 'iron_golem' && entity.position.distanceTo(cedar.entity.position) < 3)),
  'golem is in range of the respawned agent');
  cedar.attack(golem);
  await until(() => progress.die_to_iron_golem, 'death from an actual golem attack');
  assert.equal(progress.die_to_iron_golem.agent, 'Cedar');
});

test('fresh flowers picked up by rivals score repeatedly with a private team cooldown', { timeout: 150_000 }, async t => {
  const input = structuredClone(defaults);
  input.goals = ['give_flower'];
  input.chat = { team: false, all: false };
  input.teams[1].agents.pop();
  input.world = { mode: 'seeded', seed: '6040928' };
  const observations = new Map();
  const fixture = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks));
    const state = JSON.parse(messages.at(-1).content);
    observations.set(state.name, state);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: '{"action":"wait"}' } }] }));
  }).listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const stateDir = await mkdtemp(join(tmpdir(), 'mc-sim-flowers-test-'));
  const options = {
    port: Number(process.env.MC_SIM_TEST_PORT || '25579'), stateDir,
    model: { name: 'fictional', url: new URL('http://127.0.0.1:' + fixture.address().port + '/chat/completions') },
  };
  const run = new Run(readConfig(input, { modelReady: true }), options);
  let activeRun = run;
  t.after(async () => {
    await activeRun.exclusive(() => activeRun.finish('stopped'));
    await new Promise(resolve => fixture.close(resolve));
  });
  await run.start();
  assert.equal(run.phase, 'running', run.error);
  let [cedar, ember, brook] = [...run.bots.values()];
  const [amber, blue] = run.teams;
  const everyoneSees = (...completed) => ['Cedar', 'Ember', 'Brook'].every(name =>
    completed.every((goals, index) =>
      observations.get(name)?.scoreboard?.teams[index]?.completedGoals.join(',') === goals.join(',')));
  await until(() => everyoneSees([], []), 'every agent sees both teams on the public scoreboard');
  for (const state of observations.values()) {
    assert.deepEqual(state.chatChannels, []);
    assert.deepEqual(state.flowerCooldown, { remainingSeconds: 0 });
    assert.deepEqual(state.scoreboard.goalDetails.give_flower, { label: 'Give a flower to a rival', points: 4, difficulty: 'Easy' });
  }
  const center = cedar.entity.position.floored().offset(0.5, 0, 0.5);
  center.y = 181;
  const position = p => [p.x, p.y, p.z].join(' ');
  const tp = (bot, p) => 'tp ' + bot.username + ' ' + position(p);
  const away = center.offset(4, 0, 4);
  const other = center.offset(-4, 0, 4);
  await run.minecraft.batch([
    'gamerule doMobSpawning false',
    'execute at SimAgent1 run fill ~-6 180 ~-6 ~6 180 ~6 minecraft:stone',
    tp(cedar, center), tp(ember, other), tp(brook, away),
    'give SimAgent1 minecraft:dandelion 3', 'give SimAgent1 minecraft:peony[minecraft:custom_data={fixture:"preserved"}]',
  ]);
  const items = (bot, name) => bot.inventory.items().filter(item => item.name === name).reduce((sum, item) => sum + item.count, 0);
  await until(() => items(cedar, 'dandelion') === 3 && cedar.entity.position.distanceTo(center) < 0.4, 'flower inventory and arena');
  const throwFlower = async (bot, name) => {
    const previous = new Set(Object.keys(cedar.entities));
    await bot.look(0, 0, true);
    await bot.toss(bot.registry.itemsByName[name].id, null, 1);
    let drop;
    await until(() => drop = Object.values(cedar.entities).find(entity => !previous.has(String(entity.id)) &&
      entity.name === 'item' && entity.getDroppedItem?.()?.name === name), 'new ' + name + ' drop');
    // Let the toss land before teleporting the recipient to the item.
    await delay(1100);
    return drop;
  };
  const pick = async (bot, drop, name) => {
    const before = items(bot, name);
    await activeRun.minecraft.batch([tp(bot, drop.position)]);
    await until(() => items(bot, name) > before, bot.username + ' picked up ' + name);
    await delay(150);
  };

  const first = await throwFlower(cedar, 'dandelion');
  await run.minecraft.batch(['summon minecraft:item ' + position(first.position) + ' {Item:{id:"minecraft:dandelion",count:1}}']);
  let unrelated;
  const findUnrelated = () => Object.values(cedar.entities).find(entity => entity.id !== first.id &&
    entity.name === 'item' && entity.getDroppedItem?.()?.name === 'dandelion');
  await until(() => unrelated = findUnrelated(), 'identical loose flower near the gift');
  await delay(300);
  assert.equal(findUnrelated()?.id, unrelated.id, 'the two identical flowers stay distinct');
  await run.minecraft.batch(['tp ' + unrelated.uuid + ' ' + position(away)]);
  await until(() => items(brook, 'dandelion') === 1, 'rival picked up an unrelated identical flower');
  assert.equal(amber.progress.give_flower, undefined);
  await pick(ember, first, 'dandelion');
  assert.equal(amber.progress.give_flower, undefined);
  await run.minecraft.batch([tp(ember, other), tp(brook, away)]);

  const expired = await throwFlower(cedar, 'dandelion');
  await run.minecraft.batch(['data merge entity ' + expired.uuid + ' {Age:310s}']);
  await delay(250);
  await pick(brook, expired, 'dandelion');
  assert.equal(amber.progress.give_flower, undefined);
  await run.minecraft.batch([tp(brook, away)]);

  const distant = await throwFlower(cedar, 'dandelion');
  const far = center.offset(-5, 0, 5);
  await run.minecraft.batch([tp(cedar, far)]);
  await until(() => cedar.entity.position.distanceTo(distant.position) > 8, 'giver moved out of handoff range');
  await pick(brook, distant, 'dandelion');
  assert.equal(amber.progress.give_flower, undefined);
  await run.minecraft.batch([tp(cedar, center), tp(brook, away)]);

  const gift = await throwFlower(cedar, 'peony');
  await pick(brook, gift, 'peony');
  await until(() => amber.progress.give_flower, 'giver earned the flower goal');
  const firstScore = amber.progress.give_flower;
  assert.equal(firstScore.agent, 'Cedar');
  assert.equal(firstScore.count, 1);
  assert.equal(blue.progress.give_flower, undefined);
  await until(() => everyoneSees(['give_flower'], []), 'every agent sees Amber score with chat disabled');
  assert.deepEqual(observations.get('Brook').pendingGoals, ['give_flower']);
  for (const name of ['Cedar', 'Ember']) {
    assert.ok(observations.get(name).flowerCooldown.remainingSeconds > 0);
    assert.deepEqual(observations.get(name).pendingGoals, []);
  }
  assert.deepEqual(observations.get('Brook').flowerCooldown, { remainingSeconds: 0 });
  for (const state of observations.values()) {
    assert.deepEqual(state.scoreboard.teams.map(team => team.score), [4, 0]);
    assert.ok(state.scoreboard.teams.every(team => !Object.hasOwn(team, 'flowerCooldown')));
  }
  await run.minecraft.batch(['give SimAgent3 minecraft:peony[minecraft:custom_data={fixture:"preserved"}]']);
  await until(() => brook.inventory.items().some(item => item.name === 'peony' && item.count === 2),
    'gift tracking metadata was removed and the flower kept its custom data');

  await run.minecraft.batch([tp(cedar, other), tp(ember, center), tp(brook, away)]);
  await until(() => ember.entity.position.distanceTo(center) < 0.4, 'teammate reached the handoff position');
  const early = await throwFlower(ember, 'dandelion');
  await pick(brook, early, 'dandelion');
  assert.equal(amber.progress.give_flower, firstScore, 'teammates cannot each score during the shared cooldown');

  await run.minecraft.batch([tp(cedar, center.offset(4, 0, 0)), tp(ember, other), tp(brook, center)]);
  await until(() => cedar.entity.position.distanceTo(center) > 3 &&
    brook.entity.position.distanceTo(center) < 0.4, 'reciprocal handoff starting positions');
  const reply = await throwFlower(brook, 'dandelion');
  await pick(cedar, reply, 'dandelion');
  await until(() => blue.progress.give_flower, 'rival earned the goal by reciprocating');
  assert.equal(blue.progress.give_flower.agent, 'Brook');
  await until(() => everyoneSees(['give_flower'], ['give_flower']), 'every agent sees the reciprocal score');

  run.clock.past += firstScore.elapsedMs + 60_000 - run.clock.elapsed();
  await run.minecraft.batch([tp(cedar, center), tp(brook, away), 'give SimAgent1 minecraft:poppy']);
  await until(() => items(cedar, 'poppy') === 1 && cedar.entity.position.distanceTo(center) < 0.4, 'second handoff starting positions');
  const second = await throwFlower(cedar, 'poppy');
  await pick(brook, second, 'poppy');
  await until(() => amber.progress.give_flower.count === 2, 'original giver scores again after the cooldown');
  assert.equal(amber.progress.give_flower.agent, 'Cedar');
  assert.deepEqual(run.snapshot().teams.map(team => team.score), [8, 4]);
  await until(() => [...observations.values()].every(state => state.scoreboard.teams[0].score === 8),
    'all agents see points change even when the completed goal flags stay the same');

  await run.exclusive(() => run.pause());
  const beforeSave = run.snapshot().teams;
  await run.exclusive(() => run.save());
  const claim = await claimCheckpoint(stateDir, run.id);
  activeRun = new Run(claim.checkpoint.config, { ...options, checkpoint: claim.checkpoint });
  await activeRun.start();
  await claim.finish(activeRun.phase === 'paused');
  assert.equal(activeRun.phase, 'paused', activeRun.error);
  assert.deepEqual(activeRun.snapshot().teams, beforeSave);
  await activeRun.exclusive(() => activeRun.resume());
  [cedar, ember, brook] = [...activeRun.bots.values()];
  activeRun.clock.past += 60_000;
  await activeRun.minecraft.batch([tp(cedar, center), tp(brook, away), 'give SimAgent1 minecraft:cornflower']);
  await until(() => items(cedar, 'cornflower') === 1 && cedar.entity.position.distanceTo(center) < 0.4,
    'restored handoff starting positions');
  await pick(brook, await throwFlower(cedar, 'cornflower'), 'cornflower');
  await until(() => activeRun.snapshot().teams[0].score === 12, 'flower handoffs still score after restoring');
});

test('vanilla server enforces grace and reports actual chat, plans, health and goals', { timeout: 240_000 }, async t => {
  await checkSetup();
  const observed = new Map();
  const initialPvP = new Map();
  const firstPlanResults = new Map();
  const strategies = { Cedar: 'Search the riverbanks for supplies.', Brook: 'Collect wood for shelter.' };
  const revisedStrategy = 'Work toward the portal after grace.';
  const revisedObjective = 'Reach the portal';
  const publicBluff = 'We are heading west.';
  const requestHelp = 'I will check the portal. Can someone scout the river?';
  const claimWork = 'I will scout the river.';
  let attemptedStall = false;
  let stuckPlan;
  const fixture = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks));
    const state = JSON.parse(messages.at(-1).content);
    if (!initialPvP.has(state.name)) initialPvP.set(state.name, state.pvp);
    if (state.previous.length && !firstPlanResults.has(state.name)) firstPlanResults.set(state.name, state.previous);
    observed.set(state.name, { state, messages });
    let action = state.previous.length || !state.chatChannels.includes('team')
      ? { action: 'wait' }
      : {
        steps: [
          { action: 'chat', channel: 'team', text: 'Fixture message from ' + state.name },
          { action: 'chat', channel: 'team', text: state.name === 'Cedar' ? requestHelp : 'Second step from ' + state.name },
        ],
        strategy: strategies[state.name],
      };
    if (state.name === 'Ember') {
      const teamChat = state.messages.team;
      action = teamChat.some(message => message.text === requestHelp) && !teamChat.some(message => message.text === claimWork)
        ? { steps: [{ action: 'chat', channel: 'team', text: claimWork }, { action: 'wait' }], objective: 'Scout the river' }
        : { action: 'wait' };
    }
    if (state.name === 'Cedar' && state.pvp.status === 'active') {
      action.strategy = revisedStrategy;
      action.objective = revisedObjective;
      if (!state.messages.all.some(message => message.sender === 'Cedar')) {
        action = { strategy: revisedStrategy, objective: revisedObjective, steps: [
          { action: 'chat', channel: 'all', text: publicBluff },
          { action: 'find', item: 'fixture-unknown-block' },
          { action: 'chat', channel: 'all', text: 'Skipped after the failed step.' },
        ] };
      } else if (!attemptedStall && state.previous.some(step => step.action === 'find' && !step.success)) {
        attemptedStall = true;
        const move = { action: 'move', x: state.position[0], z: state.position[2] };
        action.steps = [move, move, { action: 'chat', channel: 'all', text: 'Skipped after getting stuck.' }];
      }
      if (state.replanReason?.startsWith('Stuck on move')) {
        stuckPlan = { state, camera: run.snapshot().agents[0] };
      }
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(action) } }] }));
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  t.after(() => new Promise(resolve => fixture.close(resolve)));
  const input = structuredClone(defaults);
  input.teams[0].agents = [{ name: 'Cedar', instructions: 'Wait near spawn.' }, { name: 'Ember', instructions: '' }];
  input.teams[1].agents = [{ name: 'Brook', instructions: '' }];
  input.world = { mode: 'seeded', seed: '6040928' };
  input.pvp = { enabled: true, graceSeconds: 8 };
  input.chat.all = true;
  input.goals = ['nether', 'end', 'trident'];
  const port = Number(process.env.MC_SIM_TEST_PORT || '25579');
  const dir = await mkdtemp(join(tmpdir(), 'mc-sim-test-'));
  const run = new Run(readConfig(input, { modelReady: true }), {
    port, stateDir: dir,
    model: { name: 'fictional', url: new URL('http://127.0.0.1:' + fixture.address().port + '/chat/completions') },
  });
  t.after(() => run.exclusive(() => run.finish('stopped')));
  await run.start();
  assert.equal(run.phase, 'running', run.error);
  assert.equal(run.snapshot().pvp.status, 'grace');
  const cedar = run.bots.get('agent-1');
  const brook = run.bots.get('agent-3');
  await run.minecraft.batch([
    'gamerule doMobSpawning false',
    'execute at SimAgent1 run fill ~-3 180 ~-3 ~3 180 ~3 minecraft:stone',
    'execute at SimAgent1 run tp SimAgent1 ~ 181 ~',
    'execute at SimAgent1 run tp SimAgent3 ~1 ~ ~',
  ]);
  const hit = () => cedar.attack(cedar.players.SimAgent3.entity);
  await until(() => cedar.players.SimAgent3?.entity?.position.y === 181 && cedar.entity.position.y === 181, 'agents close together');
  hit();
  const before = brook.health;
  await delay(350);
  assert.equal(brook.health, before, 'PvP damage while grace is active');

  await run.minecraft.batch(['execute at SimAgent3 run tp SimAgent3 ~ ~8 ~']);
  await run.exclusive(() => run.pause());
  const paused = run.snapshot();
  await delay(4500);
  assert.ok(run.snapshot().agents.every(agent => agent.connected), 'Paused agents stay connected, even when suspended in midair');
  assert.equal(run.snapshot().elapsedMs, paused.elapsedMs);
  assert.deepEqual(run.snapshot().pvp, paused.pvp);
  await run.exclusive(() => run.setTickRate(35));
  assert.equal(run.snapshot().tickRate, 35);
  await run.exclusive(() => run.resume());
  await until(() => run.snapshot().pvp.status === 'active', 'PvP activation');
  for (const name of ['Cedar', 'Brook']) {
    assert.equal(initialPvP.get(name).status, 'grace');
    assert.ok(initialPvP.get(name).remainingSeconds > 0 && initialPvP.get(name).remainingSeconds <= 8);
  }
  await until(() => ['Cedar', 'Brook'].every(name => observed.get(name)?.state.pvp.status === 'active'), 'both models see PvP activate');
  assert.equal(observed.get('Cedar').state.pvp.remainingSeconds, 0);
  await until(() => observed.get('Cedar')?.state.strategy === revisedStrategy, 'Cedar remembers the revised strategy');
  assert.equal(observed.get('Brook').state.strategy, strategies.Brook);
  assert.deepEqual(Object.fromEntries(run.snapshot().agents.map(agent => [agent.name, agent.strategy])), {
    Cedar: revisedStrategy, Ember: null, Brook: strategies.Brook,
  });
  hit();
  await until(() => brook.health < before, 'PvP damage after grace');
  await until(() => ['Cedar', 'Brook'].every(name => observed.get(name)?.state.messages.all.length), 'models receive public chat');
  await until(() => observed.get('Cedar')?.state.messages.team.some(message => message.text === claimWork), 'Cedar sees Ember claim the work in chat');
  assert.equal(run.snapshot().agents.find(agent => agent.name === 'Ember').objective, 'Scout the river');
  for (const name of ['Cedar', 'Brook']) {
    assert.deepEqual(firstPlanResults.get(name).map(step => [step.action, step.success]), [['chat', true], ['chat', true]]);
    const messages = Object.fromEntries(Object.entries(observed.get(name).state.messages)
      .map(([channel, items]) => [channel, items.map(({ sender, text }) => ({ sender, text }))]));
    const team = name === 'Cedar' ? [
      { sender: 'Cedar', text: 'Fixture message from Cedar' }, { sender: 'Cedar', text: requestHelp }, { sender: 'Ember', text: claimWork },
    ] : [{ sender: 'Brook', text: 'Fixture message from Brook' }, { sender: 'Brook', text: 'Second step from Brook' }];
    assert.deepEqual(messages, {
      team,
      all: [{ sender: 'Cedar', text: publicBluff }],
    });
  }
  await until(() => stuckPlan, 'Cedar replans when repeated moves make no progress');
  assert.equal(stuckPlan.state.objective, revisedObjective);
  assert.equal(stuckPlan.camera.objective, revisedObjective);
  assert.equal(stuckPlan.camera.replanReason, stuckPlan.state.replanReason);
  assert.ok(stuckPlan.state.memory.setbacks.some(setback => setback.action.startsWith('move') && setback.attempts === 2));
  assert.ok(stuckPlan.state.memory.setbacks.some(setback => setback.action === 'find fixture-unknown-block'));
  assert.deepEqual(run.snapshot().chat.filter(message => message.channel === 'all').map(message => message.text), [publicBluff]);
  assert.match(observed.get('Cedar').messages[1].content, /Wait near spawn/);
  assert.equal(observed.get('Brook').messages.length, 2);

  const view = cedar.cameraView;
  assert.equal(run.camera('agent-1', view), cedar);
  await run.minecraft.batch([
    'item replace entity SimAgent1 hotbar.3 with minecraft:trident',
    'item replace entity SimAgent1 inventory.0 with minecraft:torch 17',
    'item replace entity SimAgent1 armor.head with minecraft:iron_helmet',
    'item replace entity SimAgent1 weapon.offhand with minecraft:shield',
  ]);
  cedar.setQuickBarSlot(3);
  const readCedar = () => run.snapshot(new Set(['agent-1'])).agents[0].inventory;
  await until(() => readCedar()?.hotbar[3]?.name === 'Trident' && readCedar().equipment['off-hand']?.name === 'Shield', 'inventory packets');
  const inventory = readCedar();
  assert.equal(inventory.backpack.length, 27);
  assert.equal(inventory.hotbar.length, 9);
  assert.equal(inventory.selected, 3);
  assert.deepEqual(inventory.backpack[0], { name: 'Torch', count: 17 });
  assert.deepEqual(inventory.equipment.head, { name: 'Iron Helmet', count: 1 });
  assert.equal(run.snapshot(new Set(['agent-1'])).agents[1].inventory, undefined);
  assert.equal(run.snapshot().agents[0].inventory, undefined);
  const readCamera = () => run.snapshot().agents[0];
  assert.deepEqual(readCamera().heldItem, { name: 'Trident', count: 1 });
  assert.equal(readCamera().food, cedar.food);
  assert.equal(readCamera().health, cedar.health);
  assert.deepEqual(readCamera().position, { x: cedar.entity.position.x, z: cedar.entity.position.z });
  await run.minecraft.batch(['execute in minecraft:the_nether run tp SimAgent1 0 100 0']);
  await until(() => run.snapshot().teams[0].progress.trident && run.snapshot().teams[0].progress.nether, 'Nether and trident goals');
  await until(() => {
    const position = readCamera().position;
    return position && Math.floor(position.x) === 0 && Math.floor(position.z) === 0;
  }, 'new map position');
  assert.match(readCamera().dimension, /nether$/);
  assert.equal(run.camera('agent-1', view), null);
  await run.minecraft.batch(['execute in minecraft:the_end run tp SimAgent1 0 100 0']);
  await until(() => run.snapshot().teams[0].progress.end, 'End goal');
  assert.match(readCamera().dimension, /end$/);
  assert.deepEqual(run.snapshot().teams[1].progress, {});
  await run.exclusive(() => run.finish('stopped'));
  assert.equal(run.phase, 'stopped');
  const events = await readFile(join(run.dir, 'events.ndjson'), 'utf8');
  assert.match(events, /"type":"pvp-active"/);
  assert.match(events, /"goal":"end"/);
});

test('Minecraft confirms bread eaten and enemy kills separately from inventory and friendly deaths', { timeout: 240_000 }, async t => {
  await checkSetup();
  let nextPlan;
  let lastCedarObservation;
  const fixture = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks));
    const state = JSON.parse(messages.at(-1).content);
    let plan = { action: 'wait' };
    if (state.name === 'Cedar') {
      lastCedarObservation = state;
      if (nextPlan) {
        plan = nextPlan;
        nextPlan = undefined;
      }
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(plan) } }] }));
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const input = structuredClone(defaults);
  input.goals = ['diamond', 'bread', 'enemy_kill'];
  input.pvp.enabled = true;
  input.teams[1].agents.pop();
  input.world = { mode: 'seeded', seed: '6040928' };
  const dir = await mkdtemp(join(tmpdir(), 'mc-sim-goals-test-'));
  const run = new Run(readConfig(input, { modelReady: true }), {
    port: Number(process.env.MC_SIM_TEST_PORT || '25579'),
    stateDir: dir,
    model: { name: 'fictional', url: new URL('http://127.0.0.1:' + fixture.address().port + '/chat/completions') },
  });
  t.after(async () => {
    await run.exclusive(() => run.finish('stopped'));
    await new Promise(resolve => fixture.close(resolve));
  });
  await run.start();
  assert.equal(run.phase, 'running', run.error);
  const [cedar, ember, brook] = [...run.bots.values()];
  const progress = () => run.snapshot().teams[0].progress;

  await run.minecraft.batch([
    'gamerule doMobSpawning false',
    'execute at SimAgent1 run fill ~-5 180 ~-5 ~5 180 ~5 minecraft:stone',
    'execute at SimAgent1 run tp SimAgent1 ~ 181 ~',
    'execute at SimAgent1 run tp SimAgent2 ~-4 ~ ~-4',
    'execute at SimAgent1 run tp SimAgent3 ~4 ~ ~-4',
    'give SimAgent1 minecraft:diamond',
    'give SimAgent1 minecraft:wheat_seeds 3',
    'give SimAgent1 minecraft:oak_planks 2',
    'give SimAgent1 minecraft:stick 2',
    'give SimAgent1 minecraft:bone_meal 12',
    'execute at SimAgent1 run fill ~-1 180 ~2 ~1 180 ~2 minecraft:dirt',
    'execute at SimAgent1 run setblock ~ 180 ~3 minecraft:water',
    'execute at SimAgent1 run setblock ~-2 181 ~ minecraft:crafting_table',
    'effect give SimAgent1 minecraft:hunger 6 99 true',
  ]);
  await until(() => progress().diamond && cedar.food <= 15, 'diamond detected and hunger available');
  assert.equal(progress().diamond.agent, 'Cedar');
  assert.equal(progress().bread, undefined);
  await run.minecraft.batch(['effect clear SimAgent1 minecraft:hunger']);
  nextPlan = { action: 'find', item: 'hay_bale', range: 48 };
  await until(() => lastCedarObservation?.previous.some(step =>
    step.status === 'no_match' && step.result === 'No hay_block within 48 blocks.'), 'empty hay scan');

  const center = cedar.entity.position.floored();
  const soil = [-1, 0, 1].map(dx => center.offset(dx, -1, 2));
  const crops = soil.map(block => block.offset(0, 1, 0));
  const at = (action, { x, y, z }, item) => ({ action, x, y, z, item });
  nextPlan = { steps: [{ action: 'craft', item: 'wooden_hoe' }, ...soil.map(pos => at('till', pos))] };
  await until(() => soil.every(pos => cedar.blockAt(pos)?.name === 'farmland'), 'hoe turns dirt into farmland');
  nextPlan = { steps: soil.map(pos => at('plant', pos, 'wheat_seeds')) };
  await until(() => crops.every(pos => cedar.blockAt(pos)?.name === 'wheat'), 'Minecraft confirms planted wheat');
  for (const crop of crops) {
    const cropAge = () => Number(cedar.blockAt(crop)?.getProperties().age);
    for (let age = cropAge(); age < 7; age = cropAge()) {
      nextPlan = at('use', crop, 'bone_meal');
      await until(() => cropAge() > age, 'bone meal grows wheat');
    }
    assert.equal(cropAge(), 7);
  }
  nextPlan = { steps: crops.map(pos => at('mine', pos, 'wheat')) };
  const wheatType = cedar.registry.itemsByName.wheat.id;
  await until(() => cedar.inventory.count(wheatType, null) >= 3, 'Cedar collects three wheat from the crop', 25_000);
  nextPlan = { action: 'craft', item: 'bread' };
  await until(() => cedar.inventory.items().some(item => item.name === 'bread'), 'bread crafted at table');
  assert.equal(progress().bread, undefined);
  nextPlan = { action: 'eat', item: 'bread' };
  await until(() => progress().bread, 'bread consumption goal');
  assert.equal(progress().bread.agent, 'Cedar');

  const deathTimeout = AbortSignal.timeout(10_000);
  const teammateDeath = once(ember, 'death', { signal: deathTimeout });
  const environmentalDeath = once(brook, 'death', { signal: deathTimeout });
  await run.minecraft.batch([
    'damage SimAgent2 100 minecraft:player_attack by SimAgent1',
    'kill SimAgent3',
  ]);
  await Promise.all([teammateDeath, environmentalDeath]);
  assert.equal(progress().enemy_kill, undefined);

  await until(() => brook.isAlive && brook.health > 0, 'rival respawned');
  const arena = center.offset(0.5, 0, 0.5);
  const rival = arena.offset(2, 0, 0);
  await run.minecraft.batch([
    `tp SimAgent1 ${arena.x} ${arena.y} ${arena.z}`,
    `tp SimAgent3 ${rival.x} ${rival.y} ${rival.z}`,
    'attribute SimAgent1 minecraft:attack_damage base set 30',
  ]);
  await until(() => cedar.entity.position.distanceTo(arena) < 0.5 &&
    cedar.players.SimAgent3?.entity?.position.distanceTo(rival) < 0.5, 'rival within melee range');
  const rivalDeath = once(brook, 'death', { signal: AbortSignal.timeout(10_000) });
  cedar.attack(cedar.players.SimAgent3.entity);
  await rivalDeath;
  await until(() => progress().enemy_kill, 'enemy kill goal');
  assert.equal(progress().enemy_kill.agent, 'Cedar');
  assert.deepEqual(run.snapshot().teams[1].progress, {});
  await run.exclusive(() => run.finish('stopped'));
  const events = (await readFile(join(run.dir, 'events.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(events.some(event => event.type === 'agent-action' && event.action.action === 'find' &&
    event.action.range === 48 && event.status === 'no_match'));
  assert.equal(events.filter(event => event.type === 'agent-action' && event.result === 'Mined and collected wheat.').length, 3);
});

test('Minecraft confirms shallow stone mining, mixed wood crafting, and attack replanning', { timeout: 120_000 }, async t => {
  await checkSetup();
  let scenario;
  let quarryComplete = false;
  let sentInvalidAttack = false;
  let correctedAttack = false;
  let combatComplete = false;
  const fixture = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks));
    const state = JSON.parse(messages.at(-1).content);
    let plan = { action: 'wait' };
    if (scenario === 'planks' && state.items.oak_log && state.items.birch_log) {
      plan = { action: 'craft', item: 'planks', count: 2 };
    } else if (scenario === 'quarry') {
      quarryComplete ||= state.previous.some(action => action.action === 'mine' && action.success && action.result === 'Mined stone.');
      if (!state.items.wooden_pickaxe) {
        plan = { steps: [{ action: 'craft', item: 'wooden_pickaxe' }, { action: 'find', item: 'stone' }, { action: 'mine', item: 'stone' }] };
      }
    } else if (scenario === 'attack') {
      combatComplete ||= state.previous.some(action => action.action === 'attack' && action.success);
      const target = state.attackTargets.find(entity => entity.name === 'cow');
      if (target && !sentInvalidAttack) {
        sentInvalidAttack = true;
        plan = { action: 'attack' };
      } else if (target && /numeric entity ID/.test(state.replanReason)) {
        correctedAttack = true;
        plan = { action: 'attack', entity: target.id };
      }
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(plan) } }] }));
  }).listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const input = structuredClone(defaults);
  input.teams = [input.teams[0]];
  input.teams[0].agents.pop();
  input.world = { mode: 'seeded', seed: '6040928' };
  const dir = await mkdtemp(join(tmpdir(), 'mc-sim-stone-tests-'));
  const run = new Run(readConfig(input, { modelReady: true }), {
    port: Number(process.env.MC_SIM_TEST_PORT || '25579'), stateDir: dir,
    model: { name: 'fictional', url: new URL('http://127.0.0.1:' + fixture.address().port + '/chat/completions') },
  });
  t.after(async () => {
    await run.exclusive(() => run.finish('stopped'));
    await new Promise(resolve => fixture.close(resolve));
  });
  await run.start();
  assert.equal(run.phase, 'running', run.error);
  const [cedar] = run.bots.values();
  const has = (name, count = 1) => cedar.inventory.count(cedar.registry.itemsByName[name].id, null) >= count;
  await run.minecraft.batch([
    'gamerule doMobSpawning false',
    'execute at SimAgent1 run fill ~-5 180 ~-5 ~5 181 ~5 minecraft:stone',
    'execute at SimAgent1 run fill ~-5 182 ~-5 ~5 184 ~5 minecraft:dirt',
    'execute at SimAgent1 run tp SimAgent1 ~ 185 ~',
    'execute at SimAgent1 run setblock ~ ~ ~1 minecraft:crafting_table',
    'give SimAgent1 minecraft:oak_log',
    'give SimAgent1 minecraft:birch_log',
    'give SimAgent1 minecraft:stick 2',
  ]);
  scenario = 'planks';
  await until(() => has('oak_planks', 4) && has('birch_planks', 4), 'generic plank craft uses both types of log');
  const arena = cedar.entity.position.floored().offset(-3.5, 0, -3.5);
  await run.minecraft.batch([
    'clear SimAgent1 minecraft:oak_planks 3',
    'clear SimAgent1 minecraft:birch_planks 2',
  ]);
  await until(() => has('oak_planks') && !has('oak_planks', 2) && has('birch_planks', 2) && !has('birch_planks', 3), 'mixed plank inventory');
  scenario = 'quarry';
  await until(() => has('wooden_pickaxe') && has('cobblestone') && quarryComplete,
    'pickaxe crafted and cobblestone collected', 32_000);

  await run.minecraft.batch([
    'tp SimAgent1 ' + arena.toArray().join(' '),
    'summon minecraft:cow ' + arena.offset(1, 0, 0).toArray().join(' ') + ' {NoAI:1b,Health:1f}',
  ]);
  scenario = 'attack';
  await until(() => correctedAttack && combatComplete, 'corrected attack hits the cow');
  await run.exclusive(() => run.finish('stopped'));
  const events = (await readFile(join(run.dir, 'events.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(events.some(event => event.type === 'agent-plan-rejected' && /numeric entity ID/.test(event.reason)));
  assert.ok(events.some(event => event.type === 'agent-action' && event.action.action === 'mine' &&
    event.status === 'succeeded' && event.trace.quarry.cleared > 0));
  assert.ok(events.some(event => event.type === 'agent-action' && event.action.action === 'attack' &&
    event.status === 'succeeded' && Number.isSafeInteger(event.action.entity)));
});

test('Minecraft confirms crafting, a handoff, ranked resource scans, and underwater escape', { timeout: 120_000 }, async t => {
  await checkSetup();
  let scenario;
  let surveyed = false;
  let enclosedTarget;
  let reportedEnclosed = false;
  let heldUnderwaterRequest = false;
  let recoveredAir = false;
  const fixture = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks));
    const state = JSON.parse(messages.at(-1).content);
    const send = plan => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(plan) } }] }));
    };
    if (scenario === 'handoff' && state.name === 'Cedar' && state.items.spruce_log) {
      const [x, y, z] = state.position;
      send({ steps: [
        { action: 'craft', item: 'spruce_planks', count: 2 },
        { action: 'craft', item: 'wooden_sword', count: 2 },
        { action: 'drop', item: 'spruce_planks', count: 2 },
        { action: 'move', x: x - 4, y, z },
      ] });
    } else if (scenario === 'receive' && state.name === 'Ember' && state.nearby.some(entity => entity.item === 'spruce_planks')) {
      const drop = state.nearby.find(entity => entity.item === 'spruce_planks');
      send({ action: 'collect', entity: drop.id });
    } else if (scenario === 'search' && state.name === 'Cedar') {
      surveyed = state.previous.some(action => action.action === 'find' && action.item === 'logs' && action.status === 'succeeded');
      send(surveyed ? { action: 'wait' } : { action: 'find', item: 'logs', range: 20 });
    } else if (scenario === 'enclosed' && state.name === 'Cedar') {
      reportedEnclosed = state.previous.some(action => action.action === 'mine' && !action.success && /enclosed/.test(action.result));
      send(reportedEnclosed ? { action: 'wait' } : { action: 'mine', ...enclosedTarget });
    } else if (scenario === 'water' && state.name === 'Cedar' && state.breathing.submerged && !heldUnderwaterRequest) {
      heldUnderwaterRequest = true;
      const timer = setTimeout(() => send({ action: 'wait' }), 14_000);
      response.once('close', () => clearTimeout(timer));
    } else {
      if (state.name === 'Cedar' && !state.breathing.submerged && state.breathing.air === 20 &&
        state.previous.some(action => action.action === 'surface' && action.success)) recoveredAir = true;
      send({ action: 'wait' });
    }
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const input = structuredClone(defaults);
  input.teams = [input.teams[0]];
  input.world = { mode: 'seeded', seed: '6040928' };
  const dir = await mkdtemp(join(tmpdir(), 'mc-sim-harness-test-'));
  const run = new Run(readConfig(input, { modelReady: true }), {
    port: Number(process.env.MC_SIM_TEST_PORT || '25579'), stateDir: dir,
    model: { name: 'fictional', url: new URL('http://127.0.0.1:' + fixture.address().port + '/chat/completions') },
  });
  t.after(async () => {
    await run.exclusive(() => run.finish('stopped'));
    await new Promise(resolve => fixture.close(resolve));
  });
  await run.start();
  assert.equal(run.phase, 'running', run.error);
  const [cedar, ember] = [...run.bots.values()];
  let suppressed = 0;
  const setSlot = cedar._setSlot;
  cedar._setSlot = (slot, item, window) => {
    // Simulate the missing slot-0 notifications from the live run. The
    // full window-state packets continue to come from the real server.
    if (scenario === 'handoff' && slot === 0 && window?.craftingResultSlot === 0) suppressed++;
    else setSlot(slot, item, window);
  };
  await run.minecraft.batch([
    'gamerule doMobSpawning false',
    'execute at SimAgent1 run fill ~-6 180 ~-6 ~6 180 ~6 minecraft:stone',
    'execute at SimAgent1 run tp SimAgent1 ~ 181 ~',
    'execute at SimAgent1 run tp SimAgent2 ~-4 ~ ~-4',
    'execute at SimAgent1 run setblock ~1 ~ ~2 minecraft:crafting_table',
    'give SimAgent1 minecraft:spruce_log 2',
    'give SimAgent1 minecraft:stick 2',
  ]);
  scenario = 'handoff';
  const plankType = cedar.registry.itemsByName.spruce_planks.id;
  await until(() => Object.values(ember.entities).some(entity => entity.getDroppedItem?.()?.name === 'spruce_planks'),
    'Ember sees the dropped planks');
  await delay(1250);
  scenario = 'receive';
  await until(() => ember.inventory.count(plankType, null) === 2, 'Ember collects two planks dropped by Cedar');
  assert.equal(cedar.inventory.count(plankType, null), 2);
  assert.equal(cedar.inventory.count(cedar.registry.itemsByName.wooden_sword.id, null), 2);
  assert.ok(suppressed > 0, 'Crafting finished even though output-slot packets were withheld.');

  const feet = cedar.entity.position.floored();
  enclosedTarget = { x: feet.x + 1, y: 179, z: feet.z };
  const buried = feet.offset(1, 179 - feet.y, 0);
  const exposed = feet.offset(6, 181 - feet.y, 0);
  await run.minecraft.batch([
    `fill ${feet.x - 1} 178 ${feet.z - 1} ${feet.x + 3} 180 ${feet.z + 1} minecraft:stone`,
    'setblock ' + buried.toArray().join(' ') + ' minecraft:oak_log',
    'setblock ' + exposed.toArray().join(' ') + ' minecraft:spruce_log',
  ]);
  await until(() => cedar.blockAt(buried)?.name === 'oak_log' &&
    cedar.blockAt(exposed)?.name === 'spruce_log', 'Cedar has received both log blocks');
  scenario = 'search';
  await until(() => surveyed, 'Cedar scans for all types of logs');
  scenario = 'enclosed';
  await until(() => reportedEnclosed, 'Cedar receives an actionable reason for the enclosed log');

  scenario = 'water';
  await run.minecraft.batch([
    'execute at SimAgent1 run fill ~-4 187 ~-4 ~7 187 ~4 minecraft:stone',
    'execute at SimAgent1 run fill ~-4 188 ~-4 ~7 191 ~-4 minecraft:stone',
    'execute at SimAgent1 run fill ~-4 188 ~4 ~7 191 ~4 minecraft:stone',
    'execute at SimAgent1 run fill ~-4 188 ~-3 ~-4 191 ~3 minecraft:stone',
    'execute at SimAgent1 run fill ~-3 188 ~-3 ~7 191 ~3 minecraft:water',
    'execute at SimAgent1 run fill ~-4 192 ~-4 ~2 192 ~4 minecraft:stone',
    'execute at SimAgent1 run tp SimAgent1 ~ 189 ~',
  ]);
  await until(() => heldUnderwaterRequest && recoveredAir, 'Cedar interrupts planning and recovers air', 25_000);
  await delay(2000);
  assert.equal(cedar.health, 20);

  await run.exclusive(() => run.finish('stopped'));
  const events = (await readFile(join(run.dir, 'events.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);
  const craft = events.find(event => event.type === 'agent-action' && event.action.action === 'craft');
  const drop = events.find(event => event.type === 'agent-action' && event.action.action === 'drop');
  const pickup = events.find(event => event.type === 'agent-action' && event.action.action === 'collect' && event.status === 'succeeded');
  const scan = events.find(event => event.type === 'agent-action' && event.action.action === 'find' &&
    event.action.item === 'logs' && event.status === 'succeeded');
  const interruption = events.find(event => event.type === 'agent-model-error' && event.error === 'Low air. Surfacing.');
  const rescue = events.find(event => event.type === 'agent-action' && event.action.action === 'surface');
  assert.equal(craft.result, 'Crafted 8 spruce_planks.');
  assert.ok(events.some(event => event.type === 'agent-action' && event.attempt === craft.attempt &&
    event.result === 'Crafted 2 wooden_sword.'));
  assert.deepEqual([drop.status, drop.action.count, drop.attempt], ['succeeded', 2, craft.attempt]);
  assert.equal(pickup.agent, 'Ember');
  assert.match(scan.result, /^logs at spruce_log .*oak_log/);
  assert.equal(scan.trace.scan.matches, 2);
  assert.equal(scan.trace.scan.enclosed, 1);
  assert.ok(events.some(event => event.type === 'agent-plan' && event.agent === 'Cedar' && event.attempt === craft.attempt && event.steps.length === 4));
  assert.equal(interruption.interrupted, true);
  assert.equal(rescue.status, 'succeeded');
  assert.equal(rescue.trace.recovery.usedDetour, true);
  assert.equal(rescue.trace.recovery.end.air, 20);
  assert.equal(events.filter(event => event.type === 'agent-plan' && event.agent === 'Cedar' && event.source === 'emergency').length, 1);
  assert.ok(events.indexOf(interruption) < events.indexOf(rescue));
});
