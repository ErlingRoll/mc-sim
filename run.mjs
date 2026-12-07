import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { agentInventory, itemSummary, openBot, controlAgent, waitForBot } from './agent.mjs';
import { stopControls } from './actions.mjs';
import { goalDetails } from './config.mjs';
import { flowerCooldownSeconds } from './flowers.mjs';
import { Minecraft } from './minecraft.mjs';
import { goalMessage, goalTeamCommands, installGoalPack, resetFlowerAdvancements, serverGoals } from './goal-pack.mjs';
import { OpenAIRate } from './openai-rate.mjs';
import { saveCheckpoint, savedController } from './checkpoints.mjs';

const shield = 'sim_grace';
const flowerGoal = 'give_flower';

function teamScore(progress) {
  return Object.entries(progress).reduce((score, [goal, hit]) => score + goalDetails[goal].points * (hit.count ?? 1), 0);
}

export class ActiveClock {
  constructor(now = () => performance.now()) {
    this.now = now;
    this.past = 0;
    this.started = null;
  }

  resume() { this.started ??= this.now(); }
  pause() {
    this.past = this.elapsed();
    this.started = null;
  }
  elapsed() { return this.past + (this.started === null ? 0 : this.now() - this.started); }
}

export function observedGoals(bot) {
  const found = [];
  const dimension = bot.game?.dimension?.replace(/^minecraft:/, '');
  if (dimension === 'the_nether' || dimension === 'nether') found.push('nether');
  if (dimension === 'the_end' || dimension === 'end') found.push('end');
  const items = bot.inventory?.items() ?? [];
  if (items.some(item => item.name === 'trident')) found.push('trident');
  if (items.some(item => item.name === 'diamond')) found.push('diamond');
  return found;
}

export class Run {
  constructor(config, { port, stateDir, model, bots = true, checkpoint }) {
    this.id = checkpoint?.id ?? randomUUID();
    this.config = config;
    this.port = port;
    this.stateDir = stateDir;
    this.restoring = Boolean(checkpoint);
    this.model = model;
    this.agentModel = model?.api === 'responses' ? { ...model, rate: new OpenAIRate() } : model;
    this.localBots = bots;
    this.dir = join(stateDir, this.id);
    this.minecraft = new Minecraft(port, this.dir, {
      seed: config.world.resolvedSeed, pvp: config.pvp.enabled,
      maxPlayers: config.teams.flatMap(team => team.agents).length + 4,
    });
    this.teams = config.teams.map(team => ({ ...team, progress: checkpoint?.progress?.[team.id] ?? {} }));
    this.agents = this.teams.flatMap(team => team.agents.map(agent => {
      const saved = checkpoint?.agents[agent.id];
      return {
        ...agent, team: team.id, teamName: team.name, connected: false, action: 'Connecting', detail: '',
        strategy: saved?.strategy ?? null, objective: saved?.objective ?? null, replanReason: saved?.replanReason ?? null,
        deathCount: saved?.deathCount ?? 0, lastDeath: saved?.lastDeath ?? null,
        achievedGoals: new Set(saved?.achievedGoals), savedPlanner: saved?.planner,
      };
    }));
    this.byUsername = new Map(this.agents.map(agent => [agent.username, agent]));
    this.bots = new Map();
    this.controllers = [];
    this.phase = 'starting';
    this.clock = new ActiveClock();
    this.clock.past = checkpoint?.elapsedMs ?? 0;
    this.lifetime = new AbortController();
    this.activity = null;
    this.teamChat = new Map(this.teams.map(team => [team.id, []]));
    this.allChat = [];
    for (const message of checkpoint?.chat ?? []) {
      if (message.channel === 'all') this.allChat.push(message);
      else if (message.channel === 'team') this.teamChat.get(message.team)?.push(message);
    }
    this.nextMessage = 1 + Math.max(0, ...this.allChat.map(message => message.id),
      ...[...this.teamChat.values()].flat().map(message => message.id));
    this.tickRate = checkpoint?.tickRate ?? config.tickRate;
    this.pvpActive = checkpoint?.pvpActive ?? (config.pvp.enabled && config.pvp.graceSeconds === 0);
    this.error = null;
    this.timer = null;
    this.log = null;
    this.logError = null;
    this.operations = Promise.resolve();
    this.minecraft.on('offline', error => {
      if (!this.lifetime.signal.aborted) {
        this.exclusive(() => this.finish('failed', error)).catch(console.error);
      }
    });
  }

  exclusive(work) {
    const pending = this.operations.then(work);
    this.operations = pending.catch(() => {});
    return pending;
  }

  record(type, fields = {}) {
    this.log?.write(JSON.stringify({ type, elapsedMs: Math.floor(this.clock.elapsed()), ...fields }) + '\n');
  }

  async start() {
    const signal = this.lifetime.signal;
    try {
      await mkdir(this.dir, { recursive: true });
      signal.throwIfAborted();
      this.log = createWriteStream(join(this.dir, 'events.ndjson'), { flags: 'a' });
      this.log.on('error', error => { this.logError = error.message; });
      if (!this.restoring) {
        this.record('world', { seed: this.config.world.resolvedSeed, goals: this.config.goals, pvp: this.config.pvp,
          chat: this.config.chat, model: this.model?.name ?? null });
      }
      // Previously saved runs need the repeatable flower advancement before Minecraft loads the world.
      if (!this.restoring || this.config.goals.includes(flowerGoal)) await installGoalPack(this.dir, this.id, this.config);
      signal.throwIfAborted();
      await this.minecraft.start(signal);
      if (this.restoring) await this.minecraft.batch(['tick freeze']);
      signal.throwIfAborted();
      if (this.localBots) {
        const goalMessages = new Map(this.config.goals.filter(goal => serverGoals.has(goal))
          .map(goal => [goalMessage(this.id, goal), goal]));
        const connections = this.agents.map(async agent => {
          const bot = openBot(agent, this.port, this.agentContext(agent));
          if (this.restoring) bot.physicsEnabled = false;
          this.bots.set(agent.id, bot);
          bot.on('game', () => this.observe(agent, bot));
          bot.on('health', () => this.observe(agent, bot));
          bot.on('messagestr', (text, position) => {
            if (position !== 'system') return;
            const goal = goalMessages.get(text);
            if (goal && (goal !== 'enemy_kill' || this.pvpActive)) this.completeGoal(agent, goal);
          });
          await waitForBot(bot, signal);
          bot.inventory.on('updateSlot', () => this.observe(agent, bot));
          agent.action = this.restoring ? 'Paused' : 'Ready';
        });
        await Promise.all(connections);
      }
      signal.throwIfAborted();
      if (!this.restoring && this.config.pvp.enabled && this.config.pvp.graceSeconds > 0) {
        await this.minecraft.batch([
          'team add ' + shield,
          'team modify ' + shield + ' friendlyFire false',
          ...this.agents.map(agent => 'team join ' + shield + ' ' + agent.username),
        ]);
      }
      signal.throwIfAborted();
      await this.minecraft.batch([
        ...(!this.restoring && this.config.goals.some(goal => ['enemy_kill', flowerGoal].includes(goal))
          ? goalTeamCommands(this.teams) : []),
        ...(this.restoring && this.config.goals.includes(flowerGoal) ? resetFlowerAdvancements(this.teams) : []),
        ...this.agents.map(agent => 'gamemode survival ' + agent.username),
        'tick rate ' + this.tickRate,
      ]);
      signal.throwIfAborted();
      if (this.restoring) {
        this.phase = 'paused';
        this.record('restored');
      } else {
        this.activity = new AbortController();
        this.phase = 'running';
        this.clock.resume();
        this.record('running');
      }
      this.timer = setInterval(() => this.advance(), 200);
      if (this.localBots) for (const agent of this.agents) {
        const bot = this.bots.get(agent.id);
        const task = controlAgent(bot, agent, this.agentContext(agent), this.agentModel, signal)
          .catch(error => { agent.action = 'Controller stopped'; agent.detail = error.message; });
        this.controllers.push(task);
      }
    } catch (error) {
      if (!signal.aborted) await this.exclusive(() => this.finish('failed', error));
    }
  }

  advance() {
    if (this.phase !== 'running') return;
    for (const agent of this.agents) this.observe(agent, this.bots.get(agent.id));
    if (!this.config.pvp.enabled || this.pvpActive || this.activatingPvp ||
      this.clock.elapsed() < this.config.pvp.graceSeconds * 1000) return;
    this.activatingPvp = true;
    this.exclusive(async () => {
      if (this.phase !== 'running' || this.pvpActive) return;
      await this.minecraft.batch(['team remove ' + shield]);
      this.pvpActive = true;
      this.record('pvp-active');
    }).catch(error => this.exclusive(() => this.finish('failed', error)))
      .catch(console.error)
      .finally(() => { this.activatingPvp = false; });
  }

  async pause() {
    if (this.phase !== 'running') throw new Error('The run is not running.');
    this.clock.pause();
    this.phase = 'paused';
    this.activity.abort();
    for (const bot of this.bots.values()) {
      stopControls(bot);
      bot.physicsEnabled = false;
    }
    await this.minecraft.batch(['tick freeze']);
    this.record('paused');
  }

  async resume() {
    if (this.phase !== 'paused') throw new Error('The run is not paused.');
    await this.minecraft.batch(['tick unfreeze']);
    for (const bot of this.bots.values()) bot.physicsEnabled = true;
    this.activity = new AbortController();
    this.clock.resume();
    this.phase = 'running';
    this.record('resumed');
  }

  async setTickRate(rate) {
    if (!['running', 'paused'].includes(this.phase)) throw new Error('Start a run before changing the tick speed.');
    await this.minecraft.batch(['tick rate ' + rate]);
    this.tickRate = rate;
    this.record('tick-rate', { rate });
  }

  async save() {
    if (!['running', 'paused'].includes(this.phase)) throw new Error('Start or restore a run before saving it.');
    if (this.phase === 'running') await this.pause();
    await this.minecraft.batch(['save-all flush']);
    await this.finish('saved');
    if (this.phase !== 'saved') throw new Error(this.error || 'The simulation could not be saved.');
  }

  checkpoint() {
    return {
      id: this.id, config: this.config, controller: savedController(this.model),
      elapsedMs: this.clock.elapsed(), tickRate: this.tickRate, pvpActive: this.pvpActive,
      progress: Object.fromEntries(this.teams.map(team => [team.id, team.progress])),
      chat: [this.allChat, ...this.teamChat.values()].flat().sort((a, b) => a.id - b.id),
      agents: Object.fromEntries(this.agents.map(agent => [agent.id, {
        strategy: agent.strategy, objective: agent.objective, replanReason: agent.replanReason,
        deathCount: agent.deathCount, lastDeath: agent.lastDeath,
        achievedGoals: [...agent.achievedGoals], planner: agent.checkpointPlanner?.() ?? agent.savedPlanner,
      }])),
    };
  }

  async finish(phase, error) {
    if (this.lifetime.signal.aborted) return;
    this.phase = 'stopping';
    this.clock.pause();
    this.error = error?.message ?? null;
    clearInterval(this.timer);
    this.lifetime.abort();
    this.activity?.abort();
    for (const bot of this.bots.values()) {
      stopControls(bot);
      bot.end();
    }
    await Promise.allSettled(this.controllers);
    try {
      await this.minecraft.stop();
      if (phase === 'saved') await saveCheckpoint(this.stateDir, this.checkpoint());
    } catch (stopError) {
      this.error ??= stopError.message;
    }
    this.phase = this.error ? 'failed' : phase;
    this.record(this.phase, { error: this.error });
    if (this.log) await new Promise(resolve => this.log.end(resolve));
  }

  observe(agent, bot) {
    if (this.phase !== 'running' || !agent.connected || !bot?.entity) return;
    for (const goal of observedGoals(bot)) this.completeGoal(agent, goal);
  }

  completeGoal(agent, goal) {
    if (!['running', 'paused'].includes(this.phase) || !agent.connected ||
      !this.config.goals.includes(goal)) return;
    const team = this.teams.find(item => item.id === agent.team);
    const previous = team.progress[goal];
    const elapsedMs = Math.floor(this.clock.elapsed());
    const hit = { agent: agent.name, elapsedMs };
    if (goal === flowerGoal) {
      if (this.flowerCooldown(team, elapsedMs).remainingSeconds > 0) return;
      hit.count = previous ? (previous.count ?? 1) + 1 : 1;
    } else {
      if (agent.achievedGoals.has(goal)) return;
      agent.achievedGoals.add(goal);
      if (previous) return;
    }
    team.progress[goal] = hit;
    this.record('goal', { team: team.id, goal, ...hit, points: goalDetails[goal].points, score: teamScore(team.progress) });
  }

  flowerCooldown(team, elapsedMs = Math.floor(this.clock.elapsed())) {
    const last = team.progress[flowerGoal];
    const remainingSeconds = last ? Math.max(0, flowerCooldownSeconds - Math.floor((elapsedMs - last.elapsedMs) / 1000)) : 0;
    return { remainingSeconds };
  }

  agentContext(agent) {
    const team = this.teams.find(item => item.id === agent.team);
    const flags = this.config.chat;
    const flowerEnabled = this.config.goals.includes(flowerGoal);
    const recentChat = (enabled, history, now) => enabled
      ? history.slice(-16).map(({ sender, text, elapsedMs }) => ({ sender, text, secondsAgo: Math.floor((now - elapsedMs) / 1000) }))
      : [];
    return {
      phaseSignal: () => this.phase === 'running' ? this.activity.signal : null,
      record: (type, fields) => this.record(type, { agent: agent.name, agentId: agent.id, ...fields }),
      pendingGoals: (cooldown = this.flowerCooldown(team)) => this.config.goals.filter(goal => goal === flowerGoal
        ? cooldown.remainingSeconds === 0 : !agent.achievedGoals.has(goal)),
      flowerCooldown: () => flowerEnabled ? this.flowerCooldown(team) : undefined,
      scoreboard: () => ({
        goals: [...this.config.goals],
        goalDetails: Object.fromEntries(this.config.goals.map(goal => [goal, goalDetails[goal]])),
        teams: this.teams.map(({ id, name, progress }) => ({
          id, name, score: teamScore(progress), completedGoals: this.config.goals.filter(goal => Boolean(progress[goal])),
        })),
      }),
      teammates: () => team.agents.filter(item => item.id !== agent.id).map(item => item.name),
      chatChannels: ['team', 'all'].filter(channel => flags[channel]),
      chat: (channel, body) => this.sendChat(agent, channel, body),
      messages: () => {
        const now = this.clock.elapsed();
        return { team: recentChat(flags.team, this.teamChat.get(agent.team), now), all: recentChat(flags.all, this.allChat, now) };
      },
      canAttack: username => this.pvpActive && this.phase === 'running' && this.byUsername.has(username),
      pvp: () => this.pvpState(),
      playerName: username => this.byUsername.get(username)?.name ?? 'Spectator',
    };
  }

  sendChat(agent, channel, body) {
    if (this.phase !== 'running') throw new Error('The run is paused or stopped.');
    if (!['team', 'all'].includes(channel) || !this.config.chat[channel]) throw new Error('That chat channel is disabled.');
    if (typeof body !== 'string') throw new Error('Provide a message.');
    const text = body.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 240);
    if (!text) throw new Error('Provide a message.');
    const message = {
      id: this.nextMessage++, channel, team: agent.team, sender: agent.name, text,
      elapsedMs: Math.floor(this.clock.elapsed()),
    };
    const history = channel === 'team' ? this.teamChat.get(agent.team) : this.allChat;
    history.push(message);
    if (history.length > 250) history.shift();
    this.record('chat', message);
  }

  camera(id, view) {
    const bot = this.bots.get(id);
    return bot?.entity && bot.cameraView === view && ['running', 'paused'].includes(this.phase) ? bot : null;
  }

  pvpState(elapsedMs = this.clock.elapsed()) {
    const status = !this.config.pvp.enabled ? 'off' : this.pvpActive ? 'active' : 'grace';
    const remainingSeconds = status === 'grace' ? Math.max(0, Math.ceil(this.config.pvp.graceSeconds - elapsedMs / 1000)) : 0;
    return { status, remainingSeconds };
  }

  snapshot(inventoryFor = new Set()) {
    const elapsedMs = Math.floor(this.clock.elapsed());
    const chat = [this.allChat, ...this.teamChat.values()].flat().sort((a, b) => a.id - b.id);
    return {
      id: this.id, phase: this.phase, error: this.error, logError: this.logError, model: this.model?.name ?? null,
      seed: this.config.world.resolvedSeed, goals: this.config.goals, elapsedMs,
      tickRate: this.tickRate, chat, chatSettings: this.config.chat,
      pvp: this.pvpState(elapsedMs),
      teams: this.teams.map(team => ({
        id: team.id, name: team.name, progress: team.progress, score: teamScore(team.progress),
        ...(this.config.goals.includes(flowerGoal) ? { flowerCooldown: this.flowerCooldown(team, elapsedMs) } : {}),
      })),
      agents: this.agents.map(({ id, username, name, team, connected, action, detail, strategy, objective, replanReason }) => {
        const bot = this.bots.get(id);
        const position = connected && bot?.isAlive ? bot.entity?.position : null;
        return {
          id, username, name, team, action, detail, strategy, objective, replanReason, connected,
          dimension: bot?.game?.dimension, health: bot?.health, food: bot?.food,
          heldItem: connected ? itemSummary(bot?.heldItem) : null,
          position: position ? { x: position.x, z: position.z } : null,
          view: connected && bot?.entity && ['running', 'paused'].includes(this.phase) ? bot.cameraView : null,
          ...(inventoryFor.has(id) ? { inventory: connected ? agentInventory(bot) : null } : {}),
        };
      }),
    };
  }
}
