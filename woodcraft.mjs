const woodItems = /_(?:log|wood|stem|hyphae|planks)$/;
const mixedWood = /^(?:wooden_(?:axe|hoe|pickaxe|shovel|sword)|stick|crafting_table|shield)$/;

export function woodStock(bot) {
  const stock = new Map();
  for (const stack of bot.inventory.items?.() ?? []) {
    if (woodItems.test(stack.name)) stock.set(stack.name, (stock.get(stack.name) ?? 0) + stack.count);
  }
  return [...stock].map(([name, amount]) => amount + ' ' + name).join(', ');
}

export function plankBatches(bot, requested, amount) {
  const batches = [];
  const counted = new Set();
  let remaining = amount;
  for (const stack of bot.inventory.items?.() ?? []) {
    if (counted.has(stack.type)) continue;
    counted.add(stack.type);
    const species = /^(?:stripped_)?(.+)_(?:log|wood|stem|hyphae|block)$/.exec(stack.name)?.[1];
    if (!species) continue;
    const name = species + '_planks';
    const output = bot.registry.itemsByName[name]?.id;
    if (!Number.isInteger(output) || (requested !== 'planks' && requested !== name)) continue;
    const template = bot.recipesAll(output, null, true).find(recipe =>
      !recipe.requiresTable && !recipe.inShape && recipe.ingredients?.length === 1);
    if (!template) continue;
    const count = Math.min(remaining, bot.inventory.count(stack.type, null));
    if (!count) continue;
    const ingredient = { id: stack.type, metadata: null, count: -1 };
    const recipe = { ...template, ingredients: [ingredient], delta: [ingredient, template.result] };
    batches.push({ name, recipe, count });
    remaining -= count;
    if (remaining === 0) return batches;
  }
  return null;
}

export function mixedPlankRecipe(bot, name, recipes) {
  if (!mixedWood.test(name)) return null;
  const ids = Object.entries(bot.registry.itemsByName).filter(([name]) => name.endsWith('_planks')).map(([, item]) => item.id);
  const recipe = recipes.find(recipe => recipe.delta.some(part => part.count < 0 && ids.includes(part.id)));
  return recipe ? { ...recipe, interchangeablePlanks: ids } : null;
}
