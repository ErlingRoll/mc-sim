import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { Server as Engine } from 'engine.io';
import { Server as SocketServer } from 'socket.io';
import { version } from './minecraft.mjs';

const require = createRequire(import.meta.url);
const viewerRoot = dirname(require.resolve('prismarine-viewer/package.json'));
const { WorldView } = require(join(viewerRoot, 'viewer/lib/worldView.js'));
const compress = promisify(gzip);
const assetPrefix = '/camera-assets/';
const cameraRoute = /^\/camera\/([a-f0-9-]{36})\/(agent-\d+)\/(\d+)\/(socket\.io\/)?$/;
const contentTypes = new Map([
  ['index.js', 'text/javascript; charset=utf-8'],
  ['worker.js', 'text/javascript; charset=utf-8'],
  ['index.js.LICENSE.txt', 'text/plain; charset=utf-8'],
  ['worker.js.LICENSE.txt', 'text/plain; charset=utf-8'],
  [`textures/${version}.png`, 'image/png'],
  [`blocksStates/${version}.json`, 'application/json; charset=utf-8'],
]);
const entityTexture = new RegExp(`^textures/${version.replaceAll('.', '\\.')}\/entity\/([a-z0-9_\\/-]+)\\.png$`);
const compressedAssets = new Map();

async function asset(name, type) {
  const file = join(viewerRoot, 'public', name);
  if (type === 'image/png') return readFile(file);
  if (!compressedAssets.has(name)) {
    compressedAssets.set(name, readFile(file).then(bytes => compress(bytes)));
  }
  return compressedAssets.get(name);
}

export function createCameras(origin, currentRun) {
  const engine = new Engine({ transports: ['polling'], maxHttpBufferSize: 1024 });
  const io = new SocketServer({ serveClient: false });
  io.bind(engine);

  function lookup(path) {
    const run = currentRun();
    return run && path && run.id === path[1] ? run.camera(path[2], Number(path[3])) : null;
  }

  io.on('connection', socket => {
    const bot = lookup(cameraRoute.exec(new URL(socket.request.url, origin).pathname));
    if (!bot) return socket.disconnect(true);

    const send = (event, ...data) => {
      if (socket.connected) socket.emit(event, ...data);
    };
    const view = new WorldView(bot.world, 2, bot.entity.position, { emit: send, on() {} });
    const move = () => {
      if (!bot.entity) return;
      const { position, yaw, pitch } = bot.entity;
      send('position', { pos: position, yaw, pitch });
      view.updatePosition(position).catch(end);
    };
    const end = () => socket.disconnect(true);
    socket.once('disconnect', () => {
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
    send('position', { pos: position, yaw, pitch });
    view.init(position).catch(end);
  });

  return {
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
          'Cache-Control': 'private, max-age=3600',
          ...(type === 'image/png' ? {} : { 'Content-Encoding': 'gzip' }),
        });
        response.end(bytes);
        return true;
      }
      const path = cameraRoute.exec(pathname);
      if (!path) return false;
      const from = request.headers.origin;
      const crossOrigin = (from && from !== origin)
        || ['cross-site', 'same-site'].includes(request.headers['sec-fetch-site']);
      if (!lookup(path) || crossOrigin) {
        response.writeHead(crossOrigin ? 403 : 404, { 'Cache-Control': 'no-store' });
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
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; base-uri 'self'; frame-ancestors 'self'",
      });
      response.end(html);
      return true;
    },
    close() {
      engine.close();
    },
  };
}
