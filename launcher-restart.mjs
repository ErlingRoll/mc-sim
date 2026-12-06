import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

async function waitForMessage(channel, closedEvent, expected, timeout) {
  const done = new AbortController();
  const options = { signal: AbortSignal.any([done.signal, AbortSignal.timeout(timeout)]) };
  try {
    const message = await Promise.race([
      once(channel, 'message', options).then(([value]) => value),
      once(channel, closedEvent, options).then(() => {
        throw new Error('The launcher restart connection closed before ' + expected + '.');
      }),
    ]);
    if (message?.type === 'error') throw new Error(message.message);
    if (message?.type !== expected) throw new Error('Unexpected launcher restart message.');
    return message;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Timed out waiting for the launcher to report ' + expected + '.');
    throw error;
  } finally {
    done.abort();
  }
}

export async function prepareRelaunch({ port, minecraftPort, stateDir }) {
  await mkdir(stateDir, { recursive: true });
  const log = await open(join(stateDir, 'launcher-' + port + '.log'), 'a');
  let child;
  try {
    child = fork(fileURLToPath(new URL('./monitor.mjs', import.meta.url)), [
      '--port', String(port), '--minecraft-port', String(minecraftPort), '--state-dir', stateDir, '--handoff',
    ], { detached: true, windowsHide: true, execArgv: [], stdio: ['ignore', log.fd, log.fd, 'ipc'] });
    const ready = waitForMessage(child, 'exit', 'ready', 15_000);
    await ready;
  } catch (error) {
    if (child?.connected) child.disconnect();
    throw error;
  } finally {
    await log.close();
  }

  const release = () => {
    if (child.connected) child.disconnect();
    child.unref();
  };
  return {
    cancel: release,
    async launch(id) {
      try {
        const listening = waitForMessage(child, 'exit', 'listening', 20_000);
        child.send({ type: 'launch', id }, error => { if (error && child.connected) child.disconnect(); });
        await listening;
      } finally {
        release();
      }
    },
  };
}

export async function receiveRelaunch() {
  if (!process.connected) throw new Error('Launcher handoff requires a parent process.');
  const request = waitForMessage(process, 'disconnect', 'launch', 180_000);
  process.send({ type: 'ready' });
  return (await request).id;
}
