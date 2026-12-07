import { setTimeout as delay } from 'node:timers/promises';

export const lowAir = new Error('Low air. Surfacing.');
const reserve = 10;
const fullAir = 20;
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

const swimSides = [[1, 0], [0, 1], [-1, 0], [0, -1]];

function nearbyShore(bot, start, avoided) {
  const queue = [{ feet: start, first: null }];
  const visited = new Set([start.toString()]);
  for (let i = 0; i < queue.length && i < 320; i++) {
    const { feet, first } = queue[i];
    for (const [dx, dz] of swimSides) {
      const next = feet.offset(dx, 0, dz);
      if (Math.abs(next.x - start.x) > 10 || Math.abs(next.z - start.z) > 10) continue;
      const foot = bot.blockAt(next);
      const head = bot.blockAt(next.offset(0, 1, 0));
      if (swimSpace(head) && !isWater(head)) {
        const floor = bot.blockAt(next.offset(0, -1, 0));
        if (swimSpace(foot) && !isWater(foot) && floor?.boundingBox === 'block' &&
            !['magma_block', 'cactus'].includes(floor.name) && !avoided.has(next.toString())) {
          return { next: first ?? next, exit: next };
        }
        const upper = bot.blockAt(next.offset(0, 2, 0));
        const aboveSwimmer = bot.blockAt(feet.offset(0, 2, 0));
        const ledge = next.offset(0, 1, 0);
        if (foot?.boundingBox === 'block' && !['magma_block', 'cactus'].includes(foot.name) &&
            swimSpace(upper) && !isWater(upper) && swimSpace(aboveSwimmer) && !avoided.has(ledge.toString())) {
          return { next: first ?? ledge, exit: ledge };
        }
      }
      const key = next.toString();
      if (!visited.has(key) && swimSpace(foot) && isWater(foot) && swimSpace(head) && !isWater(head) &&
          (first || !avoided.has(key))) {
        visited.add(key);
        queue.push({ feet: next, first: first ?? next });
      }
    }
  }
  return null;
}

export async function surface(bot, signal, trace = {}) {
  let shore;
  let shoreDeadline;
  let shoreCell;
  let shoreProgress;
  let shoreProgressAt = 0;
  const avoidedShore = new Set();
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
      if (recovered && !state.inWater) {
        const floor = bot.blockAt(bot.entity.position.floored().offset(0, -1, 0));
        if (!shore || (bot.entity.onGround && floor?.boundingBox === 'block' && !isWater(floor))) {
          return 'Surfaced and recovered air.';
        }
        // A jump can briefly raise the whole body out of the water.
        // Wait to land before treating the shore as reached.
        if (!bot.entity.onGround) {
          bot.setControlState('forward', false);
          bot.setControlState('jump', false);
          await delay(100, undefined, { signal });
          continue;
        }
      }
      const position = bot.entity.position;
      const currentCell = position.floored();
      if (recovered) {
        const now = performance.now();
        shoreDeadline ??= now + 7000;
        const next = shore?.next;
        const reached = next && (() => {
          const dx = position.x - next.x - 0.5;
          const dz = position.z - next.z - 0.5;
          const sx = next.x - shoreCell.x;
          const sz = next.z - shoreCell.z;
          // Flow can carry the bot past a waypoint between observations.
          return Math.hypot(dx, dz) < 0.25 ||
            (dx * sx + dz * sz >= 0 && Math.abs(dx * sz - dz * sx) < 0.24);
        })();
        if (!shoreCell || reached) {
          const upper = currentCell.offset(0, 1, 0);
          shoreCell = isWater(bot.blockAt(upper)) && !isWater(bot.blockAt(upper.offset(0, 1, 0))) ? upper : currentCell;
          shoreProgress = position.clone();
          shoreProgressAt = now;
          shore = nearbyShore(bot, shoreCell, avoidedShore);
        } else if (Math.hypot(position.x - shoreProgress.x, position.z - shoreProgress.z) >= 0.4) {
          shoreProgress = position.clone();
          shoreProgressAt = now;
        } else if (shore && now - shoreProgressAt >= 1300) {
          avoidedShore.add(shore.next.toString());
          trace.reroutes++;
          shore = nearbyShore(bot, shoreCell, avoidedShore);
          shoreProgressAt = now;
        }
        if (!shore || now > shoreDeadline) {
          trace.shoreOutcome = shore ? 'timed-out' : 'no-route';
          return 'Surfaced in open water and recovered air.';
        }
        trace.shore = shore.exit.toArray();
        trace.shoreWaypoint = shore.next.toArray();
      } else if (state.submerged) {
        shoreCell = undefined;
        shore = undefined;
      }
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
      const shoreStep = shore?.next;
      const target = lateral ? next.offset(0.5, 0, 0.5) : !state.submerged && shoreStep ? shoreStep.offset(0.5, 0, 0.5) : null;
      if (target) {
        const { y } = bot.entity.position;
        await bot.lookAt(target.offset(0, y - target.y + (bot.entity.eyeHeight ?? 1.62), 0), true);
        signal.throwIfAborted();
      }
      bot.setControlState('forward', Boolean(target));
      const climb = shoreStep && (shoreStep.y > shoreCell.y ||
        bot.blockAt(shoreCell.offset(0, -1, 0))?.boundingBox !== 'block');
      bot.setControlState('jump', state.inWater && (shoreStep ? climb : !lateral && !descending));
      bot.setControlState('sneak', Boolean(descending));
      await delay(100, undefined, { signal });
    }
  } finally {
    bot.setControlState('jump', false);
    bot.setControlState('forward', false);
    bot.setControlState('sneak', false);
  }
}
