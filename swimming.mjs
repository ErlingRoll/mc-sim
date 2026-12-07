import { setTimeout as delay } from 'node:timers/promises';

export const lowAir = new Error('Low air. Surfacing.');
const reserve = 8;
const fullAir = 20;
const directions = [[0, 0], [1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [-1, -1], [1, -1]];

function isWater(block) {
  return block?.name === 'water' || block?.getProperties?.().waterlogged === true;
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

function escapeColumn(bot) {
  const start = bot.entity.position.floored();
  for (const [dx, dz] of directions) {
    const base = start.offset(dx, 0, dz);
    if (bot.blockAt(base)?.boundingBox !== 'empty') continue;
    for (let y = 1; y <= 16; y++) {
      const block = bot.blockAt(base.offset(0, y, 0));
      if (block?.boundingBox !== 'empty') break;
      if (!isWater(block)) return { base, steer: dx !== 0 || dz !== 0 };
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

export async function surface(bot, signal) {
  let shore;
  let shoreDeadline;
  try {
    while (true) {
      signal.throwIfAborted();
      if (!bot.isAlive || !bot.entity) throw new Error('The agent died while trying to surface.');
      const state = breathing(bot);
      const recovered = !state.submerged && (state.air === null || state.air >= fullAir);
      if (recovered && !state.inWater) return 'Surfaced and recovered air.';
      if (recovered && shore === undefined) {
        shore = nearbyShore(bot);
        shoreDeadline = performance.now() + 3500;
      }
      if (recovered && (!shore || performance.now() > shoreDeadline)) return 'Surfaced in open water and recovered air.';
      const exit = state.submerged ? escapeColumn(bot) : null;
      const target = exit?.steer ? exit.base.offset(0.5, 0, 0.5) : !state.submerged ? shore : null;
      if (target) {
        const { y } = bot.entity.position;
        await bot.lookAt(target.offset(0, y - target.y + (bot.entity.eyeHeight ?? 1.62), 0), true);
        signal.throwIfAborted();
      }
      bot.setControlState('forward', Boolean(target));
      bot.setControlState('jump', state.inWater);
      await delay(100, undefined, { signal });
    }
  } finally {
    bot.setControlState('jump', false);
    bot.setControlState('forward', false);
  }
}
