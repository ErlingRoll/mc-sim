import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { gzip } from 'node:zlib';
import { Server as Engine } from 'engine.io';
import { Server as SocketServer } from 'socket.io';
import { build } from 'esbuild';
import { cameraChunkRadius } from './camera-settings.mjs';
import { version } from './minecraft.mjs';

const require = createRequire(import.meta.url);
const viewerRoot = dirname(require.resolve('prismarine-viewer/package.json'));
const { WorldView } = require(join(viewerRoot, 'viewer/lib/worldView.js'));
const compress = promisify(gzip);
const assetPrefix = '/camera-assets/';
const cameraRoute = /^\/camera\/([a-f0-9-]{36})\/(agent-\d+)\/(\d+)\/(socket\.io\/)?$/;
const contentTypes = new Map([
  ['camera.js', 'text/javascript; charset=utf-8'],
  ['worker.js', 'text/javascript; charset=utf-8'],
  ['worker.js.LICENSE.txt', 'text/plain; charset=utf-8'],
  [`textures/${version}.png`, 'image/png'],
  [`blocksStates/${version}.json`, 'application/json; charset=utf-8'],
]);
// Prismarine's entity meshes use the viewer's 1.16.4 textures, even in newer worlds.
const entityTextureVersions = ['1.16.4', version].map(value => value.replaceAll('.', '\\.')).join('|');
const entityTexture = new RegExp(`^textures/(?:${entityTextureVersions})/entity/[a-z0-9_/-]+\\.png$`);
const compressedAssets = new Map();

async function browserBundle() {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('./web/camera-frame.js', import.meta.url))],
    bundle: true, write: false, minify: true, legalComments: 'eof',
    mainFields: ['browser', 'main', 'module'],
    define: { __dirname: '""' }, // WorldRenderer initializes a Node path before selecting its browser worker URL.
    plugins: [{
      name: 'prismarine-browser-loaders',
      setup(builder) {
        builder.onResolve({ filter: /^\.\.?\/utils(?:\.electron\.js)?$/ }, args => {
          if (args.importer.startsWith(viewerRoot)) return { path: join(viewerRoot, 'viewer/lib/utils.web.js') };
        });
        builder.onResolve({ filter: /^canvas$/ }, () => ({ path: 'canvas', namespace: 'web' }));
        builder.onLoad({ filter: /./, namespace: 'web' }, () => ({
          contents: 'exports.createCanvas = (width, height) => Object.assign(document.createElement("canvas"), { width, height });',
        }));
      },
    }],
  });
  return result.outputFiles[0].contents;
}

async function asset(name, type) {
  const file = join(viewerRoot, 'public', name);
  if (type === 'image/png') return readFile(file);
  if (!compressedAssets.has(name)) {
    const source = name === 'camera.js' ? browserBundle() : readFile(file);
    compressedAssets.set(name, source.then(bytes => compress(bytes)).catch(error => {
      compressedAssets.delete(name);
      throw error;
    }));
  }
  return compressedAssets.get(name);
}

class CameraWorld extends WorldView {
  loading = new Set();
  closed = false;

  _loadChunks(positions) {
    return super._loadChunks(positions, 2, 25);
  }

  async loadChunk(pos) {
    const key = pos.x + ',' + pos.z;
    if (this.closed || this.loadedChunks[key] || this.loading.has(key)) return;
    this.loading.add(key);
    try {
      await super.loadChunk(pos);
    } finally {
      this.loading.delete(key);
    }
  }
}

export function createCameras(origin, currentRun) {
  const engine = new Engine({ transports: ['websocket', 'polling'], maxHttpBufferSize: 1024 });
  const io = new SocketServer({ serveClient: false });
  io.bind(engine);
  const address = new URL(origin);
  const socketOrigin = origin.replace(/^http/, 'ws');

  function lookup(path) {
    const run = currentRun();
    const bot = run && path && run.id === path[1] ? run.camera(path[2], Number(path[3])) : null;
    return bot ? { bot, run } : null;
  }

  function crossOrigin(request) {
    const from = request.headers.origin;
    return (from && from !== origin) || ['cross-site', 'same-site'].includes(request.headers['sec-fetch-site']);
  }

  io.on('connection', socket => {
    const camera = lookup(cameraRoute.exec(new URL(socket.request.url, origin).pathname));
    if (!camera) return socket.disconnect(true);
    const { bot, run } = camera;

    const send = (event, data) => {
      if (!socket.connected) return;
      const agent = event === 'entity' && data.username ? run.byUsername.get(data.username) : null;
      if (agent) {
        const teamIndex = run.teams.findIndex(team => team.id === agent.team);
        data = { ...data, displayName: agent.name, teamIndex };
      }
      socket.emit(event, data);
    };
    const view = new CameraWorld(bot.world, cameraChunkRadius + 1, bot.entity.position, { emit: send, on() {} });
    const move = () => {
      if (!bot.entity) return;
      view.updatePosition(bot.entity.position.clone()).catch(end);
    };
    const end = () => socket.disconnect(true);
    let lastPose;
    let lastSentAt = 0;
    const sendPose = () => {
      if (!bot.entity || !socket.conn.transport.writable) return;
      const { position, yaw, pitch } = bot.entity;
      const { x, y, z } = position;
      const now = performance.now();
      if (lastPose && lastPose.x === x && lastPose.y === y && lastPose.z === z &&
        lastPose.yaw === yaw && lastPose.pitch === pitch && now - lastSentAt < 1000) return;
      lastSentAt = now;
      lastPose = { x, y, z, yaw, pitch };
      socket.volatile.emit('pose', lastPose);
    };
    const poseTimer = setInterval(sendPose, 50);
    socket.once('disconnect', () => {
      clearInterval(poseTimer);
      view.closed = true;
      bot.off('move', move);
      bot.off('end', end);
      bot.off('respawn', end);
      view.removeListenersFromBot(bot);
    });
    socket.emit('version', version);
    view.listenToBot(bot);
    bot.on('move', move);
    bot.once('end', end);
    bot.once('respawn', end);
    const { position, yaw, pitch } = bot.entity;
    send('pose', { x: position.x, y: position.y, z: position.z, yaw, pitch });
    view.init(position.clone()).catch(end);
  });

  return {
    upgrade(request, socket, head) {
      const path = cameraRoute.exec(request.url?.split('?', 1)[0] ?? '');
      if (request.headers.host !== address.host || request.headers.origin !== origin ||
        crossOrigin(request) || !path?.[4] || !lookup(path)) {
        socket.destroy();
        return;
      }
      engine.handleUpgrade(request, socket, head);
    },
    async handle(request, response, pathname) {
      if (pathname.startsWith(assetPrefix) && request.method === 'GET') {
        const name = pathname.slice(assetPrefix.length);
        const type = contentTypes.get(name) ?? (entityTexture.test(name) ? 'image/png' : null);
        if (!type) return false;
        const bytes = await asset(name, type).catch(error => {
          if (error.code === 'ENOENT') return null;
          throw error;
        });
        if (!bytes) return false;
        response.writeHead(200, {
          'Content-Type': type, 'X-Content-Type-Options': 'nosniff',
          'Cache-Control': name === 'camera.js' ? 'no-store' : 'private, max-age=3600',
          ...(type === 'image/png' ? {} : { 'Content-Encoding': 'gzip' }),
        });
        response.end(bytes);
        return true;
      }
      const path = cameraRoute.exec(pathname);
      if (!path) return false;
      const denied = crossOrigin(request);
      if (!lookup(path) || denied) {
        response.writeHead(denied ? 403 : 404, { 'Cache-Control': 'no-store' });
        response.end();
        return true;
      }
      if (path[4]) {
        engine.handleRequest(request, response);
        return true;
      }
      if (request.method !== 'GET') return false;
      const html = await readFile(new URL('./web/camera.html', import.meta.url));
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' " + socketOrigin + "; worker-src 'self'; base-uri 'self'; frame-ancestors 'self'",
      });
      response.end(html);
      return true;
    },
    close() {
      engine.close();
    },
  };
}
