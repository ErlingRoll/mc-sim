import { setTimeout as delay } from 'node:timers/promises';
import mineflayer from 'mineflayer';
import pathfinder from 'mineflayer-pathfinder';
import loadChatMessage from 'prismarine-chat';
import { version } from './minecraft.mjs';
import { minecraftViewDistance } from './camera-settings.mjs';
import { canTarget, executeAction, inventory, nearbyEntities, stopControls } from './actions.mjs';
import { InvalidModelPlan, modelDecision } from './model.mjs';
import { survivalDecision } from './strategy.mjs';
import { createExplorer } from './exploration.mjs';
import { AgentMemory, isSearchMiss } from './agent-memory.mjs';
import { goalFlags } from './config.mjs';
import { breathing, lowAir, needsAir, watchAir } from './swimming.mjs';
import { flowers } from './flowers.mjs';

const landmarks = /(?:_log|_stem|_ore|portal|crafting_table|furnace|obsidian|^water$|^lava$|^gravel$|^stone$|^chest$|^wheat$|^hay_block$)/;
const bareEntityName = entity => entity.name || entity.type;
const point = position => position.toArray().map(value => Math.round(value * 10) / 10);
const landmarkIds = new WeakMap();
const planFinished = 'Previous plan finished.';
const stationaryActions = new Set(['chat', 'drop', 'eat', 'equip', 'find', 'wait']);
const resumed = 'Play resumed after an interruption.';
const died = new Error('The agent died.');
const actionFields = ['action', 'item', 'count', 'range', 'x', 'y', 'z', 'direction', 'entity', 'fuel', 'face', 'slot', 'channel'];

function loggedAction(action) {
  return Object.fromEntries(actionFields.flatMap(field => {
    const value = action[field];
    if (typeof value === 'string') return [[field, value.slice(0, 100)]];
    return Number.isFinite(value) ? [[field, value]] : [];
  }));
}

function progress(bot) {
  return {
    position: point(bot.entity.position), dimension: bot.game.dimension,
    inventory: JSON.stringify(inventory(bot)),
  };
}

function worldChange(bot, view, state, context) {
  if (!bot.isAlive || !bot.entity) return 'The agent needs to respawn.';
  if (!state) return null;
  if (bot.game.dimension !== state.dimension) return 'Entered a different dimension.';
  if (bot.cameraView !== view) return 'Respawned.';
  if (context.pvp().status !== state.pvp.status) return 'PvP status changed.';
  if (bot.health < state.health) return 'Took damage.';
  return null;
}

export function itemSummary(stack) {
  return stack ? { name: stack.displayName || stack.name, count: stack.count } : null;
}

export function agentInventory(bot) {
  if (!bot?.inventory) return null;
  const player = bot.inventory;
  const window = bot.currentWindow;
  const storage = window && window.hotbarStart - window.inventoryStart === 27 ? window : player;
  return {
    backpack: storage.slots.slice(storage.inventoryStart, storage.hotbarStart).map(itemSummary),
    hotbar: storage.slots.slice(storage.hotbarStart, storage.inventoryEnd).map(itemSummary),
    selected: bot.quickBarSlot,
    equipment: Object.fromEntries(['head', 'torso', 'legs', 'feet', 'off-hand'].map(slot => [
      slot, itemSummary(player.slots[bot.getEquipmentDestSlot(slot)]),
    ])),
  };
}

export function openBot(agent, port, context) {
  const bot = mineflayer.createBot({
    host: '127.0.0.1', port, version, username: agent.username, auth: 'offline',
    viewDistance: minecraftViewDistance, logErrors: false, hideErrors: true, checkTimeoutInterval: 45_000,
  });
  bot.loadPlugin(pathfinder.pathfinder);
  bot.terrainRevision = 0;
  const terrainChanged = () => { bot.terrainRevision++; };
  bot.on('chunkColumnLoad', terrainChanged).on('chunkColumnUnload', terrainChanged);
  bot.on('blockUpdate', (previous, current) => {
    if (previous?.type !== current?.type) terrainChanged();
  });
  let view = 0;
  let life = new AbortController();
  let ChatMessage;
  bot.on('spawn', () => {
    view++;
    if (life.signal.aborted) life = new AbortController();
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
  function recordDeath(message = null) {
    if (life.signal.aborted) {
      if (message && !agent.lastDeath.message) {
        agent.lastDeath.message = message;
        agent.detail = message;
        context.record('agent-death-cause', { deathNumber: agent.deathCount, message });
      }
      return;
    }
    agent.lastDeath = {
      number: ++agent.deathCount, message, dimension: bot.game?.dimension ?? null,
      position: bot.entity?.position ? point(bot.entity.position) : null,
    };
    agent.action = 'Respawning';
    agent.detail = message || '';
    context.record('agent-death', { death: agent.lastDeath });
    life.abort(died);
  }
  bot._client.on('death_combat_event', packet => {
    if (packet.playerId !== bot.entity?.id) return;
    let message;
    try {
      ChatMessage ??= loadChatMessage(bot.registry);
      message = ChatMessage.fromNotch(packet.message).toString()
        .replace(/\bSimAgent\d+\b/g, context.playerName)
        .replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);
    } catch {
      // Still record the death if Minecraft provides an unreadable cause.
    }
    recordDeath(message || null);
  });
  bot.on('death', () => recordDeath());
  bot.on('respawn', () => { view++; });
  Object.defineProperties(bot, {
    cameraView: { get: () => view },
    lifeSignal: { get: () => life.signal },
  });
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
  const nearby = nearbyEntities(bot);
  const flowerCooldown = context.flowerCooldown();
  const pendingGoals = context.pendingGoals(flowerCooldown);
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
  if (pendingGoals.includes('give_flower')) {
    const ids = flowers.map(name => bot.registry.blocksByName[name]?.id).filter(Number.isInteger);
    for (const coord of bot.findBlocks({ matching: ids, maxDistance: 24, count: 8 })) {
      const block = bot.blockAt(coord);
      if (block && !blocks.has(block.name)) blocks.set(block.name, { name: block.name, position: point(coord) });
    }
  }
  return {
    name: agent.name, team: agent.teamName, teamId: agent.team, dimension: bot.game.dimension,
    position: point(bot.entity.position), health: bot.health, food: bot.food,
    deathCount: agent.deathCount, lastDeath: agent.lastDeath,
    breathing: breathing(bot),
    timeOfDay: bot.time.timeOfDay, items, blocks: [...blocks.values()],
    nearby: nearby.slice(0, 32).map(entity => {
      const drop = entity.name === 'item' && entity.getDroppedItem?.();
      return {
        id: entity.id, name: bareEntityName(entity), type: entity.type,
        player: entity.username ? context.playerName(entity.username) : undefined,
        ...(drop ? { item: drop.name, count: drop.count } : {}),
        position: point(entity.position),
        distance: Math.round(entity.position.distanceTo(bot.entity.position)),
      };
    }),
    attackTargets: nearby.filter(entity => canTarget(entity, context)).slice(0, 12).map(entity => ({
      id: entity.id, name: entity.username ? context.playerName(entity.username) : bareEntityName(entity),
      distance: Math.round(entity.position.distanceTo(bot.entity.position)),
    })),
    teammates: context.teammates(), pendingGoals, scoreboard: context.scoreboard(),
    ...(flowerCooldown ? { flowerCooldown } : {}),
    chatChannels: context.chatChannels, messages: context.messages(), pvp: context.pvp(),
    previous: previous.slice(-10),
  };
}

async function act(bot, action, context, phaseSignal, trace) {
  const movement = new AbortController();
  const air = action.action === 'surface' ? null : watchAir(bot, phaseSignal,
    stationaryActions.has(action.action) && context.stayAfloat?.());
  const quarry = action.action === 'mine' && action.item === 'stone' && action.x === undefined;
  // Furnace progress is watched separately because four items at 1 TPS take over 13 minutes.
  const timeout = action.action === 'smelt' ? 900_000 : action.action === 'surface' ? 16_000 :
    action.action === 'build_nether_portal' ? 55_000 : quarry ? 28_000 : 18_000;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new DOMException(
    action.action === 'surface' ? 'Surface recovery timed out.' : 'The operation was aborted due to timeout', 'TimeoutError',
  )), timeout);
  const signal = AbortSignal.any([air?.signal ?? phaseSignal, movement.signal, deadline.signal]);
  const travelling = action.action === 'move' || action.action === 'explore';
  let movementTicks = 0;
  let position = bot.entity.position.clone();
  const checkMovement = () => {
    if (++movementTicks < 60 || !bot.entity) return;
    const next = bot.entity.position;
    if (next.distanceTo(position) < 1) {
      const error = new Error('Movement stalled.');
      error.name = 'MovementStalled';
      movement.abort(error);
    } else position = next.clone();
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
    return await Promise.race([executeAction(bot, action, context, signal, trace), interrupted]);
  } finally {
    clearTimeout(timer);
    air?.close();
    if (travelling) bot.off('physicsTick', checkMovement);
    signal.removeEventListener('abort', cancel);
    signal.removeEventListener('abort', interrupt);
    if (action.action === 'enter_portal') bot.clearControlStates();
  }
}

async function runAction(bot, action, context, phaseSignal, attempt, step) {
  const started = performance.now();
  const trace = {};
  let result;
  let success = false;
  try {
    result = await act(bot, action, context, phaseSignal, trace);
    success = true;
  } catch (error) {
    result = error.message || 'Action interrupted.';
  }
  result = result.slice(0, 240);
  const status = phaseSignal.aborted || result === lowAir.message ? 'interrupted' :
    !success ? 'failed' : isSearchMiss(action, result) ? 'no_match' : 'succeeded';
  context.record('agent-action', {
    attempt, step, action: loggedAction(action), durationMs: Math.round(performance.now() - started),
    status, result,
    ...(Object.keys(trace).length ? { trace } : {}),
  });
  return { success, result, status };
}

export async function controlAgent(bot, agent, context, model, stopSignal) {
  const saved = agent.savedPlanner;
  const recent = saved?.recent ?? [];
  const memory = new AgentMemory(saved?.memory);
  let modelStrategy = saved?.modelStrategy;
  let modelObjective = saved?.modelObjective;
  let reason = saved ? 'Resumed a saved run.' : 'Started the run.';
  let attempt = saved?.attempt ?? 0;
  let plannedDeaths = saved?.plannedDeaths ?? 0;
  const exploreTarget = createExplorer(undefined, saved?.exploration);
  let recoveringAir = false;
  let keepAfloat = false;
  let recoveryLife;
  const stayAfloat = () => {
    if (!breathing(bot).inWater) keepAfloat = false;
    return keepAfloat;
  };
  const actionContext = { ...context, exploreTarget, memory, stayAfloat };
  const startRecovery = () => {
    recoveringAir = true;
    recoveryLife = bot.lifeSignal;
  };
  agent.checkpointPlanner = () => ({ recent, memory: memory.checkpoint(), modelStrategy, modelObjective, attempt, plannedDeaths,
    exploration: exploreTarget.checkpoint() });
  const rememberAction = (action, { result, success, status }) => {
    agent.detail = result;
    recent.push({ action: action.action, item: action.item, result, success, status });
    if (recent.length > 10) recent.shift();
  };
  while (!stopSignal.aborted && agent.connected) {
    const phaseSignal = context.phaseSignal();
    const lifeSignal = bot.lifeSignal;
    if (!phaseSignal || lifeSignal.aborted || !bot.isAlive || !bot.entity) {
      await delay(200, undefined, { signal: stopSignal }).catch(() => {});
      continue;
    }
    const workSignal = AbortSignal.any([phaseSignal, lifeSignal]);
    if (agent.deathCount > plannedDeaths) {
      reason = ['You died and respawned.', agent.lastDeath?.message].filter(Boolean).join(' ');
    }
    attempt++;
    if (recoveryLife !== lifeSignal) {
      recoveringAir = false;
      keepAfloat = false;
    }
    if (recoveringAir || needsAir(bot)) {
      const action = { action: 'surface' };
      startRecovery();
      agent.action = 'Surfacing';
      agent.replanReason = lowAir.message;
      context.record('agent-plan', { attempt, source: 'emergency', reason: lowAir.message, steps: [action] });
      const outcome = await runAction(bot, action, actionContext, workSignal, attempt, 1);
      if (workSignal.aborted) {
        reason = lifeSignal.aborted ? died.message : resumed;
        continue;
      }
      rememberAction(action, outcome);
      const { success, result } = outcome;
      if (success) {
        recoveringAir = false;
        keepAfloat = breathing(bot).inWater;
      }
      reason = success ? 'Recovered air after surfacing.' : 'Surfacing failed. ' + result;
      continue;
    }
    let state;
    let view;
    const snapshot = () => {
      workSignal.throwIfAborted();
      if (!agent.connected || !bot.isAlive || !bot.entity) throw new Error('Agent is respawning.');
      view = bot.cameraView;
      state = observation(bot, agent, context, recent);
      memory.observe(state);
      state.memory = memory.snapshot(state.dimension, bot.terrainRevision);
      state.replanReason = reason;
      if (modelStrategy) state.strategy = modelStrategy;
      if (modelObjective) state.objective = modelObjective;
      return state;
    };
    let decision;
    let modelMs;
    if (model) {
      agent.action = 'Planning';
      if (reason !== planFinished) agent.replanReason = reason;
      const air = watchAir(bot, workSignal, stayAfloat());
      const started = performance.now();
      try {
        decision = await modelDecision(model, agent.instructions, snapshot, air.signal);
        modelMs = Math.round(performance.now() - started);
      } catch (error) {
        if (error instanceof InvalidModelPlan && !air.signal.aborted) {
          reason = error.message;
          agent.replanReason = reason;
          context.record('agent-plan-rejected', { attempt, model: model.name, durationMs: Math.round(performance.now() - started),
            reason });
          continue;
        }
        context.record('agent-model-error', { attempt, model: model.name, durationMs: Math.round(performance.now() - started),
          interrupted: air.signal.aborted, error: (error.message || 'Model request interrupted.').slice(0, 240) });
        if (lifeSignal.aborted) continue;
        if (air.signal.reason === lowAir) {
          startRecovery();
          reason = lowAir.message;
          continue;
        }
        if (!phaseSignal.aborted && agent.connected && bot.isAlive && bot.entity) {
          agent.detail = 'Model unavailable: ' + error.message.slice(0, 160);
          if (agent.instructions || model.api === 'responses') {
            await delay(3500, undefined, { signal: air.signal }).catch(() => {});
            if (phaseSignal.aborted) reason = resumed;
            continue;
          }
        }
      } finally {
        air.close();
      }
    }
    const interruption = () => lifeSignal.aborted ? died.message : phaseSignal.aborted || !agent.connected ? resumed :
      needsAir(bot) ? lowAir.message : worldChange(bot, view, state, context);
    if (!workSignal.aborted && agent.connected && bot.isAlive && bot.entity && !decision) snapshot();
    const changed = interruption() || (state && context.scoreboard().teams.some((team, index) =>
      team.score !== state.scoreboard.teams[index].score) && 'The public scoreboard changed.') ||
      (state?.flowerCooldown?.remainingSeconds > 0 && context.flowerCooldown().remainingSeconds === 0 &&
        'Your team can score another flower handoff.');
    if (changed) {
      if (changed === lowAir.message) startRecovery();
      if (decision) context.record('agent-plan-discarded', { attempt, model: model.name, modelMs, reason: changed,
        steps: (decision.steps ?? [decision]).map(loggedAction) });
      reason = changed;
      continue;
    }
    const usedModel = Boolean(decision);
    if (usedModel || !model) plannedDeaths = agent.deathCount;
    const previousObjective = agent.objective;
    const previousStrategy = agent.strategy;
    if (usedModel) {
      modelStrategy = decision.strategy ?? modelStrategy;
      modelObjective = decision.objective ?? modelObjective;
      agent.strategy = modelStrategy ?? null;
      agent.objective = modelObjective ?? modelStrategy ?? null;
    } else {
      const team = state.scoreboard.teams.find(team => team.id === state.teamId);
      const pendingGoals = state.pendingGoals.filter(goal => goal === 'give_flower' || !team.completedGoals.includes(goal));
      decision = survivalDecision(bot, { ...state, pendingGoals }, recent, attempt);
      agent.strategy = model ? 'Built-in survival policy while the model is unavailable.' : 'Built-in survival policy.';
      agent.objective = pendingGoals.map(goal => goalFlags[goal]).join(' · ') || 'Survive and explore';
    }
    const approachChanged = agent.objective !== previousObjective || agent.strategy !== previousStrategy;
    if (reason !== planFinished || approachChanged) {
      const explanation = usedModel && approachChanged && decision.planChange;
      agent.replanReason = explanation ? reason + ' ' + explanation : reason;
    }
    const steps = decision.steps ?? [decision];
    context.record('agent-plan', { attempt, source: usedModel ? 'model' : 'built-in', model: usedModel ? model.name : undefined,
      modelMs, objective: agent.objective, strategy: agent.strategy, reason, steps: steps.map(loggedAction) });
    reason = planFinished;
    for (const [index, action] of steps.entries()) {
      const beforeAction = interruption();
      if (beforeAction) {
        if (beforeAction === lowAir.message) startRecovery();
        reason = beforeAction;
        break;
      }
      const before = progress(bot);
      agent.action = [action.action.replaceAll('_', ' '), action.item].filter(value => typeof value === 'string').join(' ').slice(0, 100);
      if (!agent.detail.startsWith('Model unavailable:') || agent.instructions || !model) agent.detail = '';
      const outcome = await runAction(bot, action, actionContext, workSignal, attempt, index + 1);
      const { success, result } = outcome;
      if (workSignal.aborted) {
        reason = lifeSignal.aborted ? died.message : resumed;
        break;
      }
      rememberAction(action, outcome);
      if (success && action.action === 'surface') {
        recoveryLife = lifeSignal;
        keepAfloat = breathing(bot).inWater;
      }
      const stuck = result !== lowAir.message && bot.isAlive && bot.entity && memory.record(action, before, progress(bot), result, success);
      const nextReason = interruption() || (result === lowAir.message && result) || stuck || (!success && 'Action failed. ' + result);
      if (nextReason) {
        if (nextReason === lowAir.message) startRecovery();
        reason = nextReason;
        break;
      }
    }
    if (!usedModel) await delay(300, undefined, { signal: workSignal }).catch(() => {});
  }
}
