import THREE from 'three';
import { io } from 'socket.io-client';
import { Vec3 } from 'vec3';
import { WorldRenderer } from 'prismarine-viewer/viewer/lib/worldrenderer.js';
import { Entities } from 'prismarine-viewer/viewer/lib/entities.js';

// Prismarine's entity model code looks up THREE globally.
globalThis.THREE = THREE;
// Advance the same tween group that Prismarine's CommonJS entity renderer uses.
const TWEEN = require('@tweenjs/tween.js');

const notice = document.getElementById('camera-error');

function makeNameplate(name, color, height) {
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  const font = '600 36px sans-serif';
  context.font = font;
  canvas.width = Math.ceil(context.measureText(name).width) + 24;
  canvas.height = 52;
  context.fillStyle = 'rgba(21, 25, 23, 0.9)';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.font = font;
  context.textBaseline = 'middle';
  context.fillStyle = color;
  context.fillText(name, 12, canvas.height / 2);

  const material = new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(canvas), depthWrite: false });
  const sprite = new THREE.Sprite(material);
  sprite.scale.set(0.32 * canvas.width / canvas.height, 0.32, 1);
  sprite.position.y = height + 0.55;
  return sprite;
}

function startCamera() {
  const renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.25));
  document.body.appendChild(renderer.domElement);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('lightblue');
  scene.fog = new THREE.Fog(scene.background, 55, 107);
  scene.add(new THREE.AmbientLight(0xcccccc));
  const sun = new THREE.DirectionalLight(0xffffff, 0.5);
  sun.position.set(1, 1, 0.5);
  scene.add(sun);
  const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 160);
  camera.rotation.order = 'ZYX';
  const world = new WorldRenderer(scene, 1);
  const entities = new Entities(scene);
  const nameplates = new Map();
  const teamStyle = getComputedStyle(document.documentElement);
  const removeNameplate = id => {
    const sprite = nameplates.get(id);
    if (!sprite) return;
    sprite.parent.remove(sprite);
    sprite.material.map.dispose();
    sprite.material.dispose();
    nameplates.delete(id);
  };
  const socket = io({
    path: location.pathname + 'socket.io',
    transports: ['websocket', 'polling'], tryAllTransports: true,
  });

  let target;
  let previousFrame;
  let visible = true;

  const resize = () => {
    const { clientWidth: width, clientHeight: height } = document.documentElement;
    if (!width || !height) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  };
  const observer = new ResizeObserver(resize);
  observer.observe(document.documentElement);
  resize();

  // The observer also covers iframe clipping and scrolling in the parent dashboard.
  const viewport = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; });
  viewport.observe(renderer.domElement);

  socket.on('connect', () => { notice.hidden = true; });
  socket.on('connect_error', () => {
    notice.textContent = 'Camera disconnected. Trying to reconnect…';
    notice.hidden = false;
  });
  socket.on('version', version => {
    for (const coords of Object.keys(world.loadedChunks)) {
      const [x, z] = coords.split(',').map(Number);
      world.removeColumn(x, z);
    }
    world.setVersion(version);
    for (const id of nameplates.keys()) removeNameplate(id);
    entities.clear();
    target = undefined;
  });
  socket.on('loadChunk', ({ x, z, chunk }) => world.addColumn(x, z, chunk));
  socket.on('unloadChunk', ({ x, z }) => world.removeColumn(x, z));
  socket.on('blockUpdate', ({ pos, stateId }) => world.setBlockStateId(new Vec3(pos.x, pos.y, pos.z), stateId));
  socket.on('entity', ({ username, displayName, teamIndex, ...entity }) => {
    if (entity.delete) removeNameplate(entity.id);
    // Omitting the username suppresses Prismarine's default label.
    entities.update(entity);
    if (username && !nameplates.has(entity.id)) {
      const color = teamStyle.getPropertyValue(`--team-${teamIndex}`).trim();
      const sprite = makeNameplate(displayName ?? username, color || '#f4f5ee', entity.height);
      entities.entities[entity.id].add(sprite);
      nameplates.set(entity.id, sprite);
    }
  });
  socket.on('pose', ({ x, y, z, yaw, pitch }) => {
    const position = new THREE.Vector3(x, y + 1.6, z);
    if (!target || position.distanceToSquared(camera.position) > 16 * 16) {
      camera.position.copy(position);
      camera.rotation.set(pitch, yaw, 0);
    }
    target = { position, yaw, pitch };
  });

  let frameId;
  function frame(now) {
    frameId = requestAnimationFrame(frame);
    if (!target || !visible || document.hidden) {
      previousFrame = undefined;
      return;
    }
    const elapsed = previousFrame === undefined ? 50 : Math.min(80, now - previousFrame);
    previousFrame = now;
    const blend = 1 - Math.exp(-elapsed / 55);
    const turn = target.yaw - camera.rotation.y;
    camera.position.lerp(target.position, blend);
    camera.rotation.y += Math.atan2(Math.sin(turn), Math.cos(turn)) * blend;
    camera.rotation.x += (target.pitch - camera.rotation.x) * blend;
    TWEEN.update(now);
    renderer.render(scene, camera);
  }
  frameId = requestAnimationFrame(frame);

  window.addEventListener('pagehide', event => {
    if (event.persisted) return;
    cancelAnimationFrame(frameId);
    socket.disconnect();
    observer.disconnect();
    viewport.disconnect();
    for (const id of nameplates.keys()) removeNameplate(id);
    for (const worker of world.workers) worker.terminate();
    renderer.dispose();
  });
}

try {
  startCamera();
} catch (error) {
  notice.hidden = false;
  console.error(error);
}
