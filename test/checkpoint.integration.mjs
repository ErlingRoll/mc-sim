import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { defaults, readConfig } from '../config.mjs';
import { launchDashboard } from '../monitor.mjs';
import { Run } from '../run.mjs';

async function until(read, description, timeout = 22_000) {
  const end = performance.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(100);
  } while (performance.now() < end);
  assert.fail('Timed out: ' + description);
}

const state = async app => (await fetch(app.origin + '/api/state?inventory=agent-1')).json();
const control = (app, action, body = {}) => fetch(app.origin + '/api/' + action, {
  method: 'POST', headers: { origin: app.origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
});

async function checked(app, action, body) {
  const response = await control(app, action, body);
  const result = await response.json();
  assert.ok(response.ok, result.error);
  return result;
}

test('a checkpoint restores the same simulation paused across launcher restarts', { timeout: 220_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mc-sim-resume-test-'));
  const minecraftPort = Number(process.env.MC_SIM_TEST_PORT || '25579');
  const observations = [];
  const speech = 'I will keep a record of this landmark.';
  const fixture = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks));
    const observation = JSON.parse(messages.at(-1).content);
    observations.push(observation);
    const plan = observation.messages.team.some(message => message.text === speech) ? { action: 'wait' } :
      { steps: [{ action: 'chat', channel: 'team', text: speech }, { action: 'wait' }], objective: 'Record landmarks' };
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(plan) } }] }));
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const model = { name: 'fictional', key: 'fixture-local-key', url: new URL('http://127.0.0.1:' + fixture.address().port + '/chat/completions') };
  const input = structuredClone(defaults);
  input.teams = [{ name: 'Amber', agents: [{ name: 'Cedar', instructions: 'Record landmarks.' }] }];
  input.goals = ['diamond'];
  input.pvp = { enabled: true, graceSeconds: 15 };
  const original = new Run(readConfig(input, { modelReady: true }), { port: minecraftPort, stateDir: dir, model });
  const dashboards = [];
  const open = async configured => {
    const app = await launchDashboard({ port: 0, minecraftPort, stateDir: dir, model: configured });
    dashboards.push(app);
    return app;
  };
  t.after(async () => {
    for (const app of dashboards.reverse()) await app.close();
    await original.exclusive(() => original.finish('stopped'));
    await new Promise(resolve => fixture.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  await original.start();
  assert.equal(original.phase, 'running', original.error);
  await original.minecraft.batch([
    'gamerule doMobSpawning false',
    'execute at SimAgent1 run fill ~-4 180 ~-4 ~4 180 ~4 minecraft:stone',
    'execute at SimAgent1 run tp SimAgent1 ~ 181 ~',
    'execute at SimAgent1 run setblock ~1 ~ ~ minecraft:chest',
  ]);
  const earlierLandmark = await until(() => observations.at(-1)?.memory.landmarks.find(block => block.name === 'chest'), 'agent remembers a chest');
  await original.minecraft.batch([
    'execute at SimAgent1 run fill ~46 180 ~-4 ~54 180 ~4 minecraft:stone',
    'execute at SimAgent1 run tp SimAgent1 ~50 181 ~',
    'execute at SimAgent1 run setblock ~1 ~ ~ minecraft:furnace',
    'give SimAgent1 minecraft:diamond 2',
  ]);
  const atCheckpoint = await until(() => observations.at(-1)?.items.diamond === 2 && observations.at(-1), 'inventory and new position observed');
  await until(() => original.snapshot().teams[0].progress.diamond, 'goal recorded');
  assert.equal(atCheckpoint.blocks.some(block => block.name === 'chest'), false);
  await original.exclusive(() => original.setTickRate(29));
  await original.exclusive(() => original.pause());
  const before = original.snapshot();
  assert.equal(before.pvp.status, 'grace');
  await original.exclusive(() => original.save());
  const countAtSave = observations.length;

  const unavailable = await open(null);
  const failed = await control(unavailable, 'restore', { id: original.id });
  assert.equal(failed.status, 409);
  assert.match((await failed.json()).error, /Configure fictional/);
  assert.equal((await state(unavailable)).savedRuns[0].id, original.id);
  await unavailable.close();

  const first = await open(model);
  assert.equal((await state(first)).run, null);
  assert.equal((await checked(first, 'restore', { id: original.id })).id, original.id);
  const reopened = await until(async () => {
    const dashboard = await state(first);
    return dashboard.run?.phase === 'paused' && dashboard.run;
  }, 'saved world restored paused');
  assert.equal(reopened.seed, before.seed);
  assert.equal(reopened.elapsedMs, before.elapsedMs);
  assert.equal(reopened.tickRate, 29);
  assert.deepEqual(reopened.pvp, before.pvp);
  assert.deepEqual(reopened.teams, before.teams);
  assert.deepEqual(reopened.chat, before.chat);
  assert.equal(reopened.agents[0].objective, 'Record landmarks');
  await delay(500);
  assert.equal(observations.length, countAtSave, 'restoring stays paused until resumed');

  await checked(first, 'resume');
  const firstObservation = await until(() => observations[countAtSave], 'agent replans in restored world');
  assert.deepEqual(firstObservation.position, atCheckpoint.position);
  assert.equal(firstObservation.items.diamond, 2);
  assert.ok(firstObservation.blocks.some(block => block.name === 'furnace'));
  assert.ok(firstObservation.memory.landmarks.some(block => block.name === 'chest' &&
    block.position.join('/') === earlierLandmark.position.join('/')));
  assert.deepEqual(firstObservation.pendingGoals, []);
  assert.deepEqual(firstObservation.scoreboard.teams.map(team => team.completedGoals),
    before.teams.map(team => before.goals.filter(goal => team.progress[goal])));
  assert.equal(firstObservation.objective, 'Record landmarks');
  await until(async () => (await state(first)).run?.pvp.status === 'active', 'saved grace period expires after play resumes');

  await checked(first, 'save-exit');
  await until(async () => {
    try { await state(first); return false; } catch { return true; }
  }, 'save and exit closes the launcher');
  const second = await open(model);
  assert.equal((await state(second)).savedRuns[0].id, original.id);
  await checked(second, 'restore', { id: original.id });
  const secondReopen = await until(async () => {
    const dashboard = await state(second);
    return dashboard.run?.phase === 'paused' && dashboard.run;
  }, 'run restored a second time');
  assert.equal(secondReopen.pvp.status, 'active');
  await second.close();
  const finalLauncher = await open(model);
  const finalSave = (await state(finalLauncher)).savedRuns[0];
  assert.equal(finalSave.id, original.id);
  assert.equal(finalSave.elapsedMs, secondReopen.elapsedMs);
  const events = (await readFile(join(original.dir, 'events.ndjson'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(events.filter(event => event.type === 'world').length, 1);
  assert.equal(events.filter(event => event.type === 'saved').length, 3);
  assert.equal(events.filter(event => event.type === 'restored').length, 2);
  const attempts = events.filter(event => event.type === 'agent-plan').map(event => event.attempt);
  assert.ok(attempts.every((attempt, index) => index === 0 || attempt > attempts[index - 1]), 'plan IDs continue across restarts');
});

test('the browser replaces the launcher process and restores the active or selected run', { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mc-sim-browser-restart-'));
  const minecraftPort = Number(process.env.MC_SIM_TEST_PORT || '25579');
  let requests = 0;
  const fixture = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      requests++;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content: '{"action":"wait","objective":"Stand by"}' } }] }));
    });
  });
  const portReservation = createServer();
  fixture.listen(0, '127.0.0.1');
  portReservation.listen(0, '127.0.0.1');
  await Promise.all([once(fixture, 'listening'), once(portReservation, 'listening')]);
  const port = portReservation.address().port;
  await new Promise(resolve => portReservation.close(resolve));
  const app = { origin: 'http://127.0.0.1:' + port };
  const env = { ...process.env, MC_SIM_MODEL: 'browser-restart-fixture',
    MC_SIM_MODEL_URL: 'http://127.0.0.1:' + fixture.address().port + '/v1',
    MC_SIM_MODEL_KEY: '', MC_SIM_OPENAI_API_KEY: '', OPENAI_API_KEY: '' };
  const children = new Set();
  const boot = () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../monitor.mjs', import.meta.url)),
      '--port', String(port), '--minecraft-port', String(minecraftPort), '--state-dir', dir,
    ], { env, windowsHide: true, stdio: 'ignore' });
    children.add(child);
    child.once('exit', () => children.delete(child));
    return child;
  };
  const status = () => state(app).catch(() => null);
  t.after(async () => {
    const dashboard = await status();
    if (dashboard && ['running', 'paused'].includes(dashboard.run?.phase)) {
      await control(app, 'save-exit');
      await until(async () => !await status(), 'test launcher stops');
    } else if (dashboard) {
      process.kill(dashboard.launcherPid);
    }
    for (const child of children) child.kill();
    await new Promise(resolve => fixture.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  const original = boot();
  const initial = await until(status, 'test launcher listens');
  assert.equal(initial.launcherPid, original.pid);
  assert.equal(initial.canRestartLauncher, true);
  assert.equal((await control(app, 'restart-launcher', { id: 'bad-id' })).status, 409);

  const input = structuredClone(defaults);
  input.teams = [{ name: 'Amber', agents: [{ name: 'Cedar', instructions: '' }] }];
  input.controller = { provider: 'configured' };
  const { id } = await checked(app, 'start', input);
  await until(async () => (await status())?.run?.agents[0].objective === 'Stand by', 'agent gets a plan');
  const gone = once(original, 'exit');
  assert.equal((await checked(app, 'restart-launcher')).id, id);
  await gone;
  const reopened = await until(async () => {
    const dashboard = await status();
    return dashboard?.run?.phase === 'paused' && dashboard;
  }, 'the replacement reopens the current run paused');
  assert.notEqual(reopened.launcherId, initial.launcherId);
  assert.notEqual(reopened.launcherPid, original.pid);
  assert.equal(reopened.minecraftPort, minecraftPort);
  assert.equal(reopened.run.id, id);
  assert.equal(reopened.run.agents[0].objective, 'Stand by');
  const held = requests;
  await delay(350);
  assert.equal(requests, held, 'agents stay paused after a browser restart');

  await checked(app, 'save-exit');
  await until(async () => !await status(), 'replacement can save and exit');
  const idle = boot();
  await until(async () => (await status())?.savedRuns.some(run => run.id === id), 'idle dashboard lists the save');
  await checked(app, 'restart-launcher', { id });
  const chosen = await until(async () => {
    const dashboard = await status();
    return dashboard?.launcherPid !== idle.pid && dashboard?.run?.phase === 'paused' && dashboard;
  }, 'the replacement reopens the selected saved run');
  assert.equal(chosen.run.id, id);
  assert.equal(chosen.run.elapsedMs, reopened.run.elapsedMs);
  assert.equal(requests, held);
});
