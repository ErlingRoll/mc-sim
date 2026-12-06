import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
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

test('vanilla server enforces grace and reports actual chat, plans, health and goals', { timeout: 240_000 }, async t => {
  await checkSetup();
  const observed = new Map();
  const initialPvP = new Map();
  const firstPlanResults = new Map();
  const strategies = { Cedar: 'Search the riverbanks for supplies.', Brook: 'Collect wood for shelter.' };
  const revisedStrategy = 'Work toward the portal after grace.';
  const publicBluff = 'We are heading west.';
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
          { action: 'chat', channel: 'team', text: 'Second step from ' + state.name },
        ],
        strategy: strategies[state.name],
      };
    if (state.name === 'Cedar' && state.pvp.status === 'active') {
      action.strategy = revisedStrategy;
      if (!state.messages.all.some(message => message.sender === 'Cedar')) {
        action = { strategy: revisedStrategy, steps: [
          { action: 'chat', channel: 'all', text: publicBluff },
          { action: 'find', item: 'fixture-unknown-block' },
          { action: 'chat', channel: 'all', text: 'Skipped after the failed step.' },
        ] };
      }
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(action) } }] }));
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  t.after(() => new Promise(resolve => fixture.close(resolve)));
  const input = structuredClone(defaults);
  input.teams[0].agents = [{ name: 'Cedar', instructions: 'Wait near spawn.' }];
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
  const [cedar, brook] = [...run.bots.values()];
  await run.minecraft.batch([
    'gamerule doMobSpawning false',
    'execute at SimAgent1 run fill ~-3 180 ~-3 ~3 180 ~3 minecraft:stone',
    'execute at SimAgent1 run tp SimAgent1 ~ 181 ~',
    'execute at SimAgent1 run tp SimAgent2 ~1 ~ ~',
  ]);
  const hit = () => cedar.attack(cedar.players.SimAgent2.entity);
  await until(() => cedar.players.SimAgent2?.entity?.position.y === 181 && cedar.entity.position.y === 181, 'agents close together');
  hit();
  const before = brook.health;
  await delay(350);
  assert.equal(brook.health, before, 'PvP damage while grace is active');

  await run.minecraft.batch(['execute at SimAgent2 run tp SimAgent2 ~ ~8 ~']);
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
    Cedar: revisedStrategy, Brook: strategies.Brook,
  });
  hit();
  await until(() => brook.health < before, 'PvP damage after grace');
  await until(() => ['Cedar', 'Brook'].every(name => observed.get(name)?.state.messages.all.length), 'models receive public chat');
  for (const name of ['Cedar', 'Brook']) {
    assert.deepEqual(firstPlanResults.get(name).map(step => [step.action, step.success]), [['chat', true], ['chat', true]]);
    assert.deepEqual(observed.get(name).state.messages, {
      team: [{ sender: name, text: 'Fixture message from ' + name }, { sender: name, text: 'Second step from ' + name }],
      all: [{ sender: 'Cedar', text: publicBluff }],
    });
  }
  await until(() => observed.get('Cedar')?.state.previous.some(step => step.action === 'find' && !step.success), 'Cedar sees a failed step');
  assert.deepEqual(run.snapshot().chat.map(message => message.channel), ['team', 'team', 'team', 'team', 'all']);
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
  await run.minecraft.batch(['execute in minecraft:the_nether run tp SimAgent1 0 100 0']);
  await until(() => run.snapshot().teams[0].progress.trident && run.snapshot().teams[0].progress.nether, 'Nether and trident goals');
  assert.equal(run.camera('agent-1', view), null);
  await run.minecraft.batch(['execute in minecraft:the_end run tp SimAgent1 0 100 0']);
  await until(() => run.snapshot().teams[0].progress.end, 'End goal');
  assert.deepEqual(run.snapshot().teams[1].progress, {});
  await run.exclusive(() => run.finish('stopped'));
  assert.equal(run.phase, 'stopped');
  const events = await readFile(join(run.dir, 'events.ndjson'), 'utf8');
  assert.match(events, /"type":"pvp-active"/);
  assert.match(events, /"goal":"end"/);
});
