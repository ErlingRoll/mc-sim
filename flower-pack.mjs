import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { flowerHandoffTicks, flowers } from './flowers.mjs';

const itemData = 'Item.components."minecraft:custom_data"';
const mark = 'mc_sim_gift';
const taggedFlower = '#mc_sim:flowers[minecraft:custom_data~{mc_sim_gift:{active:1b}}]';
const storage = 'mc_sim:flowers';
const slots = Array.from({ length: 36 }, (_, index) => [index, index < 9 ? 'hotbar.' + index : 'inventory.' + (index - 9)]);
slots.push([-106, 'weapon.offhand']);

export async function installFlowerTracking(pack, teamScore) {
  const functions = {
    flower_tick: [
      ...['overworld', 'the_nether', 'the_end'].map(dimension =>
        'execute in minecraft:' + dimension + ' run function mc_sim:flower_world'),
      ...['hotbar.*', 'inventory.*', 'weapon.offhand'].map(slot =>
        'execute as @a if items entity @s ' + slot + ' ' + taggedFlower + ' run function mc_sim:flower_clean_inventory'),
    ],
    flower_world: [
      'execute as @e[type=minecraft:item,distance=0..,tag=!mcsim_flower_seen] if data entity @s Thrower if items entity @s contents #mc_sim:flowers run function mc_sim:flower_mark',
      'execute as @e[type=minecraft:item,distance=0..,tag=mcsim_flower_active] run function mc_sim:flower_age',
    ],
    flower_mark: [
      'tag @s add mcsim_flower_seen',
      'execute unless function mc_sim:flower_has_giver run return 0',
      'execute store result score $flower_age ' + teamScore + ' run data get entity @s Age',
      'execute unless score $flower_age ' + teamScore + ' matches 0..' + (flowerHandoffTicks - 1) + ' run return 0',
      'data modify entity @s ' + itemData + '.' + mark + ' set value {active:1b}',
      'data modify entity @s ' + itemData + '.' + mark + '.id set from entity @s UUID',
      'tag @s add mcsim_flower_active',
    ],
    flower_has_giver: [
      'execute at @s on origin if score @s ' + teamScore + ' matches 1.. run return 1',
      'return 0',
    ],
    flower_age: [
      'execute store result score $flower_age ' + teamScore + ' run data get entity @s Age',
      'execute unless score $flower_age ' + teamScore + ' matches ' + flowerHandoffTicks + '.. run return 0',
      'data remove entity @s ' + itemData + '.' + mark,
      'execute store result score $flower_keys ' + teamScore + ' run data get entity @s ' + itemData,
      'execute if score $flower_keys ' + teamScore + ' matches 0 run data remove entity @s ' + itemData,
      'tag @s remove mcsim_flower_active',
    ],
    flower_clean_inventory: slots.map(([index, slot]) =>
      'execute if items entity @s ' + slot + ' ' + taggedFlower + ' run function mc_sim:flower_clean_slot {index:' + index + ',slot:"' + slot + '"}'),
    flower_clean_slot: [
      '$data modify storage ' + storage + ' args set value {slot:"$(slot)"}',
      '$data modify storage ' + storage + ' args.custom set from entity @s Inventory[{Slot:$(index)b}].components."minecraft:custom_data"',
      'data remove storage ' + storage + ' args.custom.' + mark,
      'execute store result score $flower_keys ' + teamScore + ' run data get storage ' + storage + ' args.custom',
      '$execute if score $flower_keys ' + teamScore + ' matches 0 run item modify entity @s $(slot) {function:"minecraft:set_components",components:{"!minecraft:custom_data":{}}}',
      'execute if score $flower_keys ' + teamScore + ' matches 1.. run function mc_sim:flower_restore_custom with storage ' + storage + ' args',
      'data remove storage ' + storage + ' args',
    ],
    flower_restore_custom: [
      '$item modify entity @s $(slot) {function:"minecraft:set_components",components:{"minecraft:custom_data":$(custom)}}',
    ],
  };
  const files = {
    'data/minecraft/tags/function/tick.json': JSON.stringify({ values: ['mc_sim:flower_tick'] }),
    'data/mc_sim/tags/item/flowers.json': JSON.stringify({ values: flowers.map(flower => 'minecraft:' + flower) }),
    ...Object.fromEntries(Object.entries(functions).map(([name, lines]) => ['data/mc_sim/function/' + name + '.mcfunction', lines.join('\n') + '\n'])),
  };
  await Promise.all(Object.entries(files).map(async ([name, contents]) => {
    const file = join(pack, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, contents);
  }));
}
