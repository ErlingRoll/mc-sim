import { createAgentMap, readableDimension } from './agent-map.js';

const find = id => document.getElementById('sim-' + id);
const [setupTab, monitorTab] = document.querySelectorAll('.sim-nav button');
const start = find('start');
const pause = find('pause');
const stop = find('stop');
const saveExit = find('save-exit');
const restart = find('restart');
const restartLauncher = find('restart-launcher');
const savedRun = find('saved-run');
const restore = find('restore');
const savedDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const seed = find('seed');
const grace = find('grace');
const tick = find('tick');
const tickButton = find('apply-tick');
const teamChatFilter = find('team-chat-filter');
const grid = find('cameras');
const cameraPanel = find('camera-panel');
const controller = find('controller');
const openAIModel = find('openai-model');
const storageKey = 'mc-sim-setup-v1';
const tiles = new Map();
const openInventories = new Set();
let settings;
let state;
let busy = null;
let monitorOpen = false;
let cameraFocus = null;
let lastRunId = null;
let lastProgress;
const chatVersions = new Map();
const renderAgentMap = createAgentMap(focusCamera);
let tickEdited = false;
let savedSeedMode;
let openAIModels;
let loadingModels = false;
let modelsError;
let awaitingLauncher = false;
let restartingLauncher;
let savedOptions;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, className, onClick) {
  const node = element('button', className, label);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function alert(message) {
  find('notice').hidden = !message;
  setText(find('notice'), message || '');
}

function readSettings(defaults) {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (saved?.teams?.length && saved.world && saved.pvp && saved.chat && Array.isArray(saved.goals)) {
      return { ...saved, controller: saved.controller ?? structuredClone(defaults.controller) };
    }
  } catch {
    // Storage can be unavailable in a private browsing session.
  }
  return structuredClone(defaults);
}

function saveSettings() {
  try { localStorage.setItem(storageKey, JSON.stringify(settings)); } catch {}
}

function tabs(open) {
  monitorOpen = open;
  find('setup').hidden = open;
  find('monitor').hidden = !open;
  setupTab.setAttribute('aria-pressed', String(!open));
  monitorTab.setAttribute('aria-pressed', String(open));
  find('start').parentElement.hidden = open;
  setText(find('heading'), open ? 'Monitor' : 'Agent setup');
  if (open && state) renderCameras(state.run);
}

function active(run) {
  return run && ['running', 'paused'].includes(run.phase);
}

function inProgress(run) {
  return run && !['stopped', 'failed', 'saved'].includes(run.phase);
}

function syncSetup() {
  if (!settings) return;
  const seeded = settings.world.mode === 'seeded';
  seed.disabled = !seeded;
  find('seed-label').hidden = !seeded;
  find('random-note').hidden = seeded;
  if (savedSeedMode !== seeded) {
    seed.value = settings.world.seed;
    savedSeedMode = seeded;
  }
  grace.disabled = !settings.pvp.enabled;
  setText(find('goal-count'), settings.goals.length ? settings.goals.length + ' selected' : 'Select at least one');
  const enemyGoalUnavailable = settings.goals.includes('enemy_kill') &&
    (!settings.pvp.enabled || settings.teams.length < 2);
  const flowerGoalUnavailable = settings.goals.includes('give_flower') && settings.teams.length < 2;
  const requirement = enemyGoalUnavailable ? 'Kill an enemy player requires PvP and at least two teams.' :
    flowerGoalUnavailable ? 'Give a flower to a rival requires at least two teams.' : '';
  find('goal-requirement').hidden = !requirement;
  setText(find('goal-requirement'), requirement);
  const agents = settings.teams.flatMap(team => team.agents);
  const openAISelected = settings.controller.provider === 'openai';
  const configured = settings.controller.provider === 'configured' && Boolean(state.model);
  const openAIValid = Boolean(openAISelected && openAIModels?.includes(settings.controller.model));
  const needsModel = !configured && !openAIValid && agents.some(agent => agent.instructions.trim());
  find('openai-model-label').hidden = !openAISelected || !state.openAIReady;
  openAIModel.disabled = !openAIModels?.length || loadingModels;
  let modelNote = '';
  if (openAISelected) {
    if (!state.openAIReady) modelNote = 'Add MC_SIM_OPENAI_API_KEY to .env and restart the launcher to connect OpenAI.';
    else if (loadingModels) modelNote = 'Loading OpenAI models…';
    else if (modelsError) modelNote = modelsError;
    else if (openAIModels?.length === 0) modelNote = 'No supported text models are available for this API key.';
  }
  setText(find('controller-note'), modelNote);
  find('controller-note').hidden = !modelNote;
  find('retry-models').hidden = !openAISelected || !modelsError || loadingModels;
  start.disabled = Boolean(busy || awaitingLauncher || state.setupError || inProgress(state.run) || !settings.goals.length || requirement ||
    (openAISelected && !openAIValid) ||
    (seeded && !seed.value.trim()) || (settings.pvp.enabled && (!grace.validity.valid || grace.value === '')) ||
    !settings.teams.length || settings.teams.some(team => !team.name.trim() || !team.agents.length) ||
    agents.some(agent => !agent.name.trim()) || needsModel);
  setText(find('model'), needsModel ? 'Choose a model to use written instructions.' : '');
}

async function loadOpenAIModels() {
  if (settings.controller.provider !== 'openai' || !state.openAIReady || openAIModels || loadingModels) return;
  loadingModels = true;
  modelsError = null;
  syncSetup();
  try {
    const response = await fetch('/api/openai-models', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    openAIModels = data.models;
    openAIModel.replaceChildren(new Option('Choose a model', ''), ...openAIModels.map(name => new Option(name, name)));
    openAIModel.value = openAIModels.includes(settings.controller.model) ? settings.controller.model : '';
  } catch (error) {
    modelsError = error.message;
  } finally {
    loadingModels = false;
    syncSetup();
  }
}

function bindField(labelText, value, maxLength, onInput, tag = 'input') {
  const label = element('label', 'sim-field', labelText);
  const field = element(tag);
  field.value = value;
  field.maxLength = maxLength;
  field.autocomplete = 'off';
  field.addEventListener('input', () => { onInput(field.value); saveSettings(); syncSetup(); });
  label.append(field);
  return { label, field };
}

function renderTeams() {
  const agents = settings.teams.flatMap(team => team.agents);
  const names = agents.map(agent => agent.name);
  const roster = find('teams');
  const focus = document.activeElement;
  const savedFocus = focus?.getAttribute('data-focus');
  roster.replaceChildren();
  const update = () => { saveSettings(); renderTeams(); syncSetup(); };
  const addAgent = team => {
    let number = names.length + 1;
    while (names.includes('Agent ' + number)) number++;
    team.agents.push({ name: 'Agent ' + number, instructions: '' });
    update();
  };
  settings.teams.forEach((team, teamIndex) => {
    const section = element('section', 'sim-team');
    section.dataset.team = teamIndex;
    section.setAttribute('aria-label', (team.name || 'Unnamed') + ' team');
    const header = element('div', 'sim-team-head');
    const teamField = bindField('', team.name, state.limits.name, value => {
      team.name = value;
      section.setAttribute('aria-label', (value || 'Unnamed') + ' team');
    });
    teamField.label.className = 'sim-team-name';
    teamField.field.setAttribute('aria-label', 'Team ' + (teamIndex + 1) + ' name');
    const actions = element('div', 'sim-team-actions');
    const add = button('Add agent', 'sim-quiet', () => addAgent(team));
    add.dataset.focus = 'add-agent-' + teamIndex;
    add.disabled = agents.length >= state.limits.agents;
    const remove = button('Remove team', 'sim-remove', () => {
      settings.teams.splice(teamIndex, 1);
      update();
      find('add-team').focus();
    });
    remove.disabled = settings.teams.length <= 1;
    remove.setAttribute('aria-label', 'Remove team ' + (teamIndex + 1));
    actions.append(add, remove);
    header.append(teamField.label, actions);
    const list = element('div', 'sim-agent-list');
    team.agents.forEach((agent, agentIndex) => {
      const card = element('article', 'sim-agent');
      const top = element('div', 'sim-agent-head');
      const agentField = bindField('Agent name', agent.name, state.limits.name, value => {
        agent.name = value;
        identify();
      });
      const instructions = bindField('Instructions · optional', agent.instructions, state.limits.instructions,
        value => { agent.instructions = value; }, 'textarea');
      instructions.field.rows = 2;
      const remove = button('Remove', 'sim-remove', () => {
        team.agents.splice(agentIndex, 1);
        update();
        roster.querySelector('[data-focus="add-agent-' + teamIndex + '"]')?.focus();
      });
      const identify = () => {
        const name = agent.name || 'unnamed agent';
        instructions.field.setAttribute('aria-label', 'Instructions for ' + name);
        remove.setAttribute('aria-label', 'Remove ' + name);
      };
      identify();
      top.append(agentField.label, remove);
      card.append(top, instructions.label);
      list.append(card);
    });
    if (!team.agents.length) list.append(element('p', 'sim-muted sim-no-agents', 'Add at least one agent to this team.'));
    section.append(header, list);
    roster.append(section);
  });
  find('add-team').disabled = settings.teams.length >= state.limits.teams || agents.length >= state.limits.agents;
  if (savedFocus) roster.querySelector('[data-focus="' + savedFocus + '"]')?.focus();
}

function goalCost(goal) {
  const { points, difficulty } = state.goalDetails[goal];
  return difficulty + ' · ' + points + ' pt' + (points === 1 ? '' : 's');
}

function initialize() {
  settings = readSettings(state.defaults);
  if (state.model) controller.append(new Option(state.model + ' · configured server', 'configured'));
  if (!Array.from(controller.options).some(option => option.value === settings.controller?.provider)) {
    settings.controller = structuredClone(state.defaults.controller);
  }
  controller.value = settings.controller.provider;
  controller.disabled = false;
  const goals = find('goals');
  for (const [value, label] of Object.entries(state.goalFlags)) {
    const row = element('label');
    const box = element('input');
    box.type = 'checkbox';
    box.value = value;
    box.checked = settings.goals.includes(value);
    row.append(box, element('span', '', label), element('small', 'sim-muted sim-goal-cost', goalCost(value)));
    goals.append(row);
  }
  for (const radio of document.querySelectorAll('input[name="sim-world"]')) {
    radio.checked = radio.value === settings.world.mode;
  }
  find('allow-team-chat').checked = settings.chat.team;
  find('allow-all-chat').checked = settings.chat.all;
  find('allow-pvp').checked = settings.pvp.enabled;
  grace.max = state.limits.graceSeconds;
  grace.value = settings.pvp.graceSeconds;
  tick.min = state.limits.minTickRate;
  tick.max = state.limits.maxTickRate;
  renderTeams();
  if (state.run || state.savedRuns?.length) tabs(true);
  void loadOpenAIModels();
}

function updateChoices() {
  if (!settings) return;
  settings.world.mode = document.querySelector('input[name="sim-world"]:checked').value;
  settings.world.seed = seed.value;
  settings.goals = Array.from(find('goals').querySelectorAll('input:checked'), box => box.value);
  settings.chat = { team: find('allow-team-chat').checked, all: find('allow-all-chat').checked };
  settings.pvp.enabled = find('allow-pvp').checked;
  if (grace.validity.valid && grace.value !== '') settings.pvp.graceSeconds = grace.valueAsNumber;
  saveSettings();
  syncSetup();
}

function duration(ms) {
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60);
  const tail = String(seconds % 60).padStart(2, '0');
  return hours ? hours + ':' + String(minutes % 60).padStart(2, '0') + ':' + tail : minutes + ':' + tail;
}

function cameraGauge(label, kind, caption) {
  const node = element('div', 'sim-hud-gauge sim-hud-' + kind);
  const heading = element('span', 'sim-hud-caption', caption);
  heading.setAttribute('aria-hidden', 'true');
  const meter = element('progress');
  meter.max = 20;
  meter.setAttribute('aria-label', label);
  const value = element('span', 'sim-hud-value');
  value.setAttribute('aria-hidden', 'true');
  node.append(heading, meter, value);
  return { node, meter, value };
}

function cameraHud(agentName) {
  const node = element('div', 'sim-camera-hud');
  node.setAttribute('role', 'group');
  node.setAttribute('aria-label', agentName + ' HUD');
  const health = cameraGauge('Health', 'health', '♥');
  const hunger = cameraGauge('Hunger', 'hunger', 'Hunger');
  const heldItem = element('strong', 'sim-hud-item');
  const hand = element('span', 'sim-hud-hand');
  hand.append(element('span', 'sim-hud-caption', 'Holding'), heldItem);
  node.append(health.node, hunger.node, hand);
  return { node, health, hunger, heldItem };
}

function renderCameraHud(hud, agent, source) {
  hud.node.hidden = !source || !agent.connected;
  if (hud.node.hidden) return;
  for (const [gauge, raw] of [[hud.health, agent.health], [hud.hunger, agent.food]]) {
    gauge.node.hidden = !Number.isFinite(raw);
    if (gauge.node.hidden) continue;
    gauge.meter.value = raw;
    setText(gauge.value, String(Math.ceil(raw)));
  }
  const item = agent.heldItem;
  const label = item ? item.name + (item.count > 1 ? ' ×' + item.count : '') : 'Empty hand';
  setText(hud.heldItem, label);
  hud.heldItem.title = label;
}

function inventoryGroup(title, items, labels = [], selected = null) {
  const group = element('div', 'sim-inventory-group');
  const list = element('ol', 'sim-inventory-slots');
  list.setAttribute('aria-label', title);
  items.forEach((item, index) => {
    const cell = element('li', 'sim-inventory-slot');
    if (index === selected) cell.setAttribute('aria-current', 'true');
    if (labels[index]) cell.append(element('span', 'sim-muted sim-slot-label', labels[index]));
    if (item) {
      cell.append(element('span', 'sim-slot-item', item.name));
      if (item.count > 1) cell.append(element('span', 'sim-muted sim-slot-count', '×' + item.count));
    } else {
      cell.append(element('span', 'sim-sr', 'Empty'));
    }
    list.append(cell);
  });
  group.append(element('h3', '', title), list);
  return group;
}

function renderInventory(tile, agent) {
  const open = openInventories.has(agent.id);
  tile.inventory.hidden = !open;
  tile.inventoryButton.setAttribute('aria-expanded', String(open));
  const label = open ? 'Hide inventory' : 'Inventory';
  setText(tile.inventoryButton, label);
  tile.inventoryButton.setAttribute('aria-label', label + ' for ' + agent.name);
  if (!open) return;

  const inventory = agent.inventory;
  const key = JSON.stringify(inventory);
  if (tile.inventoryKey === key) return;
  tile.inventoryKey = key;
  if (!inventory) {
    const status = inventory === null ? 'Inventory unavailable.' : 'Loading inventory…';
    tile.inventory.replaceChildren(element('p', 'sim-muted', status));
    return;
  }
  const hotbarNumbers = inventory.hotbar.map((_, index) => String(index + 1));
  const gear = inventory.equipment;
  tile.inventory.replaceChildren(
    inventoryGroup('Hotbar', inventory.hotbar, hotbarNumbers, inventory.selected),
    inventoryGroup('Backpack', inventory.backpack),
    inventoryGroup('Equipment', [gear.head, gear.torso, gear.legs, gear.feet, gear['off-hand']],
      ['Head', 'Chest', 'Legs', 'Feet', 'Off hand']),
  );
}

function teamLabels(run) {
  return new Map(run?.teams.map((team, index) => [team.id, { name: team.name, index }]));
}

function focusCamera(id) {
  cameraFocus = id;
  renderCameras(state.run);
  find('show-all').focus();
}

function renderCameras(run) {
  if (!monitorOpen || !inProgress(run)) {
    grid.replaceChildren();
    tiles.clear();
    cameraPanel.hidden = true;
    return;
  }
  cameraPanel.hidden = false;
  find('show-all').hidden = !cameraFocus;
  find('fullscreen').hidden = !document.fullscreenEnabled;
  grid.classList.toggle('sim-camera-focused', Boolean(cameraFocus));
  const teams = teamLabels(run);
  renderAgentMap(run, teams);
  for (const agent of run.agents) {
    let tile = tiles.get(agent.id);
    if (!tile) {
      const node = element('article', 'sim-camera');
      const team = teams.get(agent.team);
      node.dataset.team = team.index;
      const view = element('div', 'sim-camera-view');
      const name = button(agent.name, 'sim-camera-name', () => focusCamera(agent.id));
      name.setAttribute('aria-label', 'Focus camera for ' + agent.name + ', ' + team.name + ' team');
      const identity = element('div', 'sim-camera-identity');
      identity.append(name, element('span', 'sim-camera-team', team.name));
      const meta = element('span', 'sim-muted');
      const inventory = element('section', 'sim-camera-inventory');
      inventory.id = 'sim-inventory-' + agent.id;
      inventory.setAttribute('aria-label', 'Inventory for ' + agent.name);
      inventory.hidden = true;
      const inventoryButton = button('Inventory', 'sim-quiet sim-inventory-button', () => {
        if (openInventories.has(agent.id)) openInventories.delete(agent.id);
        else openInventories.add(agent.id);
        renderCameras(state.run);
      });
      inventoryButton.setAttribute('aria-controls', inventory.id);
      const tools = element('div', 'sim-camera-tools');
      tools.append(meta, inventoryButton);
      const label = element('div', 'sim-camera-label');
      label.append(identity, tools);
      const plan = element('div', 'sim-camera-plan');
      const objective = element('span');
      const goal = element('p', 'sim-camera-objective');
      goal.append(element('strong', '', 'Goal'), ' ', objective);
      const summary = element('span');
      const strategy = element('p');
      strategy.append(element('strong', '', 'Strategy'), ' ', summary);
      const reason = element('span');
      const replan = element('p', 'sim-muted');
      replan.append(element('strong', '', 'Last replan'), ' ', reason);
      plan.append(goal, strategy, replan);
      const detail = element('p', 'sim-camera-detail sim-muted');
      const hud = cameraHud(agent.name);
      node.append(view, label, plan, detail, inventory);
      grid.append(node);
      tile = { node, view, hud, meta, objective, strategy, summary, replan, reason, detail, name,
        inventory, inventoryButton, inventoryKey: null, source: null };
      tiles.set(agent.id, tile);
    }
    tile.node.hidden = Boolean(cameraFocus && cameraFocus !== agent.id);
    tile.name.disabled = cameraFocus === agent.id;
    const source = agent.view !== null ? '/camera/' + run.id + '/' + agent.id + '/' + agent.view + '/' : null;
    const placeholder = agent.connected ? 'Preparing camera…' : run.phase === 'starting' ? 'Connecting…' : 'Agent disconnected';
    if (source !== tile.source || !tile.view.childNodes.length) {
      tile.view.replaceChildren();
      tile.source = source;
      if (source) {
        const frame = element('iframe');
        frame.title = 'First-person view from ' + agent.name;
        frame.src = source;
        tile.view.append(frame, tile.hud.node);
      } else tile.view.append(element('span', 'sim-muted', placeholder));
    } else if (!source) setText(tile.view.firstChild, placeholder);
    renderCameraHud(tile.hud, agent, source);
    const health = !source && Number.isFinite(agent.health) ? Math.ceil(agent.health) + ' HP' : '';
    setText(tile.meta, [readableDimension(agent.dimension), health].filter(Boolean).join(' · '));
    setText(tile.objective, agent.objective || agent.strategy || 'Waiting for a plan…');
    tile.strategy.hidden = !agent.strategy || !agent.objective || agent.strategy === agent.objective;
    setText(tile.summary, agent.strategy || '');
    tile.replan.hidden = !agent.replanReason;
    setText(tile.reason, agent.replanReason || '');
    setText(tile.detail, [agent.action, agent.detail].filter(Boolean).join(' · '));
    renderInventory(tile, agent);
  }
}

function renderProgress(run) {
  const key = JSON.stringify(run?.teams ?? null);
  if (key === lastProgress) return;
  lastProgress = key;
  find('no-run').hidden = Boolean(run);
  const container = find('progress');
  const totals = find('team-scores');
  totals.hidden = !run;
  container.replaceChildren();
  totals.replaceChildren();
  if (!run) return;
  const goals = Object.keys(state.goalFlags).filter(goal => run.goals.includes(goal));
  for (const [index, team] of run.teams.entries()) {
    const total = element('li');
    total.dataset.team = index;
    total.append(element('span', '', team.name), element('strong', '', team.score + ' pts'));
    totals.append(total);
    const box = element('section', 'sim-progress-team');
    box.dataset.team = index;
    const heading = element('header');
    heading.append(element('h3', '', team.name), element('strong', '', team.score + ' pts'));
    const list = element('ul');
    for (const goal of goals) {
      const hit = team.progress[goal];
      const row = element('li');
      const description = element('span', '', state.goalFlags[goal]);
      description.append(element('small', 'sim-muted', goalCost(goal)));
      row.append(description);
      const status = element('span', hit ? 'sim-achieved' : 'sim-muted', hit ? 'Done' : 'Pending');
      if (goal === 'give_flower') {
        const remaining = team.flowerCooldown.remainingSeconds;
        status.textContent = (hit?.count ?? (hit ? 1 : 0)) + ' scored';
        status.append(element('small', 'sim-muted', remaining ? 'Ready in ' + remaining + 's' : 'Ready'));
      }
      if (hit) status.title = hit.agent + ' at ' + duration(hit.elapsedMs);
      row.append(status);
      list.append(row);
    }
    const complete = run.goals.every(goal => team.progress[goal]);
    box.append(heading, list);
    if (complete) {
      const label = run.goals.includes('give_flower') ? 'All selected goals scored at least once' : 'All selected goals complete';
      box.append(element('p', 'sim-achieved sim-muted', label));
    }
    container.append(box);
  }
}

function renderChat(run) {
  const reference = run?.id ?? null;
  const teams = teamLabels(run);
  if (teamChatFilter.dataset.run !== (reference ?? '')) {
    teamChatFilter.dataset.run = reference ?? '';
    teamChatFilter.replaceChildren(new Option('All teams', ''),
      ...Array.from(teams, ([id, team]) => new Option(team.name, id)));
    find('team-chat-filter-label').hidden = !run?.chatSettings.team || teams.size < 2;
  }
  renderChatFeed('team', run, teams, teamChatFilter.value);
  renderChatFeed('all', run, teams);
}

function renderChatFeed(channel, run, teams, team = '') {
  const messages = (run?.chat ?? []).filter(message => message.channel === channel && (!team || message.team === team));
  const available = run?.chatSettings[channel];
  const feed = [run?.id, team].join('/');
  const key = [feed, available, messages.length, messages.at(-1)?.id].join('/');
  if (chatVersions.get(channel) === key) return;
  chatVersions.set(channel, key);
  const list = find(channel + '-chat-messages');
  const empty = find(channel + '-chat-empty');
  const scrollTop = list.scrollTop;
  const showLatest = list.dataset.feed !== feed || list.scrollHeight - scrollTop - list.clientHeight <= 45;
  list.dataset.feed = feed;
  empty.hidden = Boolean(messages.length);
  list.hidden = !messages.length;
  setText(empty, !run ? 'Start a run to view chat.' : !available ? 'This channel is off for this run.' : 'No messages yet.');
  list.replaceChildren();
  for (const message of messages) {
    const row = element('li', 'sim-chat-message');
    const senderTeam = teams.get(message.team);
    if (senderTeam) row.dataset.team = senderTeam.index;
    const time = element('time', 'sim-muted', duration(message.elapsedMs));
    time.dateTime = 'PT' + Math.floor(message.elapsedMs / 1000) + 'S';
    const header = element('div', 'sim-chat-message-header');
    header.append(element('strong', '', message.sender), element('span', 'sim-muted', senderTeam?.name));
    const body = element('div');
    body.append(header, element('p', '', message.text));
    row.append(time, body);
    list.append(row);
  }
  list.scrollTop = showLatest ? list.scrollHeight : scrollTop;
}

function renderSavedRuns() {
  const runs = state.savedRuns ?? [];
  const showingSaves = Boolean(runs.length && !inProgress(state.run) && !awaitingLauncher);
  find('saved-panel').hidden = !showingSaves;
  find('run-panel').hidden = showingSaves && !state.run;
  const key = JSON.stringify(runs);
  if (key !== savedOptions) {
    savedOptions = key;
    const previous = savedRun.value;
    savedRun.replaceChildren(...runs.map(run => new Option(run.error ? 'Unreadable save · ' + run.id.slice(0, 8) :
      savedDate.format(new Date(run.savedAt)) + ' · ' + duration(run.elapsedMs) + ' played', run.id)));
    if (runs.some(run => run.id === previous)) savedRun.value = previous;
  }
  const selected = runs.find(run => run.id === savedRun.value);
  restore.disabled = Boolean(busy || awaitingLauncher || state.setupError || !selected || selected.error);
  setText(find('saved-note'), selected?.error || (selected ? 'Reopens paused · Seed ' + selected.seed : 'The world reopens paused.'));
}

function render() {
  const run = state.run;
  if ((run?.id ?? null) !== lastRunId) {
    lastRunId = run?.id ?? null;
    cameraFocus = null;
    openInventories.clear();
    tiles.clear();
    grid.replaceChildren();
    tickEdited = false;
    lastProgress = undefined;
  }
  setText(find('connection'), state.setupError ? 'Setup required' : 'Java ' + state.version + ' · local');
  if (state.setupError) alert(state.setupError);
  else if (run?.error || state.launcherError) alert(run?.error || state.launcherError);
  const pendingPhase = { start: 'Starting', stop: 'Stopping', restart: 'Restarting', 'save-exit': 'Saving', restore: 'Restoring', 'restart-launcher': 'Restarting' }[busy];
  setText(find('run-state'), (restartingLauncher ? 'Restarting' : pendingPhase) ?? (run ? run.phase[0].toUpperCase() + run.phase.slice(1) : 'Ready'));
  find('run-state').dataset.state = find('run-state').textContent;
  setText(find('run-seed'), run?.seed ?? '—');
  setText(find('elapsed'), duration(run?.elapsedMs ?? 0));
  setText(find('pvp-state'), !run ? '—' : run.pvp.status === 'active' ? 'On' : run.pvp.status === 'off' ? 'Off'
    : 'Grace · ' + run.pvp.remainingSeconds + 's');
  setText(find('run-model'), run ? run.model ?? 'Built-in rules' : '—');
  pause.disabled = busy || awaitingLauncher || !active(run);
  setText(pause, run?.phase === 'paused' ? 'Resume' : 'Pause');
  stop.disabled = busy || awaitingLauncher || !inProgress(run) || run.phase === 'stopping';
  saveExit.disabled = busy || awaitingLauncher || !active(run);
  restart.disabled = busy || awaitingLauncher || !run || ['starting', 'stopping', 'saved'].includes(run.phase);
  restartLauncher.hidden = !state.canRestartLauncher;
  restartLauncher.disabled = Boolean(busy || awaitingLauncher || state.closing || ['starting', 'stopping'].includes(run?.phase));
  find('events').hidden = awaitingLauncher || !run || run.phase === 'starting' || Boolean(run.logError);
  tick.disabled = busy || awaitingLauncher || !active(run);
  tickButton.disabled = tick.disabled;
  if (!tickEdited && document.activeElement !== tick) tick.value = run?.tickRate ?? state.defaults.tickRate;
  renderCameras(run);
  renderProgress(run);
  renderChat(run);
  renderSavedRuns();
  syncSetup();
}

async function refresh() {
  const search = new URLSearchParams();
  if (monitorOpen && active(state?.run)) {
    for (const id of openInventories) {
      if (!cameraFocus || cameraFocus === id) search.append('inventory', id);
    }
  }
  const response = await fetch(search.size ? '/api/state?' + search.toString() : '/api/state');
  if (!response.ok) throw new Error('The dashboard did not respond.');
  const next = await response.json();
  if (restartingLauncher) {
    if (next.launcherId !== restartingLauncher.previous && !next.restoring && !next.closing) {
      window.location.reload();
      return;
    }
    if (!next.launcherError || next.closing) return;
    restartingLauncher = undefined;
  }
  if (awaitingLauncher && next.closing) return;
  if (awaitingLauncher) {
    awaitingLauncher = false;
    alert(null);
  }
  state = next;
  if (!settings) initialize();
  render();
}

async function control(action, body = {}) {
  if (busy || awaitingLauncher) return;
  alert(null);
  busy = action;
  render();
  try {
    const response = await fetch('/api/' + action, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error((await response.json()).error);
    if (action === 'restart-launcher') {
      awaitingLauncher = true;
      restartingLauncher = { previous: state.launcherId, since: performance.now() };
      if (active(state.run)) state.run.phase = 'saved';
      alert('Restarting the launcher. This page will reopen when it is ready.');
      return;
    }
    if (action === 'save-exit') {
      awaitingLauncher = true;
      state.run.phase = 'saved';
      alert('Simulation saved. Start the launcher again to resume.');
      return;
    }
    if (action === 'start' || action === 'restart' || action === 'restore') tabs(true);
    if (action === 'tick') tickEdited = false;
    await refresh();
  } catch (error) {
    alert(error.message);
  } finally {
    busy = null;
    render();
  }
}

setupTab.addEventListener('click', () => tabs(false));
monitorTab.addEventListener('click', () => tabs(true));
find('setup').addEventListener('change', updateChoices);
controller.addEventListener('change', () => {
  settings.controller.provider = controller.value;
  saveSettings();
  syncSetup();
  void loadOpenAIModels();
});
openAIModel.addEventListener('change', () => {
  settings.controller.model = openAIModel.value;
  saveSettings();
  syncSetup();
});
find('retry-models').addEventListener('click', loadOpenAIModels);
seed.addEventListener('input', updateChoices);
grace.addEventListener('input', updateChoices);
find('add-team').addEventListener('click', () => {
  let number = settings.teams.length + 1;
  while (settings.teams.some(team => team.name === 'Team ' + number)) number++;
  const names = new Set(settings.teams.flatMap(team => team.agents.map(agent => agent.name)));
  let agent = names.size + 1;
  while (names.has('Agent ' + agent)) agent++;
  settings.teams.push({ name: 'Team ' + number, agents: [{ name: 'Agent ' + agent, instructions: '' }] });
  saveSettings();
  renderTeams();
  syncSetup();
  find('teams').lastChild.querySelector('input').focus();
});
start.addEventListener('click', () => control('start', settings));
pause.addEventListener('click', () => control(state.run.phase === 'paused' ? 'resume' : 'pause'));
stop.addEventListener('click', () => control('stop'));
saveExit.addEventListener('click', () => control('save-exit'));
savedRun.addEventListener('change', renderSavedRuns);
restore.addEventListener('click', () => control('restore', { id: savedRun.value }));
restart.addEventListener('click', () => control('restart'));
restartLauncher.addEventListener('click', () => {
  const selected = state.savedRuns?.find(run => run.id === savedRun.value && !run.error);
  control('restart-launcher', monitorOpen && !inProgress(state.run) && selected ? { id: selected.id } : {});
});
tick.addEventListener('input', () => { tickEdited = true; });
tick.addEventListener('keydown', event => { if (event.key === 'Enter') tickButton.click(); });
tickButton.addEventListener('click', () => {
  if (tick.reportValidity() && tick.value !== '') control('tick', { rate: tick.valueAsNumber });
});
teamChatFilter.addEventListener('change', () => renderChat(state.run));
find('show-all').addEventListener('click', () => {
  const previous = cameraFocus;
  cameraFocus = null;
  renderCameras(state.run);
  tiles.get(previous)?.name.focus();
});
find('fullscreen').addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await cameraPanel.requestFullscreen();
  } catch (error) { alert(error.message); }
});
document.addEventListener('fullscreenchange', () =>
  setText(find('fullscreen'), document.fullscreenElement ? 'Exit full screen' : 'Full screen'));

async function poll() {
  try {
    if (!busy) await refresh();
  } catch (error) {
    if (!awaitingLauncher) alert(error.message);
  } finally {
    if (restartingLauncher && performance.now() - restartingLauncher.since > 30_000) {
      alert('Still waiting for the launcher. Saved runs are stored on disk.');
    }
    setTimeout(poll, 800);
  }
}
void poll();
