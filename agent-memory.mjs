const travelActions = new Set(['explore', 'move']);
const rememberedBlocks = /(?:_ore$|portal|^obsidian$|^lava$|^chest$|^furnace$|^crafting_table$)/;

export function isSearchMiss(action, result) {
  return action.action === 'find' && result.startsWith('No ');
}

function remember(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

function area([x, , z]) {
  return Math.floor(x / 6) + ',' + Math.floor(z / 6);
}

function targetOf(action) {
  if (Number.isFinite(action.x) && Number.isFinite(action.z)) {
    return [action.x, action.y, action.z].filter(Number.isFinite).join(', ');
  }
  if (Number.isFinite(action.direction)) return Math.round(action.direction / 45) * 45 + '°';
  if (Number.isFinite(action.entity)) return 'entity ' + action.entity;
  return typeof action.item === 'string' ? action.item.slice(0, 60) : '';
}

export class AgentMemory {
  constructor(saved) {
    this.landmarks = new Map(saved?.landmarks);
    this.setbacks = new Map(saved?.setbacks);
    this.route = saved?.route ?? [];
  }

  checkpoint() {
    return { landmarks: [...this.landmarks], setbacks: [...this.setbacks], route: this.route };
  }

  observe({ dimension, blocks }) {
    for (const { name, position } of blocks) {
      if (!rememberedBlocks.test(name)) continue;
      remember(this.landmarks, dimension + '/' + name, { name, position, dimension }, 24);
    }
  }

  snapshot(dimension) {
    const relevantFirst = map => [...map.values()].reverse().sort((a, b) =>
      Number(b.dimension === dimension) - Number(a.dimension === dimension));
    return { landmarks: relevantFirst(this.landmarks).slice(0, 12), setbacks: relevantFirst(this.setbacks).slice(0, 8) };
  }

  record(action, before, after, result, success) {
    if (before.dimension !== after.dimension) {
      this.route = [];
      return null;
    }
    if (this.route.at(-1)?.dimension !== before.dimension) this.route = [];

    const travelling = travelActions.has(action.action);
    const target = targetOf(action);
    const label = [action.action.replaceAll('_', ' '), target].filter(Boolean).join(' ');
    const samePlace = Math.hypot(...after.position.map((value, index) => value - before.position[index])) < 1;
    const inventoryChanged = before.inventory !== after.inventory;
    const key = [before.dimension, area(before.position), label].join('/');
    const noResult = isSearchMiss(action, result);
    const stalled = travelling && (samePlace || result === 'Movement stalled.');

    if (travelling && !inventoryChanged) {
      this.route.push({ dimension: before.dimension, area: area(after.position), position: after.position });
      if (this.route.length > 5) this.route.shift();
    } else if (inventoryChanged || (success && !['chat', 'wait', 'find'].includes(action.action))) {
      this.route = [];
    }

    if (!success || noResult || stalled) {
      const attempts = (this.setbacks.get(key)?.attempts ?? 0) + 1;
      const detail = stalled && success ? 'Moved less than one block.' : result;
      remember(this.setbacks, key, { action: label, dimension: before.dimension, position: before.position, attempts, detail }, 20);
      if (result === 'Movement stalled.' || attempts >= 2) {
        this.route = [];
        return 'Stuck on ' + label + '. ' + detail;
      }
    } else {
      this.setbacks.delete(key);
    }

    if (travelling && this.route.length === 5 && new Set(this.route.map(visit => visit.area)).size <= 3) {
      const detail = 'Kept returning to the same area without gaining items.';
      const route = this.route.map(visit => visit.position);
      remember(this.setbacks, key, { action: label, dimension: before.dimension, position: before.position, attempts: 1, detail, route }, 20);
      this.route = [];
      return 'Route loop. ' + detail;
    }
    return null;
  }
}
