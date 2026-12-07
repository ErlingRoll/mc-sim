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
    this.blockedRoutes = (saved?.blockedRoutes ?? []).slice(-24);
    this.emptyScans = [];
  }

  checkpoint() {
    return { landmarks: [...this.landmarks], setbacks: [...this.setbacks], route: this.route, blockedRoutes: this.blockedRoutes };
  }

  blockedRoute(dimension, origin, target, kind, now = Date.now()) {
    return this.blockedRoutes.some(route => {
      if (now - route.at >= 30_000 || route.dimension !== dimension || route.kind !== kind) return false;
      if (Math.hypot(origin.x - route.origin.x, origin.y - route.origin.y, origin.z - route.origin.z) >= 8) return false;
      const { x, y, z } = route.target;
      if (kind === 'block') return target.x === x && target.y === y && target.z === z;
      const sameHeight = target.y === null || y === null ? target.y === y : Math.abs(target.y - y) <= 2;
      return sameHeight && Math.hypot(target.x - x, target.z - z) <= 3;
    });
  }

  rememberBlockedRoute(dimension, origin, target, kind, now = Date.now()) {
    this.blockedRoutes.push({ dimension, origin, target, kind, at: now });
    if (this.blockedRoutes.length > 24) this.blockedRoutes.shift();
  }

  recentlyVisited(dimension, position) {
    return this.route.some(visit => visit.dimension === dimension &&
      Math.hypot(position.x - visit.position[0], position.y - visit.position[1], position.z - visit.position[2]) < 3);
  }

  recentEmptyScan(dimension, position, resource, range, terrain, now = Date.now()) {
    return this.emptyScans.some(scan => now - scan.at < 12_000 && scan.dimension === dimension &&
      scan.terrain === terrain && scan.position.equals(position) && scan.range >= range &&
      resource.ids.every(id => scan.ids.includes(id)));
  }

  rememberEmptyScan(dimension, position, resource, range, terrain, now = Date.now()) {
    this.emptyScans.push({ dimension, position, resource: resource.name, ids: resource.ids, range, terrain, at: now });
    if (this.emptyScans.length > 12) this.emptyScans.shift();
  }

  observe({ dimension, blocks }) {
    for (const { name, position } of blocks) {
      if (!rememberedBlocks.test(name)) continue;
      remember(this.landmarks, dimension + '/' + name, { name, position, dimension }, 24);
    }
  }

  snapshot(dimension, terrain) {
    const relevantFirst = map => [...map.values()].reverse().sort((a, b) =>
      Number(b.dimension === dimension) - Number(a.dimension === dimension));
    const emptyScans = this.emptyScans.filter(scan => scan.dimension === dimension &&
      (terrain === undefined || scan.terrain === terrain) && Date.now() - scan.at < 12_000);
    return { landmarks: relevantFirst(this.landmarks).slice(0, 12), setbacks: relevantFirst(this.setbacks).slice(0, 8),
      emptyScans: emptyScans.slice(-5).map(({ position, resource, range }) => ({ position: position.toArray(), resource, range })) };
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
