/**
 * conv-vault.js — 세션 보관함의 창구. 훑기·본문 뽑기·찾기는 전부 별도 스레드(conv-vault-worker.js)가 한다 —
 *  세션 파일은 합쳐 수 GB 가 될 수 있고, 데몬의 메인 스레드는 터미널 중계를 맡고 있어 멈추면 안 된다.
 */
'use strict';
const path = require('path');
const runtime = require('./runtime');

const IDLE_MS = 5 * 60 * 1000;
let worker = null; let seq = 0; let idle = null;
const pending = new Map();

function spawn() {
  const { Worker } = require('worker_threads');
  const w = new Worker(path.join(__dirname, 'conv-vault-worker.js'), {
    workerData: {
      dir: path.join(runtime.stateDir(), 'conv', 'vault'),
      claudeRoot: require('./transcript').projectsRoot(),
      codexRoot: path.join(runtime.codexHome(), 'sessions'),
    },
    resourceLimits: { maxOldGenerationSizeMb: 512 },
  });
  w.unref();
  const fail = (e) => {
    if (worker === w) worker = null;
    for (const [id, p] of pending) { pending.delete(id); p.reject(e instanceof Error ? e : new Error('보관함 작업이 중단됐습니다')); }
  };
  w.on('message', (m) => { const p = pending.get(m.id); if (!p) return; pending.delete(m.id); if (m.error) p.reject(new Error(m.error)); else p.resolve(m.result); });
  w.on('error', fail);
  w.on('exit', fail);
  return w;
}

function query(params) {
  if (!worker) worker = spawn();
  clearTimeout(idle);
  idle = setTimeout(() => { if (worker && !pending.size) { worker.terminate().catch(() => {}); worker = null; } }, IDLE_MS);
  if (idle.unref) idle.unref();
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, params });
  });
}

module.exports = { query };
