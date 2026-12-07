import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { flowerHandoffRange } from './flowers.mjs';
import { installFlowerTracking } from './flower-pack.mjs';

const packFormat = 61; // Minecraft Java 1.21.4
const namespace = 'mc_sim';
const teamScore = 'mcsim_team';

export const goalMessage = (runId, goal) => 'mc-sim:' + runId + ':' + goal;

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
  const events = ['bread', 'enemy_kill', 'give_flower'].filter(goal => goals.includes(goal));
  if (!events.length) return;
  const pack = join(serverDir, 'world', 'datapacks', 'mc-sim-goals');
  const data = join(pack, 'data', namespace);
  const advancements = join(data, 'advancement');
  const functions = join(data, 'function');
  await Promise.all([mkdir(advancements, { recursive: true }), mkdir(functions, { recursive: true })]);

  const definitions = [];
  if (events.includes('bread')) {
    definitions.push(['bread', 'bread', {
      ate: { trigger: 'minecraft:consume_item', conditions: { item: { items: 'minecraft:bread' } } },
    }]);
  }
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
      definitions.push(['give_flower_' + (ownIndex + 1), 'give_flower', criteria]);
    });
  }

  await Promise.all([
    ...(events.includes('give_flower') ? [installFlowerTracking(pack, teamScore)] : []),
    writeFile(join(pack, 'pack.mcmeta'), JSON.stringify({
      pack: { pack_format: packFormat, description: 'Minecraft Control Room goal tracking' },
    })),
    ...events.map(goal => writeFile(join(functions, goal + '.mcfunction'),
      'tellraw @s ' + JSON.stringify({ text: goalMessage(runId, goal) }) + '\n')),
    ...definitions.map(([name, reward, criteria]) => writeFile(join(advancements, name + '.json'), JSON.stringify({
      criteria, requirements: [Object.keys(criteria)], rewards: { function: namespace + ':' + reward },
    }))),
  ]);
}
