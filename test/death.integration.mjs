import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { defaults, readConfig } from '../config.mjs';
import { checkSetup } from '../minecraft.mjs';
import { Run } from '../run.mjs';

async function until(get, description) {
  const end = performance.now() + 10_000;
  do {
    const value = get();
    if (value) return value;
    await delay(100);
  } while (performance.now() < end);
  assert.fail('Timed out: ' + description);
}

test('deaths cancel stale model requests and reach the next plan with Minecraft causes', { timeout: 100_000 }, async t => {
  await checkSetup();
  const afterDeaths = new Map();
  let cedar;
  let brookRequestHeld = false;
  const fixture = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks));
    const state = JSON.parse(messages.at(-1).content);
    if (state.name === 'Cedar') cedar = state;
    else if (!afterDeaths.has(state.deathCount)) afterDeaths.set(state.deathCount, state);
    if (state.name === 'Brook' && !brookRequestHeld) {
      brookRequestHeld = true;
      return;
    }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: '{"action":"wait"}' } }] }));
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const dir = await mkdtemp(join(tmpdir(), 'mc-sim-death-test-'));
  const input = structuredClone(defaults);
  input.teams = [{ name: 'Amber', agents: [{ name: 'Cedar' }] }, { name: 'Blue', agents: [{ name: 'Brook' }] }];
  input.chat = { team: false, all: false };
  input.pvp.enabled = true;
  input.world = { mode: 'seeded', seed: '6040928' };
  const run = new Run(readConfig(input, { modelReady: true }), {
    port: Number(process.env.MC_SIM_TEST_PORT || '25579'), stateDir: dir,
    model: { name: 'fictional', url: new URL('http://127.0.0.1:' + fixture.address().port + '/chat/completions') },
  });
  t.after(async () => {
    await run.exclusive(() => run.finish('stopped'));
    await new Promise(resolve => fixture.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  await run.start();
  assert.equal(run.phase, 'running', run.error);
  await run.minecraft.batch([
    'gamerule doMobSpawning false',
    'execute at SimAgent1 run fill ~-4 180 ~-4 ~4 180 ~4 minecraft:stone',
    'execute at SimAgent1 run tp SimAgent1 ~ 181 ~',
    'execute at SimAgent1 run tp SimAgent2 ~2 ~ ~',
  ]);
  await until(() => brookRequestHeld, 'Brook is waiting for a model response');
  await run.minecraft.batch(['damage SimAgent2 100 minecraft:drown']);
  const first = await until(() => afterDeaths.get(1), 'Brook replans after drowning');
  assert.match(first.lastDeath.message, /Brook drowned/);
  assert.match(first.lastDeath.dimension, /overworld$/);
  assert.ok(Math.abs(first.lastDeath.position[1] - 181) < 0.25, 'recorded death height is near the arena floor');
  assert.match(first.replanReason, /You died and respawned/);
  assert.equal(cedar.lastDeath, null);

  await run.minecraft.batch(['damage SimAgent2 100 minecraft:player_attack by SimAgent1']);
  const second = await until(() => afterDeaths.get(2), 'Brook replans after a rival kills him');
  assert.match(second.lastDeath.message, /Brook was slain by Cedar/);

  await run.exclusive(() => run.finish('stopped'));
  const events = (await readFile(join(run.dir, 'events.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.filter(event => event.type === 'agent-death' && event.agent === 'Brook')
    .map(event => event.death.number), [1, 2]);
  assert.ok(events.some(event => event.type === 'agent-model-error' && event.agent === 'Brook' &&
    event.error === 'The agent died.' && event.interrupted));
});
