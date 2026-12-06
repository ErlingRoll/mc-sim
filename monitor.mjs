import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseArgs, parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createCameras } from './camera.mjs';
import { defaults, goalFlags, limits, readConfig, wholeNumber } from './config.mjs';
import { checkSetup, version, runtime } from './minecraft.mjs';
import { modelFromEnvironment, openAIFromEnvironment, selectController } from './model.mjs';
import { Run } from './run.mjs';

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
} = {}) {
  let current = null;
  let operations = Promise.resolve();
  let closing = false;
  let origin;
  let cameras;
  const setupError = await checkSetup().then(() => null, error => error.message);

  function exclusive(task) {
    const pending = operations.then(task);
    operations = pending.catch(() => {});
    return pending;
  }

  function start(config, selectedModel) {
    current = new Run(config, { port: minecraftPort, stateDir, model: selectedModel });
    void current.start().catch(console.error);
    return { id: current.id };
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
        version, minecraftPort, setupError, goalFlags, limits,
        defaults: { ...defaults, controller: { provider: model ? 'configured' : 'builtin' } },
        model: model?.name ?? null, openAIReady: Boolean(openAI), run: current?.snapshot(inventoryFor) ?? null,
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
    if (!['start', 'pause', 'resume', 'stop', 'restart', 'tick'].includes(action)) return json(response, 404, { error: 'Unknown control.' });
    let config, rate, selectedModel;
    try {
      const body = await readJson(request);
      if (action === 'start') {
        selectedModel = await selectController(body?.controller, model, openAI);
        config = readConfig(body, { modelReady: Boolean(selectedModel) });
      }
      if (action === 'tick') rate = wholeNumber(body?.rate, 'Tick speed', limits.minTickRate, limits.maxTickRate);
    } catch (error) {
      return json(response, 400, { error: error.message });
    }
    try {
      const result = await exclusive(async () => {
        if (closing) throw new Error('The launcher is closing.');
        if (action === 'start') {
          if (setupError) throw new Error(setupError);
          if (current && !['stopped', 'failed'].includes(current.phase)) throw new Error('Stop the current run before starting a new one.');
          return start(config, selectedModel);
        }
        if (!current) throw new Error('Start a run first.');
        if (action === 'restart') {
          await current.exclusive(() => current.finish('stopped'));
          return start(current.config, current.model);
        }
        await current.exclusive(() => {
          if (action === 'pause') return current.pause();
          if (action === 'resume') return current.resume();
          if (action === 'stop') return current.finish('stopped');
          return current.setTickRate(rate);
        });
        return { ok: true };
      });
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

  return {
    origin,
    async close() {
      if (closing) return;
      closing = true;
      cameras.close();
      await operations;
      await current?.exclusive(() => current.finish('stopped'));
      await new Promise(resolve => http.close(resolve));
    },
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: '8770' },
      'minecraft-port': { type: 'string', default: '25568' },
      'state-dir': { type: 'string', default: join(runtime, 'runs') },
    },
  });
  try {
    const localSettings = await readFile(new URL('./.env', import.meta.url), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    const modelEnvironment = { ...parseEnv(localSettings), ...process.env };
    const app = await launchDashboard({
      port: wholeNumber(Number(values.port), 'Browser port', 1024, 65535),
      minecraftPort: wholeNumber(Number(values['minecraft-port']), 'Minecraft port', 1024, 65535),
      stateDir: resolve(values['state-dir']),
      model: modelFromEnvironment(modelEnvironment),
      openAI: openAIFromEnvironment(modelEnvironment),
    });
    console.log('Minecraft Control Room: ' + app.origin);
    const close = () => app.close().catch(error => { console.error(error); process.exitCode = 1; });
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
