import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { flowerHandoffRange } from './flowers.mjs';
import { installFlowerTracking } from './flower-pack.mjs';

const packFormat = 61; // Minecraft Java 1.21.4
const namespace = 'mc_sim';
const teamScore = 'mcsim_team';
const ironGolem = { type: 'minecraft:iron_golem' };
const craftRecipe = recipe => ({
  crafted: { trigger: 'minecraft:recipe_crafted', conditions: { recipe_id: 'minecraft:' + recipe } },
});
const obtainItem = items => ({
  obtained: { trigger: 'minecraft:inventory_changed', conditions: { items: [{ items }] } },
});
const wearItems = slots => ({
  equipped: {
    trigger: 'minecraft:tick',
    conditions: { player: { equipment: Object.fromEntries(Object.entries(slots).map(([slot, item]) =>
      [slot, { items: 'minecraft:' + item }])) } },
  },
});

const individualCriteria = {
  obtain_log: obtainItem('#minecraft:logs'),
  craft_crafting_table: craftRecipe('crafting_table'),
  bread: { ate: { trigger: 'minecraft:consume_item', conditions: { item: { items: 'minecraft:bread' } } } },
  defeat_zombie: {
    killed: { trigger: 'minecraft:player_killed_entity', conditions: { entity: { type: 'minecraft:zombie' } } },
  },
  craft_campfire: craftRecipe('campfire'),
  craft_iron_sword: craftRecipe('iron_sword'),
  die_to_iron_golem: {
    killed: {
      trigger: 'minecraft:entity_killed_player',
      conditions: { entity: ironGolem, killing_blow: { direct_entity: ironGolem } },
    },
  },
  equip_shield: wearItems({ offhand: 'shield' }),
  fill_water_bucket: {
    filled: { trigger: 'minecraft:filled_bucket', conditions: { item: { items: 'minecraft:water_bucket' } } },
  },
  equip_gold_boots: wearItems({ feet: 'golden_boots' }),
  obtain_emerald: obtainItem('minecraft:emerald'),
  equip_iron_armor: wearItems({ head: 'iron_helmet', chest: 'iron_chestplate', legs: 'iron_leggings', feet: 'iron_boots' }),
  obtain_blaze_rod: obtainItem('minecraft:blaze_rod'),
  craft_eye_of_ender: craftRecipe('ender_eye'),
};

export const goalMessage = (runId, goal) => 'mc-sim:' + runId + ':' + goal;
export const serverGoals = new Set([...Object.keys(individualCriteria), 'enemy_kill', 'give_flower']);
const flowerAdvancement = index => 'give_flower_' + (index + 1);

export function resetFlowerAdvancements(teams) {
  return teams.map((_, index) => 'advancement revoke @a only ' + namespace + ':' + flowerAdvancement(index));
}

function onTeam(number) {
  return { condition: 'minecraft:entity_scores', entity: 'this', scores: { [teamScore]: number } };
}

function rivalCriteria(teams, ownIndex, trigger, { item, distance } = {}) {
  return Object.fromEntries(teams.flatMap((_, rivalIndex) => rivalIndex === ownIndex ? [] : [[
    'team_' + (rivalIndex + 1), {
      trigger,
      conditions: {
        ...(item ? { item } : {}),
        player: [onTeam(ownIndex + 1)],
        entity: [
          { condition: 'minecraft:entity_properties', entity: 'this', predicate: { type: 'minecraft:player', distance } },
          onTeam(rivalIndex + 1),
        ],
      },
    },
  ]]));
}

export function goalTeamCommands(teams) {
  return [
    'scoreboard objectives add ' + teamScore + ' dummy',
    ...teams.flatMap((team, index) => team.agents.map(agent =>
      'scoreboard players set ' + agent.username + ' ' + teamScore + ' ' + (index + 1))),
  ];
}

export async function installGoalPack(serverDir, runId, { goals, teams }) {
  const events = goals.filter(goal => serverGoals.has(goal));
  if (!events.length) return;
  const pack = join(serverDir, 'world', 'datapacks', 'mc-sim-goals');
  const data = join(pack, 'data', namespace);
  const advancements = join(data, 'advancement');
  const functions = join(data, 'function');
  await Promise.all([mkdir(advancements, { recursive: true }), mkdir(functions, { recursive: true })]);

  const definitions = events.filter(goal => Object.hasOwn(individualCriteria, goal))
    .map(goal => [goal, goal, individualCriteria[goal]]);
  if (events.includes('enemy_kill')) {
    teams.forEach((_, ownIndex) => {
      const criteria = rivalCriteria(teams, ownIndex, 'minecraft:player_killed_entity');
      definitions.push(['enemy_kill_' + (ownIndex + 1), 'enemy_kill', criteria]);
    });
  }
  if (events.includes('give_flower')) {
    teams.forEach((_, ownIndex) => {
      const criteria = rivalCriteria(teams, ownIndex, 'minecraft:thrown_item_picked_up_by_entity', {
        item: { items: '#mc_sim:flowers', predicates: { 'minecraft:custom_data': '{mc_sim_gift:{active:1b}}' } },
        distance: { absolute: { max: flowerHandoffRange } },
      });
      definitions.push([flowerAdvancement(ownIndex), 'give_flower', criteria]);
    });
  }

  await Promise.all([
    ...(events.includes('give_flower') ? [installFlowerTracking(pack, teamScore)] : []),
    writeFile(join(pack, 'pack.mcmeta'), JSON.stringify({
      pack: { pack_format: packFormat, description: 'Minecraft Control Room goal tracking' },
    })),
    ...events.filter(goal => goal !== 'give_flower').map(goal => writeFile(join(functions, goal + '.mcfunction'),
      'tellraw @s ' + JSON.stringify({ text: goalMessage(runId, goal) }) + '\n')),
    ...definitions.map(([name, goal, criteria]) => {
      const repeatable = goal === 'give_flower';
      const reward = repeatable ? name : goal;
      return Promise.all([
        writeFile(join(advancements, name + '.json'), JSON.stringify({
          criteria, requirements: [Object.keys(criteria)], rewards: { function: namespace + ':' + reward },
        })),
        ...(repeatable ? [writeFile(join(functions, reward + '.mcfunction'), [
          'tellraw @s ' + JSON.stringify({ text: goalMessage(runId, goal) }),
          'advancement revoke @s only ' + namespace + ':' + name,
        ].join('\n') + '\n')] : []),
      ]);
    }),
  ]);
}
