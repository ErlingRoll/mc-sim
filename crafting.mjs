import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

function recipeSlots(recipe, width) {
  const slots = new Map();
  for (const [y, row] of (recipe.inShape ?? []).entries()) {
    for (const [x, ingredient] of row.entries()) {
      if (ingredient.id !== -1) slots.set(1 + x + width * y, ingredient);
    }
  }
  let slot = 1;
  for (const ingredient of recipe.ingredients ?? []) {
    while (slots.has(slot)) slot++;
    slots.set(slot++, ingredient);
  }
  return slots;
}

export async function craftRecipe(bot, recipe, amount, table, signal) {
  let window = bot.inventory;
  let completed = 0;
  let cleanupInventory = false;
  const gridEnd = table ? 9 : 4;
  const checkWindow = () => {
    signal.throwIfAborted();
    if ((bot.currentWindow ?? bot.inventory) !== window) throw new Error('The crafting window closed.');
  };
  const sync = async () => {
    checkWindow();
    await bot._syncWindow(window);
    checkWindow();
  };
  const click = async (slot, button = 0) => {
    checkWindow();
    const clicked = bot.clickWindow(slot, button, 0);
    // Mineflayer waits for the output-slot update on grid clicks. Vanilla can
    // leave the output unchanged, so request a full state packet after the click.
    if (slot <= gridEnd) await Promise.all([clicked, sync()]);
    else await clicked;
    checkWindow();
  };
  const putAway = async () => {
    while (window.selectedItem) {
      const { type, metadata, nbt } = window.selectedItem;
      const slot = window.findItemRange(window.inventoryStart, window.inventoryEnd, type, metadata, true, nbt)?.slot ??
        window.firstEmptySlotRange(window.inventoryStart, window.inventoryEnd);
      if (slot === null) throw new Error('No inventory space for the crafting result.');
      await click(slot);
    }
  };
  const clearGrid = async () => {
    if (window.selectedItem) await putAway();
    for (let slot = 1; slot <= gridEnd; slot++) {
      if (!window.slots[slot]) continue;
      await click(slot);
      await putAway();
    }
  };
  const close = () => {
    if (bot.currentWindow === window || (cleanupInventory && window === bot.inventory && !bot.currentWindow)) {
      bot.closeWindow(window);
    }
    cleanupInventory = false;
  };
  signal.addEventListener('abort', close, { once: true });
  try {
    // Mineflayer defers quickbar clicks for 500 ms after digging. Wait
    // before starting, while the delay can still be canceled by the run.
    const digDelay = 500 - (Date.now() - (bot.lastDigTime ?? 0));
    if (digDelay > 0) await delay(digDelay, undefined, { signal });
    signal.throwIfAborted();
    if (table) {
      const opened = once(bot, 'windowOpen', { signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) });
      [window] = await Promise.all([opened.then(([value]) => value), bot.activateBlock(table)]);
      if (window.type !== 'minecraft:crafting') throw new Error('The opened block is not a crafting table.');
    }
    cleanupInventory = !table;
    await sync();
    await clearGrid();
    const slots = recipeSlots(recipe, table ? 3 : 2);
    const { id, metadata, count } = recipe.result;
    for (; completed < amount; completed++) {
      const before = window.count(id, metadata);
      for (const [slot, ingredient] of slots) {
        const planks = recipe.interchangeablePlanks;
        const source = planks?.includes(ingredient.id) ? window.items().find(item => planks.includes(item.type))
          : window.findInventoryItem(ingredient.id, ingredient.metadata);
        if (!source) throw new Error('Ingredients changed during crafting.');
        const sourceSlot = source.slot;
        await click(sourceSlot);
        await click(slot, 1);
        if (window.selectedItem) await click(sourceSlot);
      }
      const result = window.slots[0];
      if (result?.type !== id || result.count !== count) throw new Error('Minecraft did not produce the expected recipe result.');
      await click(0);
      if (window.selectedItem?.type !== id) throw new Error('Minecraft did not confirm taking the crafting result.');
      await putAway();
      await clearGrid();
      await sync();
      if (window.count(id, metadata) < before + count) throw new Error('Minecraft did not confirm the crafted items in inventory.');
    }
    cleanupInventory = false;
  } catch (error) {
    signal.throwIfAborted();
    if (!completed) throw error;
    throw new Error('Completed ' + completed + ' of ' + amount + ' crafts. ' + error.message, { cause: error });
  } finally {
    signal.removeEventListener('abort', close);
    close();
  }
}
