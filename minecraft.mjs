import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { minecraftViewDistance } from './camera-settings.mjs';

export const version = '1.21.4';
export const runtime = fileURLToPath(new URL('./.runtime/', import.meta.url));
const jarName = `server-${version}.jar`;
const digest = '4707d00eb834b446575d89a61a11b5d548d8c001';
const jarUrl = `https://piston-data.mojang.com/v1/objects/${digest}/server.jar`;

function verifyJar(bytes) {
  if (createHash('sha1').update(bytes).digest('hex') !== digest) {
    throw new Error('Minecraft server download failed its Mojang checksum.');
  }
}

export async function checkSetup() {
  const eula = await readFile(join(runtime, 'eula.txt'), 'utf8').catch(() => '');
  if (!/^eula=true\s*$/m.test(eula)) {
    throw new Error('Minecraft setup is pending. Read the EULA and run npm run setup -- --accept-eula if you agree.');
  }
  const jar = join(runtime, jarName);
  verifyJar(await readFile(jar));
  return { eula, jar };
}

async function setup() {
  if (!process.argv.includes('--accept-eula')) {
    throw new Error('Read https://www.minecraft.net/en-us/eula and, if you agree, run npm run setup -- --accept-eula.');
  }
  await mkdir(runtime, { recursive: true });
  const jar = join(runtime, jarName);
  const existing = await readFile(jar).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (existing) {
    verifyJar(existing);
  } else {
    const response = await fetch(jarUrl, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`Mojang download returned ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    verifyJar(bytes);
    const pending = `${jar}.${randomUUID()}.tmp`;
    await writeFile(pending, bytes);
    await rename(pending, jar);
  }
  await writeFile(join(runtime, 'eula.txt'), 'eula=true\n');
  console.log(`Verified Minecraft Java ${version}. Run npm start.`);
}

export class Minecraft extends EventEmitter {
  constructor(port, worldDir, { seed, pvp, maxPlayers }) {
    super();
    this.port = port;
    this.worldDir = worldDir;
    this.seed = seed;
    this.pvp = pvp;
    this.maxPlayers = maxPlayers;
    this.child = null;
  }

  async start(signal) {
    const { eula, jar } = await checkSetup();
    signal.throwIfAborted();
    await mkdir(this.worldDir, { recursive: true });
    await writeFile(join(this.worldDir, 'eula.txt'), eula);
    await writeFile(join(this.worldDir, 'server.properties'), [
      'server-ip=127.0.0.1',
      `server-port=${this.port}`,
      'online-mode=false',
      'enforce-secure-profile=false',
      'enable-rcon=false',
      'level-name=world',
      'level-type=minecraft:normal',
      'level-seed=' + this.seed,
      'generate-structures=true',
      'view-distance=' + minecraftViewDistance,
      'simulation-distance=5',
      'spawn-protection=0',
      'max-players=' + this.maxPlayers,
      'difficulty=normal',
      'allow-flight=true', // Paused survival clients may remain suspended in midair.
      'gamemode=spectator',
      'force-gamemode=true',
      'pvp=' + this.pvp,
      'motd=Minecraft Control Room',
      '',
    ].join('\n'));
    signal.throwIfAborted();
    const child = spawn('java', ['-Xms256M', '-Xmx2G', '-jar', jar, '--nogui'], {
      cwd: this.worldDir,
      windowsHide: true,
    });
    this.child = child;
    child.stdin.on('error', () => {}); // A stopped server can close its command pipe first.
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', line => {
        this.emit('line', line);
        console.log(`[Minecraft] ${line}`);
      });
    }
    child.once('close', (code, signal) => {
      this.child = null;
      this.emit('offline', new Error(`Minecraft stopped (${signal ?? code}).`));
    });
    child.once('error', error => this.emit('offline', error));
    const abort = () => this.stop().catch(error => console.error(error.message));
    signal.addEventListener('abort', abort, { once: true });
    try {
      await this.waitFor(line => /Done \([^)]+\)! For help/.test(line), 120_000);
    } catch (error) {
      await this.stop();
      throw error;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  waitFor(predicate, ms) {
    return new Promise((resolve, reject) => {
      const unsubscribe = () => {
        clearTimeout(timer);
        this.off('line', receive);
        this.off('offline', offline);
      };
      const receive = line => {
        if (!predicate(line)) return;
        unsubscribe();
        resolve(line);
      };
      const offline = error => {
        unsubscribe();
        reject(error);
      };
      const timer = setTimeout(() => offline(new Error('Minecraft did not respond in time. Check the launcher log.')), ms);
      this.on('line', receive);
      this.on('offline', offline);
    });
  }

  command(command) {
    if (!this.child?.stdin.writable) throw new Error('Minecraft is offline.');
    this.child.stdin.write(`${command}\n`);
  }

  async batch(commands) {
    const marker = `sim-ready-${randomUUID()}`;
    const completed = this.waitFor(line => line.includes(marker), 15_000);
    for (const command of commands) this.command(command);
    this.command(`say ${marker}`);
    await completed;
  }

  async stop() {
    const child = this.child;
    if (!child) return;
    if (!this.shutdown) {
      this.shutdown = (async () => {
        const closed = once(child, 'close');
        if (child.stdin.writable) child.stdin.write('stop\n');
        const timeout = new AbortController();
        try {
          const result = await Promise.race([closed, delay(45_000, null, { signal: timeout.signal })]);
          if (!result) {
            child.kill();
            await closed;
            throw new Error('Minecraft did not stop within 45 seconds.');
          }
          const [code, signal] = result;
          if (code !== 0 || signal) throw new Error(`Minecraft did not stop cleanly (${signal ?? code}).`);
        } finally {
          timeout.abort();
        }
      })();
    }
    await this.shutdown;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await setup().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
