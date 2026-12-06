const offsets = [0, 45, -45, 90, -90, 135, -135, 180];
const cellSize = 8;
const historyLimit = 80;

export function createExplorer(initialHeading = Math.random() * 360, saved) {
  const recent = new Map(saved?.recent);
  let heading = saved?.heading ?? initialHeading;
  let step = saved?.step ?? 0;
  const key = (dimension, x, z) => dimension + '/' + Math.floor(x / cellSize) + '/' + Math.floor(z / cellSize);
  const remember = (id, strength) => {
    recent.delete(id);
    recent.set(id, { step, strength });
    if (recent.size > historyLimit) recent.delete(recent.keys().next().value);
  };

  const explore = ({ x, z }, dimension, direction, short = false) => {
    const directed = Number.isFinite(direction);
    const preferred = directed ? direction % 360 : heading;
    const distances = directed ? (short ? [15, 9] : [30, 15, 9]) : (short ? [9] : [16, 9]);
    step++;
    const origin = key(dimension, x, z);
    remember(origin, 2);
    let best;
    for (const [rank, distance] of distances.entries()) {
      for (const offset of offsets) {
        const bearing = preferred + offset;
        const radians = bearing * Math.PI / 180;
        const targetX = Math.floor(x + Math.cos(radians) * distance);
        const targetZ = Math.floor(z + Math.sin(radians) * distance);
        const cell = key(dimension, targetX, targetZ);
        if (cell === origin) continue;
        const previous = recent.get(cell);
        const revisit = previous ? previous.strength * Math.max(1, 25 - (step - previous.step)) : 0;
        const score = revisit + Math.abs(offset) / 30 + rank;
        if (!best || score < best.score) best = { x: targetX, z: targetZ, cell, bearing, score };
      }
    }
    // Remember the destination before walking, including routes that pathfinding cannot reach.
    remember(best.cell, 1);
    heading = best.bearing;
    return { x: best.x, z: best.z };
  };
  explore.checkpoint = () => ({ heading, step, recent: [...recent] });
  return explore;
}
