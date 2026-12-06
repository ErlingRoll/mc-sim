import { setTimeout as delay } from 'node:timers/promises';
import mineflayer from 'mineflayer';
import pathfinder from 'mineflayer-pathfinder';
import { version } from './minecraft.mjs';
import { minecraftViewDistance } from './camera-settings.mjs';
import { executeAction, inventory, nearbyEntities, stopControls } from './actions.mjs';
import { modelDecision } from './model.mjs';
import { survivalDecision } from './strategy.mjs';
import { createExplorer } from './exploration.mjs';
import { AgentMemory } from './agent-memory.mjs';
import { goalFlags } from './config.mjs';

const landmarks = /(?:_log|_stem|_ore|portal|crafting_table|furnace|obsidian|^water$|^lava$|^gravel$|^stone$|^chest$|^wheat$|^hay_block$)/;
const bareEntityName = entity => entity.name || entity.type;
const point = position => position.toArray().map(value => Math.round(value * 10) / 10);
const landmarkIds = new WeakMap();
const planFinished = 'Previous plan finished.';
const resumed = 'Play resumed after an interruption.';

function progress(bot) {
  return {
    position: point(bot.entity.position), dimension: bot.game.dimension,
    inventory: JSON.stringify(inventory(bot)),
  };
}

function worldChange(bot, view, state, context) {
  if (!bot.isAlive || !bot.entity) return 'The agent needs to respawn.';
  if (bot.game.dimension !== state.dimension) return 'Entered a different dimension.';
  if (bot.cameraView !== view) return 'Respawned.';
  if (context.pvp().status !== state.pvp.status) return 'PvP status changed.';
  if (bot.health < state.health) return 'Took damage.';
  return null;
}

export function agentInventory(bot) {
  if (!bot?.inventory) return null;
  const player = bot.inventory;
  const window = bot.currentWindow;
  const storage = window && window.hotbarStart - window.inventoryStart === 27 ? window : player;
  const item = stack => stack ? { name: stack.displayName || stack.name, count: stack.count } : null;
  return {
    backpack: storage.slots.slice(storage.inventoryStart, storage.hotbarStart).map(item),
    hotbar: storage.slots.slice(storage.hotbarStart, storage.inventoryEnd).map(item),
    selected: bot.quickBarSlot,
    equipment: Object.fromEntries(['head', 'torso', 'legs', 'feet', 'off-hand'].map(slot => [
      slot, item(player.slots[bot.getEquipmentDestSlot(slot)]),
    ])),
  };
}

export function openBot(agent, port) {
  const bot = mineflayer.createBot({
    host: '127.0.0.1', port, version, username: agent.username, auth: 'offline',
    viewDistance: minecraftViewDistance, logErrors: false, hideErrors: true, checkTimeoutInterval: 45_000,
  });
  bot.loadPlugin(pathfinder.pathfinder);
  let view = 0;
  bot.on('spawn', () => {
    view++;
    const moves = new pathfinder.Movements(bot);
    moves.canDig = false;
    moves.allow1by1towers = false;
    moves.scafoldingBlocks = [];
    moves.allowParkour = false;
    bot.pathfinder.setMovements(moves);
    bot.pathfinder.thinkTimeout = 1800;
    bot.pathfinder.tickTimeout = 20;
  });
  bot.on('error', error => { agent.detail = error.message; });
  bot.on('kicked', reason => { agent.detail = typeof reason === 'string' ? reason : 'Disconnected by Minecraft'; });
  bot.on('end', () => { agent.connected = false; });
  bot.on('spawn', () => { agent.connected = true; });
  bot.on('death', () => { agent.detail = 'Respawning'; });
  bot.on('respawn', () => { view++; });
  Object.defineProperty(bot, 'cameraView', { get: () => view });
  return bot;
}

export function waitForBot(bot, signal) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      bot.off('spawn', connected).off('end', ended).off('error', failed);
      signal.removeEventListener('abort', abort);
    };
    const failed = error => { cleanup(); reject(error); };
    const connected = () => { cleanup(); resolve(); };
    const ended = () => failed(new Error('An agent disconnected before joining Minecraft.'));
    const abort = () => failed(signal.reason);
    const timer = setTimeout(() => failed(new Error('An agent did not join Minecraft in time.')), 45_000);
    bot.once('spawn', connected).once('end', ended).once('error', failed);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  });
}

function observation(bot, agent, context, previous) {
  const items = inventory(bot);
  const blocks = new Map();
  if (!landmarkIds.has(bot.registry)) landmarkIds.set(bot.registry, bot.registry.blocksArray.filter(block => landmarks.test(block.name)));
  const known = landmarkIds.get(bot.registry);
  const nearbyBlocks = bot.findBlocks({
    matching: known.map(block => block.id),
    maxDistance: 25, count: 96,
  });
  for (const coordinate of nearbyBlocks) {
    const block = bot.blockAt(coordinate);
    if (!block || (blocks.has(block.name) && block.name !== 'end_portal_frame')) continue;
    blocks.set(block.name === 'end_portal_frame' ? coordinate.toString() : block.name,
      { name: block.name, position: point(coordinate), properties: block.getProperties() });
  }
  // Surface blocks are numerous. Search once for nearby points of interest they can crowd out.
  const targets = known
    .filter(block => !/(?:^stone$|^water$|^lava$|_log$|_stem$)/.test(block.name) && !blocks.has(block.name))
    .map(block => block.id);
  if (targets.length) for (const coord of bot.findBlocks({ matching: targets, maxDistance: 28, count: 32 })) {
    const block = bot.blockAt(coord);
    if (block && !blocks.has(block.name)) {
      blocks.set(block.name, { name: block.name, position: point(coord), properties: block.getProperties() });
    }
  }
  return {
    name: agent.name, team: agent.teamName, dimension: bot.game.dimension,
    position: point(bot.entity.position), health: bot.health, food: bot.food,
    timeOfDay: bot.time.timeOfDay, items, blocks: [...blocks.values()],
    nearby: nearbyEntities(bot).slice(0, 32).map(entity => ({
      id: entity.id, name: bareEntityName(entity), type: entity.type,
      player: entity.username ? context.playerName(entity.username) : undefined,
      position: point(entity.position),
      distance: Math.round(entity.position.distanceTo(bot.entity.position)),
    })),
    teammates: context.teammates(), pendingGoals: context.pendingGoals(),
    chatChannels: context.chatChannels, messages: context.messages(), pvp: context.pvp(),
    previous: previous.slice(-10),
  };
}

async function act(bot, action, context, phaseSignal) {
  const movement = new AbortController();
  const signal = AbortSignal.any([phaseSignal, movement.signal,
    AbortSignal.timeout(action.action === 'build_nether_portal' ? 55_000 : 18_000)]);
  const travelling = action.action === 'move' || action.action === 'explore';
  let movementTicks = 0;
  let position = bot.entity.position.clone();
  const checkMovement = () => {
    if (++movementTicks < 60 || !bot.entity) return;
    const next = bot.entity.position;
    if (next.distanceTo(position) < 1) movement.abort(new Error('Movement stalled.'));
    else position = next.clone();
    movementTicks = 0;
  };
  if (travelling) bot.on('physicsTick', checkMovement);
  const cancel = () => stopControls(bot);
  signal.addEventListener('abort', cancel, { once: true });
  let rejectAbort;
  const interrupted = new Promise((resolve, reject) => { rejectAbort = reject; });
  const interrupt = () => rejectAbort(signal.reason);
  signal.addEventListener('abort', interrupt, { once: true });
  try {
    signal.throwIfAborted();
    return await Promise.race([executeAction(bot, action, context, signal), interrupted]);
  } finally {
    if (travelling) bot.off('physicsTick', checkMovement);
    signal.removeEventListener('abort', cancel);
    signal.removeEventListener('abort', interrupt);
    if (action.action === 'enter_portal') bot.clearControlStates();
  }
}

export async function controlAgent(bot, agent, context, model, stopSignal) {
  const recent = [];
  const memory = new AgentMemory();
  let modelStrategy;
  let modelObjective;
  let reason = 'Started the run.';
  let attempt = 0;
  const actionContext = { ...context, exploreTarget: createExplorer() };
  while (!stopSignal.aborted && agent.connected) {
    const phaseSignal = context.phaseSignal();
    if (!phaseSignal || !bot.isAlive || !bot.entity) {
      await delay(200, undefined, { signal: stopSignal }).catch(() => {});
      continue;
    }
    let state;
    let view;
    const snapshot = () => {
      if (!agent.connected || !bot.isAlive || !bot.entity) throw new Error('Agent is respawning.');
      view = bot.cameraView;
      state = observation(bot, agent, context, recent);
      memory.observe(state);
      state.memory = memory.snapshot(state.dimension);
      state.replanReason = reason;
      if (modelStrategy) state.strategy = modelStrategy;
      if (modelObjective) state.objective = modelObjective;
      return state;
    };
    attempt++;
    let decision;
    if (model) {
      agent.action = 'Planning';
      if (reason !== planFinished) agent.replanReason = reason;
      try {
        decision = await modelDecision(model, agent.instructions, snapshot, phaseSignal);
      } catch (error) {
        if (phaseSignal.aborted) reason = resumed;
        if (!phaseSignal.aborted && agent.connected && bot.isAlive && bot.entity) {
          agent.detail = 'Model unavailable: ' + error.message.slice(0, 160);
          if (agent.instructions || model.api === 'responses') {
            await delay(3500, undefined, { signal: phaseSignal }).catch(() => {});
            continue;
          }
        }
      }
    }
    if (phaseSignal.aborted || !agent.connected) {
      reason = resumed;
      continue;
    }
    if (!bot.isAlive || !bot.entity) {
      reason = 'The agent needs to respawn.';
      continue;
    }
    if (!decision) snapshot();
    const interruption = () => phaseSignal.aborted || !agent.connected ? resumed : worldChange(bot, view, state, context);
    const changed = interruption();
    if (changed) {
      reason = changed;
      continue;
    }
    const usedModel = Boolean(decision);
    const previousObjective = agent.objective;
    const previousStrategy = agent.strategy;
    if (usedModel) {
      modelStrategy = decision.strategy ?? modelStrategy;
      modelObjective = decision.objective ?? modelObjective;
      agent.strategy = modelStrategy ?? null;
      agent.objective = modelObjective ?? modelStrategy ?? null;
    } else {
      decision = survivalDecision(bot, state, recent, attempt);
      agent.strategy = model ? 'Built-in survival policy while the model is unavailable.' : 'Built-in survival policy.';
      agent.objective = state.pendingGoals.map(goal => goalFlags[goal]).join(' · ') || 'Survive and explore';
    }
    const approachChanged = agent.objective !== previousObjective || agent.strategy !== previousStrategy;
    if (reason !== planFinished || approachChanged) {
      const explanation = usedModel && approachChanged && decision.planChange;
      agent.replanReason = explanation ? reason + ' ' + explanation : reason;
    }
    reason = planFinished;
    for (const action of decision.steps ?? [decision]) {
      const beforeAction = interruption();
      if (beforeAction) {
        reason = beforeAction;
        break;
      }
      const before = progress(bot);
      agent.action = [action.action.replaceAll('_', ' '), action.item].filter(value => typeof value === 'string').join(' ').slice(0, 100);
      if (!agent.detail.startsWith('Model unavailable:') || agent.instructions || !model) agent.detail = '';
      let result;
      let success = false;
      try {
        result = await act(bot, action, actionContext, phaseSignal);
        success = true;
      } catch (error) {
        result = error.message || 'Action interrupted.';
      }
      if (phaseSignal.aborted) {
        reason = resumed;
        break;
      }
      agent.detail = result.slice(0, 200);
      recent.push({ action: action.action, item: action.item, result: agent.detail, success });
      if (recent.length > 10) recent.shift();
      const stuck = bot.isAlive && bot.entity && memory.record(action, before, progress(bot), agent.detail, success);
      const nextReason = interruption() || stuck || (!success && 'Action failed. ' + agent.detail);
      if (nextReason) {
        reason = nextReason;
        break;
      }
    }
    if (!usedModel) await delay(300, undefined, { signal: phaseSignal }).catch(() => {});
  }
}
