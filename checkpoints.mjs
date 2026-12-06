import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { minecraftSeed, readConfig, wholeNumber, limits } from './config.mjs';

const checkpointVersion = 1;
const runIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const pendingClaim = /^([0-9a-f-]+)\.json\.(\d+)\.[0-9a-f-]+\.restoring$/;
const savedDir = stateDir => join(stateDir, '.saved');
const savedPath = (stateDir, id) => join(savedDir(stateDir), id + '.json');

export function savedController(model) {
  if (!model) return { provider: 'builtin' };
  return { provider: model.api === 'responses' ? 'openai' : 'configured', name: model.name };
}

function readCheckpoint(text, id) {
  const saved = JSON.parse(text);
  if (saved?.version !== checkpointVersion || saved.id !== id) throw new Error('Unsupported saved run format.');
  if (!['builtin', 'configured', 'openai'].includes(saved.controller?.provider) ||
    (saved.controller.provider !== 'builtin' && typeof saved.controller.name !== 'string')) {
    throw new Error('The saved run has an invalid model selection.');
  }
  const config = readConfig(saved.config, { modelReady: saved.controller.provider !== 'builtin' });
  const seed = saved.config.world.resolvedSeed;
  if (typeof seed !== 'string' || minecraftSeed(seed) !== seed || !/^-?\d+$/.test(seed)) {
    throw new Error('The saved run has an invalid world seed.');
  }
  if (!Number.isFinite(saved.elapsedMs) || saved.elapsedMs < 0 || !Number.isFinite(Date.parse(saved.savedAt)) ||
    typeof saved.pvpActive !== 'boolean' || !Array.isArray(saved.chat) ||
    !saved.agents || !config.teams.every(team => team.agents.every(agent => saved.agents[agent.id]))) {
    throw new Error('The saved run is missing simulation state.');
  }
  wholeNumber(saved.tickRate, 'Saved tick speed', limits.minTickRate, limits.maxTickRate);
  config.world.resolvedSeed = seed;
  return { ...saved, config };
}

export async function saveCheckpoint(stateDir, checkpoint) {
  await mkdir(savedDir(stateDir), { recursive: true });
  const path = savedPath(stateDir, checkpoint.id);
  const pending = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(pending, JSON.stringify({ version: checkpointVersion, savedAt: new Date().toISOString(), ...checkpoint }), { flag: 'wx' });
    await rename(pending, path);
  } finally {
    await rm(pending, { force: true });
  }
}

function savedFiles(stateDir) {
  return readdir(savedDir(stateDir)).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
}

export async function recoverCheckpoints(stateDir) {
  for (const file of await savedFiles(stateDir)) {
    const claim = pendingClaim.exec(file);
    if (!claim || !runIdPattern.test(claim[1])) continue;
    try {
      // Signal zero checks ownership without stopping the other launcher.
      process.kill(Number(claim[2]), 0);
      continue;
    } catch (error) {
      if (error.code !== 'ESRCH') continue;
    }
    const claimed = join(savedDir(stateDir), file);
    const recovery = savedPath(stateDir, claim[1]) + '.' + process.pid + '.' + randomUUID() + '.restoring';
    try {
      await rename(claimed, recovery);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    await link(recovery, savedPath(stateDir, claim[1])).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    await rm(recovery);
  }
}

export async function listCheckpoints(stateDir) {
  const entries = await savedFiles(stateDir);
  const runs = await Promise.all(entries.filter(file => file.endsWith('.json') && runIdPattern.test(file.slice(0, -5)))
    .map(async file => {
      const id = file.slice(0, -5);
      try {
        const saved = readCheckpoint(await readFile(savedPath(stateDir, id), 'utf8'), id);
        return { id, savedAt: saved.savedAt, elapsedMs: Math.floor(saved.elapsedMs),
          seed: saved.config.world.resolvedSeed, model: saved.controller.name ?? null };
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        return { id, error: error.message };
      }
    }));
  return runs.filter(Boolean).sort((first, second) => (second.savedAt ?? '').localeCompare(first.savedAt ?? ''));
}

export async function claimCheckpoint(stateDir, id) {
  if (typeof id !== 'string' || !runIdPattern.test(id)) throw new Error('Choose a saved run.');
  const path = savedPath(stateDir, id);
  const claimed = path + '.' + process.pid + '.' + randomUUID() + '.restoring';
  try {
    // Move it out of the saved list while this launcher starts the world.
    await rename(path, claimed);
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('This saved run is no longer available.');
    throw error;
  }
  try {
    const checkpoint = readCheckpoint(await readFile(claimed, 'utf8'), id);
    if (!(await stat(join(stateDir, id, 'world', 'level.dat'))).isFile()) throw new Error('The saved Minecraft world is missing.');
    return { checkpoint, finish: async restored => {
      if (!restored) return rename(claimed, path);
      try {
        await rm(claimed);
      } catch (error) {
        await rename(claimed, path);
        throw error;
      }
    } };
  } catch (error) {
    await rename(claimed, path);
    if (error.code === 'ENOENT') throw new Error('The saved Minecraft world is missing.');
    throw error;
  }
}
