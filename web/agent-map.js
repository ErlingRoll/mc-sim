const dimensions = new Map([['overworld', 'Overworld'], ['the_nether', 'Nether'], ['the_end', 'End']]);

function dimensionId(name) {
  const id = name?.replace(/^minecraft:/, '');
  return { nether: 'the_nether', end: 'the_end' }[id] ?? id;
}

export function readableDimension(name) {
  return dimensions.get(dimensionId(name)) ?? name ?? '';
}

function drawPositions(canvas, agents, palette) {
  const context = canvas.getContext('2d');
  const { width, height } = canvas;
  context.clearRect(0, 0, width, height);
  if (!agents.length) return '';

  const xs = agents.map(agent => agent.position.x);
  const zs = agents.map(agent => agent.position.z);
  const west = Math.min(...xs), east = Math.max(...xs);
  const north = Math.min(...zs), south = Math.max(...zs);
  const spacing = 48;
  const span = Math.max((east - west) / 7, (south - north) / 1.5);
  const blocks = 2 ** Math.max(4, Math.ceil(Math.log2(span)));
  const pixels = spacing / blocks;
  const originX = width / 2 - (west + east) / 2 * pixels;
  const originZ = height / 2 - (north + south) / 2 * pixels;

  const gridStart = origin => (origin % spacing + spacing) % spacing;
  context.beginPath();
  for (let x = gridStart(originX); x < width; x += spacing) {
    context.moveTo(x, 0);
    context.lineTo(x, height);
  }
  for (let z = gridStart(originZ); z < height; z += spacing) {
    context.moveTo(0, z);
    context.lineTo(width, z);
  }
  context.strokeStyle = '#394a40';
  context.lineWidth = 1;
  context.stroke();

  // A shared marker keeps agents readable when they stand close together.
  const markers = [];
  for (const agent of agents) {
    const x = originX + agent.position.x * pixels;
    const z = originZ + agent.position.z * pixels;
    const near = markers.find(marker => Math.hypot(marker.x - x, marker.z - z) < 25);
    if (near) near.members.push(agent);
    else markers.push({ x, z, members: [agent] });
  }
  context.font = 'bold 14px system-ui';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  for (const { x, z, members } of markers) {
    context.beginPath();
    context.arc(x, z, 11, 0, Math.PI * 2);
    context.fillStyle = '#101813';
    context.fill();
    context.lineWidth = 2.5;
    members.forEach((agent, i) => {
      const slice = Math.PI * 2 / members.length;
      context.beginPath();
      context.arc(x, z, 11, i * slice, (i + 1) * slice);
      context.strokeStyle = palette.getPropertyValue(`--team-${agent.teamIndex}`).trim() || '#f4f5ee';
      context.stroke();
    });
    context.fillStyle = '#f4f5ee';
    context.fillText(members.length > 1 ? '+' + members.length : members[0].number, x, z);
  }
  context.textAlign = 'left';
  context.fillStyle = '#c5d4ca';
  context.fillText('↑ N', 9, 13);
  return blocks + ' blocks / grid square';
}

export function createAgentMap(focusCamera) {
  const canvas = document.getElementById('sim-map-plot');
  const empty = document.getElementById('sim-map-empty');
  const scale = document.getElementById('sim-map-scale');
  const select = document.getElementById('sim-map-dimension');
  const list = document.getElementById('sim-map-agents');
  const palette = getComputedStyle(document.documentElement);
  const entries = new Map();
  let runId;
  let agents = [];

  function render() {
    const visible = agents.filter(agent => agent.dimension === select.value);
    const ids = new Set(visible.map(agent => agent.id));
    for (const [id, entry] of entries) {
      if (ids.has(id)) continue;
      entry.row.remove();
      entries.delete(id);
    }
    for (const agent of visible) {
      let entry = entries.get(agent.id);
      if (!entry) {
        const row = document.createElement('li');
        row.className = 'sim-map-entry';
        row.dataset.team = agent.teamIndex;
        const button = document.createElement('button');
        button.type = 'button';
        button.setAttribute('aria-label', 'Open ' + agent.name + ' camera');
        button.addEventListener('click', () => focusCamera(agent.id));
        const number = document.createElement('span');
        number.className = 'sim-map-number';
        number.textContent = agent.number;
        const name = document.createElement('span');
        name.className = 'sim-map-name';
        name.textContent = agent.name;
        const coords = document.createElement('span');
        coords.className = 'sim-map-coords';
        button.append(number, name, coords);
        row.append(button);
        list.append(row);
        entry = { row, button, coords };
        entries.set(agent.id, entry);
      }
      entry.coords.textContent = `X ${Math.floor(agent.position.x)} · Z ${Math.floor(agent.position.z)}`;
      entry.button.title = `${agent.name} · ${agent.teamName} · ${entry.coords.textContent}`;
    }
    empty.hidden = visible.length > 0;
    canvas.setAttribute('aria-label', `${readableDimension(select.value)} agent positions, north up`);
    scale.textContent = drawPositions(canvas, visible, palette);
  }

  select.addEventListener('change', render);
  return (run, teams) => {
    if (run.id !== runId) {
      runId = run.id;
      entries.clear();
      list.replaceChildren();
      select.replaceChildren(...Array.from(dimensions, ([id, name]) => new Option(name, id)));
    }
    agents = run.agents.flatMap((agent, index) => {
      const dimension = dimensionId(agent.dimension);
      if (!agent.connected || !dimensions.has(dimension) || !Number.isFinite(agent.position?.x) || !Number.isFinite(agent.position?.z)) return [];
      const team = teams.get(agent.team);
      return [{ ...agent, dimension, number: index + 1, teamIndex: team.index, teamName: team.name }];
    });
    for (const option of select.options) {
      const count = agents.filter(agent => agent.dimension === option.value).length;
      const text = `${dimensions.get(option.value)} (${count})`;
      if (option.text !== text) option.text = text;
    }
    render();
  };
}
