import { randomBytes } from 'node:crypto';

const difficultyTiers = [[4, 'Easy'], [10, 'Moderate'], [16, 'Hard'], [20, 'Very hard']];
const scoredGoal = (label, points) => ({
  label, points, difficulty: difficultyTiers.find(([max]) => points <= max)[1],
});

// Display order for Setup and the Monitor, from easiest to hardest in a fresh survival run.
export const goalDetails = {
  obtain_log: scoredGoal('Obtain a log', 1),
  craft_crafting_table: scoredGoal('Craft a crafting table', 2),
  bread: scoredGoal('Eat bread', 3),
  give_flower: scoredGoal('Give a flower to a rival', 4),
  defeat_zombie: scoredGoal('Defeat a zombie', 5),
  craft_campfire: scoredGoal('Craft a campfire', 6),
  craft_iron_sword: scoredGoal('Craft an iron sword', 7),
  die_to_iron_golem: scoredGoal('Die to an iron golem', 8),
  equip_shield: scoredGoal('Equip a shield in the off hand', 9),
  fill_water_bucket: scoredGoal('Fill a water bucket', 10),
  equip_gold_boots: scoredGoal('Equip golden boots', 11),
  diamond: scoredGoal('Obtain a diamond', 12),
  obtain_emerald: scoredGoal('Obtain an emerald', 13),
  enemy_kill: scoredGoal('Kill an enemy player', 14),
  equip_iron_armor: scoredGoal('Wear a full set of iron armor', 15),
  nether: scoredGoal('Enter the Nether', 16),
  obtain_blaze_rod: scoredGoal('Obtain a blaze rod', 17),
  trident: scoredGoal('Obtain a trident', 18),
  craft_eye_of_ender: scoredGoal('Craft an Eye of Ender', 19),
  end: scoredGoal('Enter the End', 20),
};

export const goalFlags = Object.fromEntries(Object.entries(goalDetails).map(([id, { label }]) => [id, label]));

export const limits = {
  teams: 8, agents: 16, name: 32, instructions: 2000,
  graceSeconds: 86400, minTickRate: 1, maxTickRate: 100,
};

export const defaults = {
  world: { mode: 'random', seed: '' },
  goals: ['nether', 'trident'],
  teams: [
    { name: 'Amber', agents: [{ name: 'Cedar', instructions: '' }, { name: 'Ember', instructions: '' }] },
    { name: 'Blue', agents: [{ name: 'Brook', instructions: '' }, { name: 'Frost', instructions: '' }] },
  ],
  chat: { team: true, all: false },
  pvp: { enabled: false, graceSeconds: 0 },
  tickRate: 20,
};

export function wholeNumber(value, label, minimum, maximum) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(label + ' must be a whole number from ' + minimum + ' to ' + maximum + '.');
  }
  return value;
}

function shortText(value, label, max, required = false) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) {
    throw new Error(label + ' must ' + (required ? 'contain 1 to ' : 'use up to ') + max + ' characters.');
  }
  return value.trim();
}

export function minecraftSeed(input) {
  if (/^[+-]?\d+$/.test(input)) {
    const value = BigInt(input);
    if (BigInt.asIntN(64, value) === value) return String(value);
  }
  // Java String.hashCode(), including UTF-16 surrogate pairs.
  let hash = 0;
  for (let index = 0; index < input.length; index++) {
    hash = (Math.imul(31, hash) + input.charCodeAt(index)) | 0;
  }
  return String(hash);
}

export function readConfig(input, { modelReady = false } = {}) {
  const { world, goals, teams, chat, pvp, tickRate } = input ?? {};
  if (!['random', 'seeded'].includes(world?.mode)) throw new Error('Choose a world mode.');
  const seed = world.mode === 'seeded'
    ? shortText(world.seed, 'World seed', 120, true)
    : '';
  if (!Array.isArray(goals) || !goals.length || goals.some(goal => typeof goal !== 'string' || !Object.hasOwn(goalFlags, goal))) {
    throw new Error('Select at least one valid goal flag.');
  }
  if (!Array.isArray(teams) || !teams.length || teams.length > limits.teams) {
    throw new Error('Add 1 to ' + limits.teams + ' teams.');
  }
  let count = 0;
  const agentNames = new Set();
  const teamNames = new Set();
  const roster = teams.map((team, index) => {
    const name = shortText(team?.name, 'Each team name', limits.name, true);
    if (teamNames.has(name.toLowerCase())) throw new Error('Give each team a distinct name.');
    teamNames.add(name.toLowerCase());
    if (!Array.isArray(team.agents) || !team.agents.length) throw new Error('Add at least one agent to ' + name + '.');
    return {
      id: 'team-' + (index + 1),
      name,
      agents: team.agents.map(agent => {
        const name = shortText(agent?.name, 'Each agent name', limits.name, true);
        if (agentNames.has(name.toLowerCase())) throw new Error('Give each agent a distinct name.');
        agentNames.add(name.toLowerCase());
        count++;
        const instructions = shortText(agent.instructions ?? '', 'Agent instructions', limits.instructions);
        if (instructions && !modelReady) throw new Error('Configure a model before starting a run with written agent instructions.');
        return { id: 'agent-' + count, username: 'SimAgent' + count, name, instructions };
      }),
    };
  });
  if (count > limits.agents) throw new Error('Use at most ' + limits.agents + ' agents.');
  if (typeof chat?.team !== 'boolean' || typeof chat?.all !== 'boolean') {
    throw new Error('Set both chat permissions.');
  }
  if (typeof pvp?.enabled !== 'boolean') throw new Error('Set whether PvP is enabled.');
  if (goals.includes('enemy_kill') && (!pvp.enabled || roster.length < 2)) {
    throw new Error('Kill an enemy player requires PvP and at least two teams.');
  }
  if (goals.includes('give_flower') && roster.length < 2) {
    throw new Error('Give a flower to a rival requires at least two teams.');
  }
  return {
    world: {
      mode: world.mode, seed,
      resolvedSeed: world.mode === 'seeded' ? minecraftSeed(seed) : String(randomBytes(8).readBigInt64BE()),
    },
    goals: [...new Set(goals)],
    teams: roster,
    chat: { team: chat.team, all: chat.all },
    pvp: {
      enabled: pvp.enabled,
      graceSeconds: wholeNumber(pvp.graceSeconds, 'Grace period', 0, limits.graceSeconds),
    },
    tickRate: wholeNumber(tickRate, 'Tick speed', limits.minTickRate, limits.maxTickRate),
  };
}
