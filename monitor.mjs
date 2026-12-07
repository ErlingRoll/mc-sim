import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseArgs, parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createCameras } from './camera.mjs';
import { defaults, goalDetails, goalFlags, limits, readConfig, wholeNumber } from './config.mjs';
import { checkSetup, version, runtime } from './minecraft.mjs';
import { modelFromEnvironment, openAIFromEnvironment, selectController } from './model.mjs';
import { Run } from './run.mjs';
import { claimCheckpoint, listCheckpoints, recoverCheckpoints } from './checkpoints.mjs';
import { prepareRelaunch, receiveRelaunch } from './launcher-restart.mjs';

const host = '127.0.0.1';
const staticFiles = new Map(await Promise.all([
  ['/', 'index.html', 'text/html'],
  ['/style.css', 'style.css', 'text/css'],
  ['/team-colors.css', 'team-colors.css', 'text/css'],
  ['/app.js', 'app.js', 'text/javascript'],
  ['/agent-map.js', 'agent-map.js', 'text/javascript'],
  ['/camera.css', 'camera.css', 'text/css'],
].map(async ([path, file, type]) => [path, {
  body: await readFile(new URL('./web/' + file, import.meta.url)), type: type + '; charset=utf-8',
}])));

function send(response, status, type, body) {
  response.writeHead(status, {
    'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  });
  response.end(body);
}

const json = (response, code, body) => send(response, code, 'application/json; charset=utf-8', JSON.stringify(body));

async function readJson(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 150_000) throw new Error('Run settings are too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Send valid JSON settings.');
  }
}

export async function launchDashboard({
  port = 8770, minecraftPort = 25568, stateDir = join(runtime, 'runs'), model = null, openAI = null,
  prepareRestart, restoreId, launcherError = null,
} = {}) {
  const launcherId = randomUUID();
  let current = null;
  let operations = Promise.resolve();
  let closing = false;
  let closeTask;
  let origin;
  let cameras;
  let restoring = Boolean(restoreId);
  const setupError = await checkSetup().then(() => null, error => error.message);
  await recoverCheckpoints(stateDir);

  function exclusive(task) {
    const pending = operations.then(task);
    operations = pending.catch(() => {});
    return pending;
  }

  function start(config, selectedModel, claim) {
    const run = new Run(config, { port: minecraftPort, stateDir, model: selectedModel, checkpoint: claim?.checkpoint });
    current = run;
    run.ready = run.start().then(async () => {
      await claim?.finish(run.phase === 'paused');
    }).catch(async error => {
      await run.exclusive(() => run.finish('failed', error));
      console.error(error);
    });
    return { id: run.id };
  }

  async function restore(id) {
    const claim = await claimCheckpoint(stateDir, id);
    try {
      const { controller, config } = claim.checkpoint;
      let selectedModel = null;
      if (controller.provider === 'openai') {
        selectedModel = await selectController({ provider: 'openai', model: controller.name }, model, openAI);
      } else if (controller.provider === 'configured') {
        if (model?.name !== controller.name) throw new Error('Configure ' + controller.name + ' before restoring this run.');
        selectedModel = model;
      }
      return start(config, selectedModel, claim);
    } catch (error) {
      await claim.finish(false);
      throw error;
    }
  }

  async function handle(request, response) {
    if (request.headers.host !== new URL(origin).host) return json(response, 403, { error: 'Use the loopback dashboard address.' });
    const { pathname: path, searchParams } = new URL(request.url, origin);
    if (await cameras.handle(request, response, path)) return;
    if (request.method === 'GET' && staticFiles.has(path)) {
      const { body, type } = staticFiles.get(path);
      return send(response, 200, type, body);
    }
    if (request.method === 'GET' && path === '/api/state') {
      const inventoryFor = new Set(searchParams.getAll('inventory').slice(0, limits.agents));
      return json(response, 200, {
        version, minecraftPort, setupError, goalFlags, goalDetails, limits,
        defaults: { ...defaults, controller: { provider: model ? 'configured' : 'builtin' } },
        model: model?.name ?? null, openAIReady: Boolean(openAI), run: current?.snapshot(inventoryFor) ?? null,
        savedRuns: await listCheckpoints(stateDir), closing, launcherId, launcherPid: process.pid,
        canRestartLauncher: Boolean(prepareRestart), restoring, launcherError,
      });
    }
    if (request.method === 'GET' && path === '/api/events' && current?.log && !current.logError) {
      response.writeHead(200, {
        'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'attachment; filename="run-' + current.id + '.ndjson"',
      });
      await pipeline(createReadStream(join(current.dir, 'events.ndjson')), response);
      return;
    }
    if (request.method !== 'POST' || !path.startsWith('/api/')) return json(response, 404, { error: 'Page unavailable.' });
    if (request.headers.origin !== origin || request.headers['content-type']?.split(';')[0] !== 'application/json') {
      return json(response, 403, { error: 'Use the controls in the local dashboard.' });
    }
    const action = path.slice('/api/'.length);
    if (action === 'openai-models') {
      if (!openAI) return json(response, 409, { error: 'Add MC_SIM_OPENAI_API_KEY to .env and restart the launcher to list OpenAI models.' });
      try {
        return json(response, 200, { models: await openAI.list() });
      } catch (error) {
        return json(response, 502, { error: error.message });
      }
    }
    if (!['start', 'pause', 'resume', 'stop', 'restart', 'tick', 'save-exit', 'restore', 'restart-launcher'].includes(action)) {
      return json(response, 404, { error: 'Unknown control.' });
    }
    let body, config, rate, selectedModel;
    try {
      body = await readJson(request);
      if (action === 'start') {
        selectedModel = await selectController(body?.controller, model, openAI);
        config = readConfig(body, { modelReady: Boolean(selectedModel) });
      }
      if (action === 'tick') rate = wholeNumber(body?.rate, 'Tick speed', limits.minTickRate, limits.maxTickRate);
    } catch (error) {
      return json(response, 400, { error: error.message });
    }
    try {
      let afterResponse;
      const result = await exclusive(async () => {
        if (closing) throw new Error('The launcher is closing.');
        if (action === 'start' || action === 'restore') {
          if (setupError) throw new Error(setupError);
          if (current && !['stopped', 'failed', 'saved'].includes(current.phase)) throw new Error('Stop the current run first.');
          const run = action === 'restore' ? await restore(body?.id) : start(config, selectedModel);
          launcherError = null;
          return run;
        }
        if (action === 'restart-launcher') {
          if (!prepareRestart) throw new Error('This launcher does not support browser restarts.');
          if (['starting', 'stopping'].includes(current?.phase)) throw new Error('Wait for the current run to finish changing state.');
          await current?.ready;
          const active = ['running', 'paused'].includes(current?.phase);
          const id = active ? current.id : body?.id;
          if (!active && id !== undefined && !(await listCheckpoints(stateDir)).some(run => run.id === id && !run.error)) {
            throw new Error('Choose an available saved run.');
          }
          const replacement = await prepareRestart();
          try {
            if (active) await current.exclusive(() => current.save());
          } catch (error) {
            replacement.cancel();
            throw error;
          }
          closing = true;
          afterResponse = async () => {
            try {
              await close();
            } catch (error) {
              replacement.cancel();
              launcherError = error.message;
              return;
            }
            await replacement.launch(id);
          };
          return { id, launcherId };
        }
        if (!current) throw new Error('Start a run first.');
        if (current.phase !== 'starting') await current.ready;
        if (action === 'restart') {
          await current.exclusive(() => current.finish('stopped'));
          return start(current.config, current.model);
        }
        if (action === 'save-exit') {
          await current.exclusive(() => current.save());
          closing = true;
          afterResponse = close;
          return { id: current.id };
        }
        await current.exclusive(() => {
          if (action === 'pause') return current.pause();
          if (action === 'resume') return current.resume();
          if (action === 'stop') return current.finish('stopped');
          return current.setTickRate(rate);
        });
        return { ok: true };
      });
      if (afterResponse) {
        const exit = () => afterResponse().catch(console.error);
        if (response.destroyed) void exit();
        else response.once('close', exit);
      }
      return json(response, 200, result);
    } catch (error) {
      return json(response, 409, { error: error.message });
    }
  }

  const http = createServer((request, response) => {
    handle(request, response).catch(error => {
      console.error(error);
      if (!response.headersSent && !response.destroyed) json(response, 500, { error: 'Dashboard request failed.' });
      else response.destroy();
    });
  });
  http.listen(port, host);
  await once(http, 'listening');
  origin = 'http://' + host + ':' + http.address().port;
  cameras = createCameras(origin, () => current);
  http.on('upgrade', (request, socket, head) => cameras.upgrade(request, socket, head));

  if (restoreId) {
    void exclusive(async () => {
      try {
        if (setupError) throw new Error(setupError);
        await restore(restoreId);
      } catch (error) {
        launcherError = 'The launcher restarted. Could not reopen the saved run. ' + error.message;
      } finally {
        restoring = false;
      }
    });
  }

  function close() {
    if (closeTask) return closeTask;
    closing = true;
    closeTask = (async () => {
      await operations;
      if (current) {
        if (current.phase !== 'starting') await current.ready;
        await current.exclusive(() => ['running', 'paused'].includes(current.phase) ? current.save() : current.finish('stopped'));
        await current.ready;
      }
      cameras.close();
      await new Promise(resolve => http.close(resolve));
    })().catch(error => {
      closing = false;
      closeTask = null;
      throw error;
    });
    return closeTask;
  }

  return { origin, close };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: '8770' },
      'minecraft-port': { type: 'string', default: '25568' },
      'state-dir': { type: 'string', default: join(runtime, 'runs') },
      handoff: { type: 'boolean', default: false },
    },
  });
  try {
    const localSettings = await readFile(new URL('./.env', import.meta.url), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    const modelEnvironment = { ...parseEnv(localSettings), ...process.env };
    const options = {
      port: wholeNumber(Number(values.port), 'Browser port', 1024, 65535),
      minecraftPort: wholeNumber(Number(values['minecraft-port']), 'Minecraft port', 1024, 65535),
      stateDir: resolve(values['state-dir']),
      model: modelFromEnvironment(modelEnvironment),
      openAI: openAIFromEnvironment(modelEnvironment),
    };
    let app;
    const open = async (restoreId, launcherError) => {
      app = await launchDashboard({ ...options, restoreId, launcherError, prepareRestart: async () => {
        const replacement = await prepareRelaunch(options);
        return { cancel: replacement.cancel, launch: async id => {
          try {
            await replacement.launch(id);
          } catch (error) {
            console.error(error.message);
            await open(undefined, 'The launcher restart failed. Saved simulations are available. ' + error.message);
          }
        } };
      } });
      console.log('Minecraft Control Room: ' + app.origin);
    };
    await open(values.handoff ? await receiveRelaunch() : undefined);
    if (values.handoff && process.connected) process.send({ type: 'listening' });
    const close = () => app.close().catch(error => { console.error(error); process.exitCode = 1; });
    process.on('SIGINT', close);
    process.on('SIGTERM', close);
  } catch (error) {
    console.error(error.message);
    if (process.connected) process.send({ type: 'error', message: error.message }, () => {
      if (process.connected) process.disconnect();
    });
    process.exitCode = 1;
  }
}
