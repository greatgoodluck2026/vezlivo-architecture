// Shared safe JSON store: in-memory cache + serialized write queue + atomic file swap
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const stores = new Map();

function buildTempPath(targetPath) {
  const unique = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  return `${targetPath}.${unique}.tmp`;
}

function cleanupStaleTempFiles(dirPath, baseName) {
  try {
    if (!fs.existsSync(dirPath)) return;
    for (const entry of fs.readdirSync(dirPath)) {
      if (entry.startsWith(`${baseName}.`) && entry.endsWith('.tmp')) {
        try {
          fs.unlinkSync(path.join(dirPath, entry));
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  } catch {
    // Ignore directory read errors
  }
}

function atomicWriteSync(targetPath, payload) {
  const tmpPath = buildTempPath(targetPath);
  const serialized = JSON.stringify(payload, null, 2);
  fs.writeFileSync(tmpPath, serialized, 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

function readInitialState(resolvedPath, defaultData) {
  if (!fs.existsSync(resolvedPath)) {
    const initial = structuredClone(defaultData);
    atomicWriteSync(resolvedPath, initial);
    return initial;
  }

  const raw = fs.readFileSync(resolvedPath, 'utf8');
  if (!raw.trim()) {
    const initial = structuredClone(defaultData);
    atomicWriteSync(resolvedPath, initial);
    return initial;
  }

  try {
    return JSON.parse(raw);
  } catch {
    const corruptBackup = `${resolvedPath}.corrupt.${Date.now()}.bak`;
    try {
      fs.copyFileSync(resolvedPath, corruptBackup);
    } catch {
      // Ignore backup failure
    }
    const fallback = structuredClone(defaultData);
    atomicWriteSync(resolvedPath, fallback);
    return fallback;
  }
}

export function createSafeStore(filePath, defaultData) {
  const resolvedPath = path.resolve(filePath);
  if (stores.has(resolvedPath)) {
    return stores.get(resolvedPath);
  }

  const dirPath = path.dirname(resolvedPath);
  const baseName = path.basename(resolvedPath);
  fs.mkdirSync(dirPath, { recursive: true });
  cleanupStaleTempFiles(dirPath, baseName);

  let state = readInitialState(resolvedPath, defaultData);
  let writeChain = Promise.resolve();

  function getState() {
    return state;
  }

  // Mutates state safely and runs disk writes one at a time in order
  function mutate(updaterFn) {
    const result = updaterFn(state);
    const snapshot = structuredClone(state);
    writeChain = writeChain
      .catch(() => {})
      .then(async () => {
        const tmpPath = buildTempPath(resolvedPath);
        const serialized = JSON.stringify(snapshot, null, 2);
        await fs.promises.writeFile(tmpPath, serialized, 'utf8');
        await fs.promises.rename(tmpPath, resolvedPath);
      });
    return { result, flush: () => writeChain };
  }

  const store = {
    filePath: resolvedPath,
    getState,
    mutate,
    flush: () => writeChain,
  };

  stores.set(resolvedPath, store);
  return store;
}