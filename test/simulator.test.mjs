import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import vec3 from 'vec3';
import { defaults, goalDetails, goalFlags, minecraftSeed, readConfig } from '../config.mjs';
import { decisionMessages, modelDecision, modelFromEnvironment, openAIFromEnvironment, selectController } from '../model.mjs';
import { ActiveClock, Run, observedGoals } from '../run.mjs';
import { survivalDecision } from '../strategy.mjs';
import { createExplorer } from '../exploration.mjs';
import { OpenAIRate } from '../openai-rate.mjs';
import { AgentMemory } from '../agent-memory.mjs';
import { executeAction } from '../actions.mjs';
import { lowAir, needsAir, surface, watchAir } from '../swimming.mjs';
import { claimCheckpoint, listCheckpoints, recoverCheckpoints, saveCheckpoint } from '../checkpoints.mjs';

const config = () => structuredClone(defaults);
const { Vec3 } = vec3;

test('craft checks ingredient counts in recipe executions before looking for a table', async () => {
  const recipe = { requiresTable: false, result: { count: 4 }, delta: [{ id: 2, metadata: null, count: -1 }, { id: 1, count: 4 }] };
  const bot = {
    entity: { position: new Vec3(0, 64, 0) }, registry: { itemsByName: { spruce_planks: { id: 1 } } },
    inventory: { count: type => Number(type === 2) }, recipesAll: () => [recipe],
    findBlock() { assert.fail('An inventory recipe should not look for a table.'); },
    _syncWindow() { assert.fail('Insufficient ingredients should never start crafting.'); },
  };
  const signal = new AbortController().signal;
  await assert.rejects(executeAction(bot, { action: 'craft', item: 'spruce_planks', count: 4 }, {}, signal), /Missing ingredients for 4 craft/);
});

test('water recovery waits for a full breath and holds the agent afloat while replanning', async () => {
  const bot = new EventEmitter();
  const controls = new Map();
  bot.entity = { position: new Vec3(0, 64, 0), isInWater: true };
  bot.isAlive = true;
  bot.oxygenLevel = 8;
  bot.blockAt = () => ({ name: 'air', boundingBox: 'empty' });
  bot.setControlState = (key, value) => controls.set(key, value);
  assert.equal(needsAir(bot), false, 'Water at the feet does not trigger a second low-air interruption.');
  const signal = AbortSignal.timeout(2000);
  const recovery = surface(bot, signal);
  assert.equal(controls.get('jump'), true);
  bot.oxygenLevel = 20;
  assert.match(await recovery, /open water/);
  const planning = watchAir(bot, signal, true);
  assert.equal(controls.get('jump'), true);
  assert.equal(planning.signal.aborted, false);
  planning.close();
  assert.equal(controls.get('jump'), false);
  assert.equal(bot.listenerCount('physicsTick'), 0);
});

test('attack drops a chase immediately when its target disappears and refuses a stale swing', async () => {
  const bot = new EventEmitter();
  const target = { id: 12, type: 'animal', name: 'cow', position: new Vec3(7, 64, 0) };
  bot.entity = { position: new Vec3(0, 64, 0) };
  bot.entities = { 12: target };
  bot.attack = () => assert.fail('Never swing at a removed target.');
  bot.pathfinder = {
    setGoal(goal) { assert.equal(goal, null); },
    async goto() {
      bot.emit('entityGone', target);
      throw new Error('Goal reset');
    },
  };
  const attack = () => executeAction(bot, { action: 'attack', entity: 12 }, {}, new AbortController().signal);
  await assert.rejects(attack(), /recheck nearby entities for drops/i);
  assert.equal(bot.listenerCount('entityGone'), 0);
  const replacement = { ...target, position: new Vec3(1, 64, 0) };
  bot.entities[12] = replacement;
  bot.inventory = { items: () => [] };
  bot.lookAt = async () => { bot.emit('entityDead', replacement); };
  await assert.rejects(attack(), /Attack target disappeared/);
  await assert.rejects(attack(), /Attack target disappeared/);
  assert.equal(bot.listenerCount('entityDead'), 0);
});

test('collect requires a server pickup by that agent', async () => {
  const bot = new EventEmitter();
  const entity = { id: 12, name: 'item', position: new Vec3(4, 64, 0), getDroppedItem: () => ({ name: 'spruce_planks' }) };
  bot.entity = { id: 3, position: new Vec3(0, 64, 0) };
  bot.entities = { 12: entity };
  const collect = signal => executeAction(bot, { action: 'collect', entity: 12 }, {}, signal);
  let player;
  bot.pathfinder = {
    setGoal() {},
    async goto() { if (player) bot.emit('playerCollect', player, entity); },
  };
  await assert.rejects(collect(AbortSignal.timeout(100)), error => error.cause?.name === 'TimeoutError');
  player = { id: 99 };
  await assert.rejects(collect(new AbortController().signal), /Another player picked up/);
  player = bot.entity;
  assert.equal(await collect(new AbortController().signal), 'Picked up spruce_planks.');
  assert.equal(bot.listenerCount('playerCollect'), 0);
});

test('the low-air signal interrupts underwater work and detaches its listener', () => {
  const bot = new EventEmitter();
  bot.entity = { position: new Vec3(0, 64, 0), isInWater: true };
  bot.blockAt = () => ({ name: 'water' });
  bot.oxygenLevel = 20;
  const watched = watchAir(bot, new AbortController().signal);
  assert.equal(watched.signal.aborted, false);
  bot.oxygenLevel = 8;
  bot.emit('breath');
  assert.equal(watched.signal.reason, lowAir);
  watched.close();
  assert.equal(bot.listenerCount('breath'), 0);
});

test('exploration keeps moving forward and avoids recently attempted routes', () => {
  const explore = createExplorer(0);
  const origin = { x: 0, z: 0 };
  const first = explore(origin, 'overworld');
  assert.deepEqual(first, { x: 16, z: 0 });
  assert.deepEqual(explore(first, 'overworld'), { x: 32, z: 0 });

  const blocked = createExplorer(0);
  const targets = Array.from({ length: 5 }, () => blocked(origin, 'overworld'));
  assert.equal(new Set(targets.map(target => target.x + '/' + target.z)).size, targets.length);

  const directed = createExplorer(270);
  const east = directed(origin, 'overworld', 0);
  assert.deepEqual(east, { x: 30, z: 0 });
  assert.notDeepEqual(directed(origin, 'overworld', 0), east);
  assert.deepEqual(directed(origin, 'the_nether', 0), east);
});

test('find accepts the hay bale alias and bounds scans to the requested range', async () => {
  const options = [];
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    registry: { blocksByName: { hay_block: { id: 12 } } },
    findBlocks(query) {
      options.push(query);
      return query.maxDistance > 32 ? [new Vec3(36, 64, 0)] : [];
    },
  };
  const find = range => executeAction(bot, { action: 'find', item: 'minecraft:hay_bale', range }, {}, new AbortController().signal);
  assert.equal(await find(), 'No hay_block within 32 blocks.');
  assert.match(await find(48), /^hay_block at \(36, 64, 0\)/);
  await find(1000);
  assert.deepEqual(options.map(({ matching, maxDistance }) => [matching, maxDistance]), [[12, 32], [12, 48], [12, 48]]);
});

test('resource groups rank exposed blocks and reuse an empty scan until the terrain changes', async () => {
  const oak = new Vec3(2, 64, 0);
  const spruce = new Vec3(7, 64, 0);
  const block = (name, boundingBox) => ({ name, boundingBox });
  const bot = {
    entity: { position: new Vec3(0, 64, 0) }, game: { dimension: 'overworld' }, terrainRevision: 0,
    registry: { blocksByName: {
      oak_log: { id: 1, name: 'oak_log' }, spruce_log: { id: 2, name: 'spruce_log' },
      pumpkin_stem: { id: 3, name: 'pumpkin_stem' },
    } },
    blockAt(position) {
      if (position.equals(oak)) return block('oak_log', 'block');
      if (position.equals(spruce)) return block('spruce_log', 'block');
      return position.y < 64 || (Math.abs(position.x - 2) <= 1 && Math.abs(position.z) <= 1 && position.y <= 66)
        ? block('stone', 'block') : block('air', 'empty');
    },
  };
  let hits = [oak, spruce];
  let scans = 0;
  bot.findBlocks = ({ matching }) => {
    scans++;
    if (Array.isArray(matching)) assert.deepEqual(matching, [1, 2]);
    else assert.equal(matching, 1);
    return hits;
  };
  const memory = new AgentMemory();
  const trace = {};
  const scan = (item, range = 32) => executeAction(bot, { action: 'find', item, range }, { memory },
    new AbortController().signal, trace);
  assert.match(await scan('logs'), /^logs at spruce_log \(7, 64, 0\), oak_log/);
  hits = [];
  assert.match(await scan('logs'), /^No logs/);
  assert.match(await scan('oak_log', 20), /recent scan/);
  assert.equal(scans, 2);
  assert.equal(trace.scan.cached, true);
  assert.equal(memory.snapshot('overworld').emptyScans[0].resource, 'logs');
  bot.terrainRevision++;
  hits = [oak];
  assert.match(await scan('oak_log'), /^oak_log at/);
  assert.equal(scans, 3);
});

test('a dense search full of buried stone samples the nearby surface', async () => {
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    registry: { blocksByName: { stone: { id: 1 } } },
    blockAt: ({ y }) => y < 64 ? { name: 'stone', type: 1, boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' },
    findBlocks: () => Array.from({ length: 36 }, (_, i) => new Vec3(i % 6 - 3, 62, Math.floor(i / 6) - 3)),
  };
  const found = await executeAction(bot, { action: 'find', item: 'stone' }, {}, new AbortController().signal);
  assert.match(found, /^stone at \(-?\d+, 63, -?\d+\)/);
});

test('mining reports an enclosed target without pathfinding and can retry when it is exposed', async () => {
  const target = new Vec3(2, 64, 0);
  const face = target.offset(-1, 0, 0);
  const fullCube = [[0, 0, 0, 1, 1, 1]];
  let exposed = false;
  let mined = false;
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    game: { dimension: 'overworld' },
    registry: { blocksByName: { oak_log: { id: 1 } } },
    findBlocks: () => [target],
    blockAt: position => exposed && position.equals(face)
      ? { name: 'air', position, boundingBox: 'empty', shapes: [] }
      : { name: 'oak_log', position, type: 1, boundingBox: 'block', shapes: fullCube, canHarvest: () => true },
    canSeeBlock: () => exposed,
    canDigBlock: () => exposed,
    async dig() { mined = true; },
    entities: {},
    pathfinder: {
      async goto() { assert.fail('Pathfinding cannot expose a fully enclosed block.'); },
      setGoal() {},
      bestHarvestTool() {},
    },
  };
  const action = step => executeAction(bot, step, { memory: new AgentMemory() }, new AbortController().signal);
  assert.match(await action({ action: 'find', item: 'oak_log' }), /enclosed.*expose/i);
  await assert.rejects(action({ action: 'mine', item: 'oak_log' }), /enclosed.*expose/i);
  const mine = { action: 'mine', x: 2, y: 64, z: 0 };
  await assert.rejects(action(mine), /enclosed.*expose/i);
  assert.equal(mined, false);
  exposed = true;
  assert.equal(await action(mine), 'Mined oak_log.');
  assert.equal(mined, true);
});

test('exploration retries a falsely resolved path, while move reports it as unreachable', async () => {
  const goals = [];
  let advance = true;
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    game: { dimension: 'overworld' },
    pathfinder: {
      setGoal(goal) { assert.equal(goal, null); },
      async goto({ x, z }) {
        goals.push({ x, z });
        if (advance && goals.length === 2) bot.entity.position = new Vec3(x, 64, z);
      },
    },
  };
  const signal = new AbortController().signal;
  assert.equal(await executeAction(bot, { action: 'explore', direction: 0 }, { exploreTarget: createExplorer() }, signal),
    'Explored toward x 15, z 0.');
  assert.deepEqual(goals, [{ x: 30, z: 0 }, { x: 15, z: 0 }]);
  advance = false;
  await assert.rejects(executeAction(bot, { action: 'move', x: 35, z: 0 }, {}, signal), /before reaching the target/);
});

test('exploration can finish through a nearby passage after both long routes fail', async () => {
  const bot = {
    entity: { position: new Vec3(0, 64, 0) }, game: { dimension: 'overworld' },
    blockAt: position => position.y < 64 ? { name: 'stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' },
    pathfinder: { setGoal() {} },
  };
  let tries = 0;
  bot.pathfinder.goto = async goal => {
    if (++tries < 3) throw Object.assign(new Error('No path'), { name: 'NoPath' });
    const [passage] = goal.goals;
    bot.entity.position = new Vec3(passage.x, passage.y, passage.z);
  };
  const trace = {};
  assert.match(await executeAction(bot, { action: 'explore', direction: 0 }, { exploreTarget: createExplorer(0) },
    new AbortController().signal, trace), /nearby passage/);
  assert.equal(tries, 3);
  assert.deepEqual(trace.passage.reached, bot.entity.position.toArray());
});

test('unreachable coordinates are avoided locally and named mining tries another block', async () => {
  const origin = new Vec3(0, 64, 0);
  const blocked = new Vec3(6, 64, 0);
  const accessible = new Vec3(1, 64, 0);
  const memory = new AgentMemory();
  const reached = [];
  const bot = {
    entity: { position: origin }, game: { dimension: 'overworld' },
    registry: { blocksByName: { spruce_log: { id: 1 } } },
    pathfinder: {
      async goto(goal) {
        reached.push(goal.pos ?? 'path');
        if (goal.pos?.equals(blocked)) {
          const error = new Error('No path to the goal!');
          error.name = 'NoPath';
          throw error;
        }
      },
      setGoal() {},
      bestHarvestTool() {},
    },
    findBlocks: () => [blocked, accessible],
    blockAt: position => ({ name: 'spruce_log', position, canHarvest: () => true }),
    canSeeBlock: () => true, canDigBlock: () => true,
    async dig(block) { reached.push(block.position); },
    entities: {},
  };
  const signal = new AbortController().signal;
  const act = action => executeAction(bot, action, { memory }, signal);
  await assert.rejects(act({ action: 'move', x: 25, z: 0 }), /before reaching the target/);
  await assert.rejects(act({ action: 'move', x: 26, z: 0 }), /Recently failed to reach/);
  assert.equal(await act({ action: 'mine', item: 'spruce_log' }), 'Mined spruce_log.');
  assert.equal(await act({ action: 'mine', item: 'spruce_log' }), 'Mined spruce_log.');
  assert.deepEqual(reached, ['path', accessible, accessible]);
  await assert.rejects(act({ action: 'mine', x: blocked.x, y: blocked.y, z: blocked.z }), /No path to the goal/);
  assert.equal(memory.blockedRoute('overworld', origin, blocked, 'block'), true);
  assert.equal(memory.blockedRoute('overworld', origin.offset(0, -12, 0), blocked, 'block'), false);
  assert.equal(memory.blockedRoute('overworld', origin, blocked, 'block', Date.now() + 31_000), false);
});

test('move tries a short walkable detour and verifies the original destination', async () => {
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    blockAt: point => point.y < 64 ? { name: 'stone', boundingBox: 'block' } : { name: 'air', boundingBox: 'empty' },
    pathfinder: { setGoal() {} },
  };
  let paths = 0;
  bot.pathfinder.goto = async goal => {
    paths++;
    if (paths === 1) throw Object.assign(new Error('Direct route timed out.'), { name: 'Timeout' });
    bot.entity.position = paths === 2 ? new Vec3(5, 64, 5) : new Vec3(goal.x, 64, goal.z);
  };
  const trace = {};
  assert.equal(await executeAction(bot, { action: 'move', x: 25, z: 0 }, {}, new AbortController().signal, trace), 'Reached (25, 64, 0).');
  assert.equal(paths, 3);
  assert.deepEqual(trace.detour.reached, [5, 64, 5]);
});

test('checkpoint claims are exclusive, failed restores can retry, and saved runs contain no model credentials', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mc-sim-save-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = new Run(readConfig(config()), {
    port: 25568, stateDir: dir, model: { name: 'fixture', key: 'fixture-secret', api: 'responses' },
  });
  const world = join(run.dir, 'world');
  await mkdir(world, { recursive: true });
  await writeFile(join(world, 'level.dat'), 'fixture');
  const [agent] = run.agents;
  agent.deathCount = 1;
  agent.lastDeath = { number: 1, message: 'Cedar drowned', dimension: 'overworld', position: [2, 61, 3] };
  const explore = createExplorer(0);
  const memory = new AgentMemory();
  memory.observe({ dimension: 'overworld', blocks: [{ name: 'chest', position: [5, 65, 2] }] });
  const first = explore({ x: 0, z: 0 }, 'overworld');
  agent.checkpointPlanner = () => ({ attempt: 11, recent: [], memory: memory.checkpoint(), exploration: explore.checkpoint() });
  await saveCheckpoint(dir, run.checkpoint());
  const saved = join(dir, '.saved', run.id + '.json');
  assert.doesNotMatch(await readFile(saved, 'utf8'), /fixture-secret/);
  const concurrent = await Promise.allSettled([claimCheckpoint(dir, run.id), claimCheckpoint(dir, run.id)]);
  const [claim] = concurrent.filter(result => result.status === 'fulfilled').map(result => result.value);
  assert.equal(concurrent.filter(result => result.status === 'rejected').length, 1);
  assert.equal(claim.checkpoint.config.world.resolvedSeed, run.config.world.resolvedSeed);
  assert.equal(claim.checkpoint.agents[agent.id].planner.attempt, 11);
  const restoredRun = new Run(claim.checkpoint.config, { port: 25568, stateDir: dir, model: run.model, checkpoint: claim.checkpoint });
  assert.equal(restoredRun.agents[0].deathCount, 1);
  assert.deepEqual(restoredRun.agents[0].lastDeath, agent.lastDeath);
  assert.deepEqual(new AgentMemory(claim.checkpoint.agents[agent.id].planner.memory).snapshot('overworld').landmarks[0].position, [5, 65, 2]);
  const restoredExplorer = createExplorer(undefined, claim.checkpoint.agents[agent.id].planner.exploration);
  assert.deepEqual(restoredExplorer(first, 'overworld'), explore(first, 'overworld'));
  await recoverCheckpoints(dir);
  assert.deepEqual(await listCheckpoints(dir), []);
  await claim.finish(false);
  assert.equal((await listCheckpoints(dir))[0].id, run.id);
  await rename(saved, saved + '.2147483647.' + randomUUID() + '.restoring');
  await recoverCheckpoints(dir);
  await (await claimCheckpoint(dir, run.id)).finish(true);
  assert.deepEqual(await listCheckpoints(dir), []);
});

test('world seeds use the Java numeric and text forms', () => {
  assert.equal(minecraftSeed('0'), '0');
  assert.equal(minecraftSeed('-9223372036854775808'), '-9223372036854775808');
  assert.equal(minecraftSeed('hello'), '99162322');
  const random = readConfig(config()).world.resolvedSeed;
  assert.equal(String(BigInt.asIntN(64, BigInt(random))), random);
  const input = config();
  input.world = { mode: 'seeded', seed: 'hello' };
  assert.equal(readConfig(input).world.resolvedSeed, '99162322');
});

test('run settings validate independently selected goals, PvP and instructions', () => {
  const input = config();
  input.pvp = { enabled: true, graceSeconds: 45 };
  input.goals = ['end', 'nether', 'trident', 'end'];
  assert.deepEqual(readConfig(input).goals, ['end', 'nether', 'trident']);
  assert.deepEqual(readConfig(input).pvp, { enabled: true, graceSeconds: 45 });
  input.pvp.graceSeconds = 1.5;
  assert.throws(() => readConfig(input), /Grace period/);
  input.pvp.graceSeconds = 0;
  input.teams[0].agents[0].instructions = 'First find a village.';
  assert.throws(() => readConfig(input), /Configure a model/);
  assert.equal(readConfig(input, { modelReady: true }).teams[0].agents[0].instructions, 'First find a village.');
  input.goals = ['constructor'];
  assert.throws(() => readConfig(input, { modelReady: true }), /goal flag/);
});

test('enemy kills require PvP and two teams, while diamond and bread stand alone', () => {
  const input = config();
  input.goals = ['diamond', 'bread'];
  assert.deepEqual(readConfig(input).goals, ['diamond', 'bread']);
  input.goals.push('enemy_kill');
  assert.throws(() => readConfig(input), /requires PvP and at least two teams/);
  input.pvp.enabled = true;
  assert.deepEqual(readConfig(input).goals, ['diamond', 'bread', 'enemy_kill']);
  input.teams.pop();
  assert.throws(() => readConfig(input), /requires PvP and at least two teams/);
});

test('flower gifting requires a rival team and works with PvP off', () => {
  const input = config();
  input.goals = ['give_flower'];
  assert.equal(input.pvp.enabled, false);
  assert.deepEqual(readConfig(input).goals, ['give_flower']);
  input.teams.pop();
  assert.throws(() => readConfig(input), /at least two teams/);
});

test('the new survival goals work alone and the built-in policy pursues each one', () => {
  const input = config();
  input.teams.pop();
  const goals = ['craft_iron_sword', 'equip_gold_boots', 'die_to_iron_golem'];
  input.goals = goals;
  assert.deepEqual(readConfig(input).goals, goals);
  const state = {
    items: {}, nearby: [], chatChannels: [], teammates: [], dimension: 'overworld',
    blocks: [{ name: 'crafting_table' }], health: 20, food: 20, pvp: { status: 'off' },
  };
  const decide = (goal, world) => survivalDecision({}, { ...state, ...world, pendingGoals: [goal] }, [], 2);
  assert.deepEqual(decide('craft_iron_sword', { items: { iron_sword: 1, iron_ingot: 2, stick: 1 } }),
    { action: 'craft', item: 'iron_sword' });
  assert.deepEqual(decide('craft_iron_sword', {
    items: { stone_pickaxe: 1, raw_iron: 1, coal: 1 }, blocks: [{ name: 'furnace' }],
  }), { action: 'smelt', item: 'raw_iron', fuel: 'coal' });
  assert.deepEqual(decide('equip_gold_boots', { items: { golden_boots: 1 } }),
    { action: 'equip', item: 'golden_boots', slot: 'feet' });
  assert.deepEqual(decide('equip_gold_boots', { items: { gold_ingot: 4 } }),
    { action: 'craft', item: 'golden_boots' });
  assert.deepEqual(decide('equip_gold_boots', {
    items: { iron_pickaxe: 1 }, blocks: [{ name: 'deepslate_gold_ore' }],
  }), { action: 'mine', item: 'deepslate_gold_ore' });
  assert.deepEqual(decide('die_to_iron_golem', { nearby: [{ name: 'iron_golem', id: 7 }] }),
    { action: 'attack', entity: 7 });
});

test('all twenty goals can be selected and the built-in policy can act on the new goals', () => {
  const input = config();
  input.goals = Object.keys(goalFlags);
  input.pvp.enabled = true;
  assert.equal(input.goals.length, 20);
  assert.deepEqual(input.goals.map(goal => goalDetails[goal].points), Array.from({ length: 20 }, (_, index) => index + 1));
  assert.deepEqual(readConfig(input).goals, input.goals);
  const state = {
    items: {}, nearby: [], blocks: [], chatChannels: [], teammates: [], dimension: 'overworld',
    health: 20, food: 20, pvp: { status: 'off' },
  };
  const cases = {
    obtain_log: [{ blocks: [{ name: 'oak_log' }] }, { action: 'mine', item: 'oak_log' }],
    craft_crafting_table: [{ items: { oak_planks: 4 } }, { action: 'craft', item: 'crafting_table' }],
    defeat_zombie: [{ nearby: [{ id: 8, name: 'zombie' }] }, { action: 'attack', entity: 8 }],
    craft_campfire: [{
      items: { oak_log: 3, stick: 3, coal: 1 }, blocks: [{ name: 'crafting_table' }],
    }, { action: 'craft', item: 'campfire' }],
    equip_shield: [{ items: { shield: 1 } }, { action: 'equip', item: 'shield', slot: 'off-hand' }],
    fill_water_bucket: [{
      items: { bucket: 1 }, blocks: [{ name: 'water', properties: { level: '0' }, position: [4, 63, 5] }],
    }, { action: 'use', item: 'bucket', x: 4, y: 63, z: 5 }],
    obtain_emerald: [{
      items: { iron_pickaxe: 1 }, blocks: [{ name: 'emerald_ore' }],
    }, { action: 'mine', item: 'emerald_ore' }],
    equip_iron_armor: [{ items: { iron_helmet: 1 } }, { action: 'equip', item: 'iron_helmet', slot: 'head' }],
    obtain_blaze_rod: [{
      dimension: 'the_nether', nearby: [{ id: 10, name: 'blaze' }],
    }, { action: 'attack', entity: 10 }],
    craft_eye_of_ender: [{ items: { ender_pearl: 1, blaze_powder: 1 } }, { action: 'craft', item: 'ender_eye' }],
  };
  for (const [goal, [world, expected]] of Object.entries(cases)) {
    assert.deepEqual(survivalDecision({}, { ...state, ...world, pendingGoals: [goal] }, [], 2), expected, goal);
  }
});

test('built-in agents eat bread and mine diamond ore when those are the goals', () => {
  const state = {
    items: { bread: 1, iron_pickaxe: 1 }, nearby: [], chatChannels: [], teammates: [],
    blocks: [{ name: 'deepslate_diamond_ore' }], dimension: 'overworld',
    food: 19, health: 20, pvp: { status: 'off' },
  };
  assert.deepEqual(survivalDecision({}, { ...state, pendingGoals: ['bread'] }, [], 2), { action: 'eat', item: 'bread' });
  assert.deepEqual(survivalDecision({}, { ...state, pendingGoals: ['diamond'] }, [], 2),
    { action: 'mine', item: 'deepslate_diamond_ore' });
  const crops = [
    { name: 'wheat', position: [1, 64, 2], properties: { age: '3' } },
    { name: 'wheat', position: [2, 64, 2], properties: { age: '7' } },
  ];
  assert.deepEqual(survivalDecision({}, { ...state, items: {}, blocks: crops, pendingGoals: ['bread'] }, [], 2),
    { action: 'mine', item: 'wheat', x: 2, y: 64, z: 2 });
});

test('pause excludes elapsed time from PvP grace', () => {
  let now = 400;
  const clock = new ActiveClock(() => now);
  clock.resume();
  now = 1900;
  clock.pause();
  now = 21_000;
  assert.equal(clock.elapsed(), 1500);
  clock.resume();
  now += 2500;
  assert.equal(clock.elapsed(), 4000);
});

test('agents see the same grace countdown and PvP status as the dashboard', () => {
  let now = 0;
  const input = config();
  input.pvp = { enabled: true, graceSeconds: 15 };
  const run = new Run(readConfig(input), { port: 25568, stateDir: '.', model: null });
  run.clock = new ActiveClock(() => now);
  const agent = run.agentContext(run.agents[0]);
  run.clock.resume();
  now = 4100;
  assert.deepEqual(agent.pvp(), { status: 'grace', remainingSeconds: 11 });
  assert.deepEqual(agent.pvp(), run.snapshot().pvp);
  run.clock.pause();
  now = 25_000;
  assert.deepEqual(agent.pvp(), { status: 'grace', remainingSeconds: 11 });
  run.pvpActive = true;
  assert.deepEqual(agent.pvp(), { status: 'active', remainingSeconds: 0 });
  run.config.pvp.enabled = false;
  assert.deepEqual(agent.pvp(), { status: 'off', remainingSeconds: 0 });
});

test('built-in agents prepare for nearby opponents during grace and attack only after it ends', () => {
  const state = {
    items: { stone_sword: 1, stone_pickaxe: 1 }, nearby: [{ type: 'player', player: 'Rival', distance: 5, id: 22 }],
    pendingGoals: [], chatChannels: [], teammates: [], dimension: 'overworld', health: 20, food: 20, blocks: [],
  };
  const decision = pvp => survivalDecision({}, { ...state, pvp }, [], 15);
  assert.deepEqual(decision({ status: 'grace', remainingSeconds: 20 }), { action: 'equip', item: 'stone_sword' });
  assert.deepEqual(decision({ status: 'grace', remainingSeconds: 21 }), { action: 'explore' });
  assert.deepEqual(decision({ status: 'active', remainingSeconds: 0 }), { action: 'attack', entity: 22 });
  assert.deepEqual(decision({ status: 'off', remainingSeconds: 0 }), { action: 'explore' });
});

test('goals come from observed dimension and inventory', () => {
  const bot = { game: { dimension: 'the_nether' }, inventory: { items: () => [
    { name: 'bread' }, { name: 'trident' }, { name: 'diamond' },
  ] } };
  assert.deepEqual(observedGoals(bot), ['nether', 'trident', 'diamond']);
  bot.game.dimension = 'minecraft:the_end';
  assert.deepEqual(observedGoals(bot), ['end', 'trident', 'diamond']);
});

test('the public scoreboard updates for every team while individual goals stay separate', () => {
  const input = config();
  input.chat = { team: false, all: false };
  const run = new Run(readConfig(input), { port: 25568, stateDir: '.', model: null });
  run.phase = 'running';
  const [cedar, ember] = run.agents;
  const initial = run.agentContext(cedar).scoreboard();
  assert.ok(initial.teams.every(team => team.completedGoals.length === 0));
  const bot = { entity: {}, game: { dimension: 'the_nether' } };
  cedar.connected = ember.connected = true;
  run.observe(cedar, bot);
  assert.deepEqual(run.agentContext(cedar).pendingGoals(), ['trident']);
  assert.deepEqual(run.agentContext(ember).pendingGoals(), ['nether', 'trident']);
  assert.equal(run.snapshot().teams[0].progress.nether.agent, 'Cedar');
  const publicScore = run.agentContext(cedar).scoreboard();
  assert.deepEqual(publicScore, {
    goals: ['nether', 'trident'],
    goalDetails: { nether: goalDetails.nether, trident: goalDetails.trident },
    teams: [{ id: 'team-1', name: 'Amber', score: 16, completedGoals: ['nether'] },
      { id: 'team-2', name: 'Blue', score: 0, completedGoals: [] }],
  });
  for (const agent of run.agents) {
    const context = run.agentContext(agent);
    assert.deepEqual(context.scoreboard(), publicScore);
    assert.deepEqual(context.chatChannels, []);
    assert.equal(context.flowerCooldown(), undefined);
  }
  assert.deepEqual(initial.teams[0].completedGoals, []);
  run.observe(ember, bot);
  assert.deepEqual(run.agentContext(ember).pendingGoals(), ['trident']);
  assert.equal(run.snapshot().teams[0].progress.nether.agent, 'Cedar');
  assert.deepEqual(run.agentContext(ember).scoreboard(), publicScore);
});

test('flower points share one active-play cooldown per team and preserve legacy checkpoint credit', () => {
  const input = config();
  input.goals = ['give_flower', 'nether'];
  let now = 0;
  const run = new Run(readConfig(input), { port: 25568, stateDir: '.', model: null });
  run.phase = 'running';
  run.clock = new ActiveClock(() => now);
  run.clock.resume();
  const [cedar, ember, brook] = run.agents;
  for (const agent of run.agents) agent.connected = true;
  const ready = agent => run.agentContext(agent).flowerCooldown().remainingSeconds;
  run.completeGoal(cedar, 'give_flower');
  run.completeGoal(ember, 'give_flower');
  assert.deepEqual([ready(cedar), ready(ember), ready(brook)], [60, 60, 0]);
  assert.deepEqual(run.agentContext(ember).pendingGoals(), ['nether']);
  assert.deepEqual(run.snapshot().teams.map(team => team.score), [4, 0]);

  now = 10_000;
  run.completeGoal(brook, 'give_flower');
  run.completeGoal(ember, 'nether');
  run.clock.pause();
  now += 100_000;
  assert.deepEqual([ready(cedar), ready(brook)], [50, 60]);
  run.clock.resume();
  now += 49_999;
  run.completeGoal(ember, 'give_flower');
  assert.deepEqual(run.snapshot().teams.map(team => team.score), [20, 4]);
  now += 1;
  assert.deepEqual(run.agentContext(ember).pendingGoals(), ['give_flower']);
  run.completeGoal(ember, 'give_flower');
  assert.deepEqual(run.snapshot().teams.map(team => team.score), [24, 4]);
  assert.equal(run.snapshot().teams[0].progress.give_flower.count, 2);

  const checkpoint = structuredClone(run.checkpoint());
  delete checkpoint.progress['team-2'].give_flower.count;
  checkpoint.agents[brook.id].achievedGoals.push('give_flower');
  const restored = new Run(run.config, { port: 25568, stateDir: '.', model: null, checkpoint });
  assert.deepEqual(restored.snapshot().teams, run.snapshot().teams.map(team => team.id === 'team-2'
    ? { ...team, progress: checkpoint.progress[team.id] } : team));
  assert.deepEqual(restored.agentContext(brook).flowerCooldown(), { remainingSeconds: 10 });
  restored.clock.past += 10_000;
  restored.phase = 'running';
  const restoredBrook = restored.agents.find(agent => agent.id === brook.id);
  restoredBrook.connected = true;
  assert.ok(restored.agentContext(restoredBrook).pendingGoals().includes('give_flower'));
  restored.completeGoal(restoredBrook, 'give_flower');
  assert.equal(restored.snapshot().teams[1].score, 8);
});

test('an agent keeps its own landmarks and setbacks and finds unproductive routes', () => {
  const memory = new AgentMemory();
  const portal = { name: 'nether_portal', position: [32, 64, 12], dimension: 'overworld' };
  memory.observe({ dimension: 'overworld', blocks: [portal, { name: 'stone', position: [0, 64, 0] }] });
  const sample = (x, inventory = '{}') => ({ position: [x, 64, 0], inventory, dimension: 'overworld' });
  const find = { action: 'find', item: 'obsidian' };
  assert.equal(memory.record(find, sample(0), sample(0), 'No obsidian within 32 blocks.', true), null);
  assert.match(memory.record(find, sample(0), sample(0), 'No obsidian within 32 blocks.', true), /Stuck on find obsidian/);
  const move = { action: 'move' };
  const loop = [0, 8, 0, 8, 0, 8];
  const reasons = loop.slice(1).map((x, index) => memory.record(move, sample(loop[index]), sample(x), 'Reached target.', true));
  assert.deepEqual(reasons.slice(0, -1), [null, null, null, null]);
  assert.match(reasons.at(-1), /Route loop/);
  assert.match(memory.record(move, sample(0), sample(4), 'Movement stalled.', false), /Movement stalled/);
  for (let index = 0; index < 8; index++) {
    assert.equal(memory.record(move, sample(0, String(index)), sample(8, String(index + 1)), 'Reached target.', true), null);
  }
  const recall = memory.snapshot('overworld');
  assert.deepEqual(recall.landmarks, [portal]);
  assert.ok(recall.setbacks.some(setback => setback.action === 'find obsidian' && setback.attempts === 2));
  assert.deepEqual(new AgentMemory().snapshot('overworld'), { landmarks: [], setbacks: [], emptyScans: [] });
});

test('private coordination and public bluffing stay in separate chat histories', () => {
  const input = config();
  input.chat.all = true;
  const run = new Run(readConfig(input), { port: 25568, stateDir: '.', model: null });
  run.phase = 'running';
  const [cedar, ember, brook] = run.agents;
  const privatePlan = { sender: 'Cedar', text: 'I found a portal east of spawn. Can you bring flint and steel?', secondsAgo: 0 };
  const publicBluff = { sender: 'Cedar', text: 'We are heading west.', secondsAgo: 0 };
  run.sendChat(cedar, 'team', privatePlan.text);
  run.sendChat(cedar, 'all', publicBluff.text);
  run.sendChat(brook, 'team', 'Look for a village.');
  assert.deepEqual(run.agentContext(ember).messages(), { team: [privatePlan], all: [publicBluff] });
  assert.deepEqual(run.agentContext(brook).messages(), {
    team: [{ sender: 'Brook', text: 'Look for a village.', secondsAgo: 0 }], all: [publicBluff],
  });
  assert.deepEqual(run.snapshot().chat.map(message => message.channel), ['team', 'all', 'team']);
  for (let message = 0; message < 251; message++) run.sendChat(brook, 'all', 'Public update ' + message);
  assert.deepEqual(run.agentContext(ember).messages().team, [privatePlan]);
  assert.equal(run.snapshot().chat.filter(message => message.channel === 'all').length, 250);
  assert.equal(run.snapshot().chat.filter(message => message.channel === 'team').length, 2);
  run.config.chat.all = false;
  assert.throws(() => run.sendChat(cedar, 'all', 'hello'), /disabled/);
  run.config.chat.team = false;
  assert.deepEqual(run.agentContext(ember).messages(), { team: [], all: [] });
});

test('blank agent instructions add zero operator guidance', () => {
  const blank = decisionMessages('', { pendingGoals: ['nether'] });
  const guided = decisionMessages('Explore the rivers first.', { pendingGoals: ['nether'] });
  assert.equal(blank.length, 2);
  assert.equal(guided.length, 3);
  assert.match(guided[1].content, /Explore the rivers first/);
  assert.equal(blank.at(-1).content, guided.at(-1).content);
  const teamPrompt = (chatChannels, teammates) => decisionMessages('', { chatChannels, teammates })[0].content;
  assert.match(teamPrompt([], []), /scoreboard is public and read-only.*even with chat disabled/);
  assert.match(teamPrompt(['team'], ['Ember']), /Pursue useful work independently by default/);
  assert.match(teamPrompt(['team'], ['Ember']), /Divide work through ordinary team chat/);
  assert.doesNotMatch(teamPrompt(['all'], ['Ember']), /Divide work through ordinary team chat/);
  assert.doesNotMatch(teamPrompt(['team'], []), /Divide work through ordinary team chat/);
  assert.equal(modelFromEnvironment({ MC_SIM_MODEL: 'local', MC_SIM_MODEL_URL: 'http://127.0.0.1:11434/v1' }).url.pathname, '/v1/chat/completions');
});

test('model attacks require a target from the current observation', async t => {
  let attack = { action: 'attack' };
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: JSON.stringify(attack) } }],
  }));
  const model = { name: 'fixture', url: new URL('http://127.0.0.1/chat/completions') };
  const state = { attackTargets: [{ id: 7, name: 'cow' }] };
  const decide = () => modelDecision(model, '', state, new AbortController().signal);
  await assert.rejects(decide(), /attack needs a numeric entity ID/);
  attack = { action: 'attack', entity: 9 };
  await assert.rejects(decide(), /target 9 is unavailable/);
  attack = { action: 'attack', entity: '7' };
  assert.deepEqual(await decide(), { action: 'attack', entity: 7 });
});

test('model agents receive an explicit trigger for each pending flag', () => {
  const prompt = pendingGoals => decisionMessages('', { pendingGoals })[0].content;
  const all = prompt(Object.keys(goalFlags));
  for (const goal of Object.keys(goalFlags)) assert.match(all, new RegExp('^' + goal + ': .+', 'm'));
  const selected = prompt(['nether', 'end', 'trident']);
  assert.match(selected, /^nether: .*Nether dimension/m);
  assert.match(selected, /^end: .*End dimension/m);
  assert.match(selected, /^trident: .*trident.*inventory/m);
  assert.doesNotMatch(selected, /^diamond:/m);
  assert.doesNotMatch(prompt([]), /Flag completion rules/);
});

test('OpenAI selection lists supported models and uses the selected model for decisions', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.origin, 'https://api.openai.com');
    assert.equal(options.headers.authorization, 'Bearer fake-test-key');
    requests.push(String(url.pathname));
    if (url.pathname === '/v1/models') return Response.json({
      data: ['gpt-6.2-sol', 'gpt-6-luna', 'gpt-image-2.6', 'gpt-6-cyber', 'gpt-4', 'gpt-6-luna'].map(id => ({ id })),
    });
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'gpt-6-luna');
    assert.equal(body.store, false);
    assert.equal(body.input.at(-1).content, '{"pendingGoals":["nether"]}');
    assert.match(body.input[0].content, /Include an "objective" string/);
    assert.match(body.input[0].content, /Team chat \(messages\.team\) is private/);
    return Response.json({ output: [
      { type: 'reasoning' },
      { type: 'message', content: [{
        type: 'output_text', text: JSON.stringify({
          action: 'explore', objective: '  Find a ruined portal ', strategy: '  Look along the river.\n  ', planChange: ' The forest route was blocked. ',
        }),
      }] },
    ] });
  });
  const openAI = openAIFromEnvironment({ MC_SIM_OPENAI_API_KEY: 'fake-test-key' });
  assert.deepEqual(await openAI.list(), ['gpt-6.2-sol', 'gpt-6-luna']);
  await assert.rejects(selectController({ provider: 'openai', model: 'gpt-image-2.6' }, null, openAI), /available models/);
  const selected = await selectController({ provider: 'openai', model: 'gpt-6-luna' }, null, openAI);
  const decision = await modelDecision(selected, '', { pendingGoals: ['nether'] }, new AbortController().signal);
  assert.deepEqual(decision, { action: 'explore', objective: 'Find a ruined portal', strategy: 'Look along the river.', planChange: 'The forest route was blocked.' });
  assert.deepEqual(requests, ['/v1/models', '/v1/responses']);
});

test('built-in and configured controllers preserve the previous defaults', async () => {
  const configured = { name: 'old-controller' };
  assert.equal(await selectController(undefined, configured, null), configured);
  assert.equal(await selectController({ provider: 'builtin' }, configured, null), null);
  assert.equal(await selectController({ provider: 'configured' }, configured, null), configured);
  await assert.rejects(selectController({ provider: 'openai', model: 'gpt-6-luna' }, configured, null), /MC_SIM_OPENAI_API_KEY/);
});

test('model decisions can contain ordered plans and observe after the rate wait', async t => {
  let position = [0, 64, 0];
  const steps = [{ action: 'mine', item: 'oak_log' }, { action: 'craft', item: 'oak_planks' }];
  let result = { steps, strategy: 'Get wood for tools.' };
  const model = {
    api: 'responses', name: 'fixture', url: 'http://127.0.0.1/responses',
    rate: {
      async wait() { position = [4, 64, 0]; },
      succeeded() {},
    },
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const body = JSON.parse(options.body);
    assert.deepEqual(JSON.parse(body.input.at(-1).content).position, [4, 64, 0]);
    return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] });
  });
  const decide = () => modelDecision(model, '', () => ({ position }), new AbortController().signal);
  assert.deepEqual(await decide(), result);
  result = { steps: Array.from({ length: 5 }, () => ({ action: 'wait' })) };
  await assert.rejects(decide(), /invalid plan/);
});

test('OpenAI agents share the server retry delay and resume without pacing', async t => {
  let now = 1_000;
  let calls = 0;
  const rate = new OpenAIRate(() => now);
  const model = { api: 'responses', name: 'fixture', url: 'http://127.0.0.1/responses', rate };
  const active = new AbortController();
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    const headers = { 'x-ratelimit-limit-requests': '10' };
    if (calls === 1) return Response.json({ error: { code: 'rate_limit_exceeded', type: 'requests' } }, {
      status: 429, headers: { ...headers, 'retry-after': '6' },
    });
    return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: '{"action":"wait"}' }] }] }, { headers });
  });

  await assert.rejects(modelDecision(model, '', {}, active.signal), /request rate limit reached/);
  const otherAgent = new AbortController();
  const waiting = modelDecision(model, '', {}, otherAgent.signal);
  otherAgent.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(calls, 1);
  assert.equal(rate.retryAt, now + 6_000);
  now = rate.retryAt;
  const decide = () => modelDecision(model, '', {}, AbortSignal.timeout(500));
  assert.deepEqual(await Promise.all([decide(), decide()]), [{ action: 'wait' }, { action: 'wait' }]);
  assert.deepEqual(await decide(), { action: 'wait' });
  assert.equal(calls, 4);
});

test('OpenAI quota errors block further requests for the run', async t => {
  let calls = 0;
  const run = new Run(readConfig(config()), {
    port: 25568, stateDir: '.', model: { api: 'responses', name: 'fixture', url: 'http://127.0.0.1/responses' },
  });
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return Response.json({ error: { code: 'credit_balance_exhausted', type: 'insufficient_quota' } }, { status: 429 });
  });
  const signal = new AbortController().signal;
  await assert.rejects(modelDecision(run.agentModel, '', {}, signal), /quota or spend limit/);
  await assert.rejects(modelDecision(run.agentModel, '', {}, signal), /quota or spend limit/);
  assert.equal(calls, 1);
});
