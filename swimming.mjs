import { setTimeout as delay } from 'node:timers/promises';

export const lowAir = new Error('Low air. Surfacing.');
const reserve = 10;
const fullAir = 20;
const directions = [[0, 0], [1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [-1, -1], [1, -1]];
const waterBlocks = new Set(['water', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass']);

export function isWater(block) {
  return waterBlocks.has(block?.name) || block?.getProperties?.().waterlogged === true;
}

export function breathing(bot) {
  const entity = bot.entity;
  const head = entity && bot.blockAt(entity.position.offset(0, entity.eyeHeight ?? 1.62, 0));
  const submerged = isWater(head);
  const air = Number.isFinite(bot.oxygenLevel) ? bot.oxygenLevel : null;
  return { air, submerged, inWater: submerged || Boolean(entity?.isInWater) };
}

export function needsAir(bot) {
  const state = breathing(bot);
  return state.submerged && state.air !== null && state.air <= reserve;
}

export function watchAir(bot, signal, stayAfloat = false) {
  const controller = new AbortController();
  let floating = false;
  const check = () => {
    if (needsAir(bot)) controller.abort(lowAir);
    if (stayAfloat && !signal.aborted && !controller.signal.aborted) {
      const { inWater } = breathing(bot);
      if (floating !== inWater) {
        bot.setControlState('jump', inWater);
        floating = inWater;
      }
    }
  };
  bot.on('breath', check);
  bot.on('physicsTick', check);
  check();
  return { signal: AbortSignal.any([signal, controller.signal]), close: () => {
    bot.off('breath', check).off('physicsTick', check);
    if (floating) bot.setControlState('jump', false);
  } };
}

const swimSteps = [[0, 1, 0], [1, 0, 0], [0, 0, 1], [-1, 0, 0], [0, 0, -1], [0, -1, 0]];

function swimSpace(block) {
  return block?.boundingBox === 'empty' && !['lava', 'powder_snow', 'fire', 'soul_fire'].includes(block.name);
}

function findAir(bot, start, avoided) {
  const rise = start.offset(0, 1, 0);
  if (!avoided.has(rise.toString()) && swimSpace(bot.blockAt(rise))) {
    for (let dy = 2; dy <= 16; dy++) {
      const head = start.offset(0, dy, 0);
      const block = bot.blockAt(head);
      if (!swimSpace(block)) break;
      if (!isWater(block)) return { next: rise, exit: head, mode: 'vertical' };
    }
  }
  // Each node must have room for the feet and head. A longer route can
  // go around or under an obstruction before ascending again.
  const queue = [{ feet: start, next: null }];
  const visited = new Set([start.toString()]);
  for (let index = 0; index < queue.length && index < 4096; index++) {
    const { feet, next } = queue[index];
    for (const offset of swimSteps) {
      const step = feet.offset(...offset);
      if (Math.abs(step.x - start.x) > 12 || Math.abs(step.z - start.z) > 12 ||
          Math.abs(step.y - start.y) > 16) continue;
      const key = step.toString();
      if (visited.has(key) || (!next && avoided.has(key))) continue;
      visited.add(key);
      const head = step.offset(0, 1, 0);
      const block = bot.blockAt(head);
      if (!swimSpace(block) || !swimSpace(bot.blockAt(step))) continue;
      const first = next ?? step;
      if (!isWater(block)) return { next: first, exit: head, mode: 'detour' };
      queue.push({ feet: step, next: first });
    }
  }
  return null;
}

function nearbyShore(bot) {
  const start = bot.entity.position.floored();
  for (let distance = 1; distance <= 12; distance++) {
    for (const [dx, dz] of directions.slice(1)) {
      const water = start.offset(dx * distance, 0, dz * distance);
      for (const dy of [0, 1]) {
        const feet = water.offset(0, dy, 0);
        const stand = bot.blockAt(feet);
        const head = bot.blockAt(feet.offset(0, 1, 0));
        const floor = bot.blockAt(feet.offset(0, -1, 0));
        if (stand?.name !== 'air' || head?.name !== 'air' || floor?.boundingBox !== 'block') continue;
        let clear = true;
        for (let step = 1; step < distance; step++) {
          const offset = start.offset(dx * step, 0, dz * step);
          if (bot.blockAt(offset)?.boundingBox !== 'empty' || bot.blockAt(offset.offset(0, 1, 0))?.boundingBox !== 'empty') {
            clear = false;
            break;
          }
        }
        if (clear) return feet.offset(0.5, 0, 0.5);
      }
    }
  }
  return null;
}

export async function surface(bot, signal, trace = {}) {
  let shore;
  let shoreDeadline;
  let cell;
  let route;
  let searchAt = 0;
  let progressAt = 0;
  let progress;
  const avoided = new Set();
  const sample = state => ({
    position: bot.entity?.position.toArray().map(value => Math.round(value * 10) / 10),
    air: state.air, submerged: state.submerged,
  });
  trace.start = sample(breathing(bot));
  trace.searches = 0;
  trace.reroutes = 0;
  trace.lowestAir = trace.start.air;
  try {
    while (true) {
      signal.throwIfAborted();
      if (!bot.isAlive || !bot.entity) throw new Error('The agent died while trying to surface.');
      const state = breathing(bot);
      trace.end = sample(state);
      if (state.air !== null) trace.lowestAir = Math.min(trace.lowestAir ?? state.air, state.air);
      const recovered = !state.submerged && (state.air === null || state.air >= fullAir);
      if (recovered && !state.inWater) return 'Surfaced and recovered air.';
      if (recovered && shore === undefined) {
        shore = nearbyShore(bot);
        shoreDeadline = performance.now() + 3500;
      }
      if (recovered && (!shore || performance.now() > shoreDeadline)) return 'Surfaced in open water and recovered air.';
      const position = bot.entity.position;
      const currentCell = position.floored();
      if (state.submerged) {
        const now = performance.now();
        if (!currentCell.equals(cell ?? currentCell) || !progress) {
          cell = currentCell;
          progress = position.clone();
          progressAt = now;
          searchAt = 0;
          avoided.clear();
        } else if (position.distanceTo(progress) > 0.45) {
          progress = position.clone();
          progressAt = now;
        }
        if (now >= searchAt) {
          if (route && now - progressAt > 900) {
            avoided.add(route.next.toString());
            trace.reroutes++;
            progressAt = now;
          }
          route = findAir(bot, currentCell, avoided);
          searchAt = now + (route ? 300 : 600);
          trace.searches++;
          if (route) {
            trace.exit = { position: route.exit.toArray(), mode: route.mode };
            if (route.mode === 'detour') trace.usedDetour = true;
          }
        }
      } else {
        progress = undefined;
        route = null;
      }
      const next = route?.next;
      const lateral = next && (next.x !== currentCell.x || next.z !== currentCell.z);
      const descending = next && next.y < currentCell.y;
      const target = lateral ? next.offset(0.5, 0, 0.5) : !state.submerged ? shore : null;
      if (target) {
        const { y } = bot.entity.position;
        await bot.lookAt(target.offset(0, y - target.y + (bot.entity.eyeHeight ?? 1.62), 0), true);
        signal.throwIfAborted();
      }
      bot.setControlState('forward', Boolean(target));
      bot.setControlState('jump', state.inWater && !lateral && !descending);
      bot.setControlState('sneak', Boolean(descending));
      await delay(100, undefined, { signal });
    }
  } finally {
    bot.setControlState('jump', false);
    bot.setControlState('forward', false);
    bot.setControlState('sneak', false);
  }
}
