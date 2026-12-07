import { setTimeout as delay } from 'node:timers/promises';

const outputs = {
  raw_iron: 'iron_ingot', raw_gold: 'gold_ingot', raw_copper: 'copper_ingot',
  iron_ore: 'iron_ingot', deepslate_iron_ore: 'iron_ingot',
  gold_ore: 'gold_ingot', deepslate_gold_ore: 'gold_ingot',
  copper_ore: 'copper_ingot', deepslate_copper_ore: 'copper_ingot',
  sand: 'glass', red_sand: 'glass', cobblestone: 'stone', stone: 'smooth_stone',
  potato: 'baked_potato', beef: 'cooked_beef', porkchop: 'cooked_porkchop', chicken: 'cooked_chicken',
  mutton: 'cooked_mutton', rabbit: 'cooked_rabbit', cod: 'cooked_cod', salmon: 'cooked_salmon',
  clay_ball: 'brick', netherrack: 'nether_brick', cactus: 'green_dye',
};

export async function smeltBatch(bot, furnace, item, fuel, count, signal) {
  const initial = furnace.outputItem();
  const take = async verb => {
    signal.throwIfAborted();
    const result = await furnace.takeOutput();
    return verb + ' ' + result.count + ' ' + result.name + '.';
  };
  if (!item) {
    if (!initial) throw new Error('The furnace has no finished output.');
    return take('Collected');
  }
  const input = bot.registry.itemsByName[item];
  if (!input) throw new Error('Unknown furnace input ' + item + '.');
  const expected = outputs[item] ?? (/_(log|wood)$/.test(item) ? 'charcoal' : undefined);
  const verifyContents = () => {
    if (furnace.inputItem() && furnace.inputItem().type !== input.id) throw new Error('The furnace contains a different input.');
    const output = furnace.outputItem();
    if (output && expected && output.name !== expected) {
      throw new Error('The furnace contains ' + output.name + '. Use smelt without item to collect that output first.');
    }
    return output;
  };
  verifyContents();
  if (initial && !expected) {
    throw new Error('The furnace already has output. Use smelt without item to collect it before starting this batch.');
  }
  const available = (initial?.count ?? 0) + (furnace.inputItem()?.count ?? 0);
  const needed = count - available;
  if (needed > 0) {
    const shortfall = needed - furnace.count(input.id, null);
    if (shortfall > 0) throw new Error('Need ' + shortfall + ' more ' + item + ' to finish this batch.');
    signal.throwIfAborted();
    await furnace.putInput(input.id, null, needed);
  }
  let progress;
  let lastChange = performance.now();
  for (;;) {
    signal.throwIfAborted();
    if (bot.currentWindow !== furnace) throw new Error('The furnace window closed before the batch finished.');
    const output = verifyContents();
    if (output?.count >= count) return take('Smelted');
    const marker = [furnace.progress, furnace.inputItem()?.count, output?.count].join('/');
    if (marker !== progress) {
      progress = marker;
      lastChange = performance.now();
    } else if (performance.now() - lastChange >= 10_000) {
      throw new Error('The furnace stopped progressing with ' + (output?.count ?? 0) + ' of ' + count + ' ready.');
    }
    if (furnace.inputItem() && !furnace.fuelItem() && !(furnace.fuel > 0)) {
      const fuelItem = furnace.items().find(stack => stack.name === fuel);
      if (!fuelItem) throw new Error('The furnace needs more ' + (fuel || 'fuel') + ' to finish the batch.');
      await furnace.putFuel(fuelItem.type, fuelItem.metadata, 1);
    }
    await delay(250, undefined, { signal });
  }
}
