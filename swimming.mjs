import { setTimeout as delay } from 'node:timers/promises';

export const lowAir = new Error('Low air. Surfacing.');
const reserve = 8;
const recovered = 15;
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
  return state.inWater && state.air !== null && state.air <= reserve;
}

export function watchAir(bot, signal) {
  const controller = new AbortController();
  const check = () => { if (needsAir(bot)) controller.abort(lowAir); };
  bot.on('breath', check);
  check();
  return { signal: AbortSignal.any([signal, controller.signal]), close: () => bot.off('breath', check) };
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

export async function surface(bot, signal) {
  try {
    while (true) {
      signal.throwIfAborted();
      if (!bot.isAlive || !bot.entity) throw new Error('The agent died while trying to surface.');
      const state = breathing(bot);
      if (!state.submerged && (state.air === null || state.air >= recovered)) return 'Surfaced and recovered air.';
      const exit = state.submerged ? escapeColumn(bot) : null;
      if (exit?.steer) {
        const { y } = bot.entity.position;
        await bot.lookAt(exit.base.offset(0.5, y - exit.base.y + (bot.entity.eyeHeight ?? 1.62), 0.5), true);
        signal.throwIfAborted();
      }
      bot.setControlState('forward', Boolean(exit?.steer));
      bot.setControlState('jump', state.inWater);
      await delay(100, undefined, { signal });
    }
  } finally {
    bot.setControlState('jump', false);
    bot.setControlState('forward', false);
  }
}
