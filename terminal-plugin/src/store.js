import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, rename, stat, unlink, lstat } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { normalizeState, STATE_VERSION } from "./model.js";

const STATE_FILE = "feature-workspaces.json";
const LOCK_FILE = "feature-workspaces.lock";
const LOCK_TIMEOUT_MS = 5000;
const STALE_LOCK_MS = 60_000;

export function pluginStateDirectory(env = process.env) {
  return env.HERDR_PLUGIN_STATE_DIR
    || path.join(os.homedir(), ".local", "state", "herdr-feature-workspaces");
}

export async function loadState(stateDirectory = pluginStateDirectory()) {
  const filePath = path.join(stateDirectory, STATE_FILE);
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  try {
    const fileInfo = await lstat(filePath);
    if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) throw new Error("plugin state file must be a regular file");
    const value = JSON.parse(await readFile(filePath, "utf8"));
    if (Number(value.version ?? 0) > STATE_VERSION) throw new Error(`state version ${value.version} is newer than this plugin`);
    return normalizeState(value);
  } catch (error) {
    if (error.code === "ENOENT") return normalizeState(null);
    throw new Error(`could not read feature workspace state: ${error.message}`);
  }
}

export async function updateState(transform, stateDirectory = pluginStateDirectory()) {
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  return withLock(stateDirectory, async () => {
    const current = await loadState(stateDirectory);
    const transformed = await transform(current);
    if (transformed === current) return current;
    const next = normalizeState(transformed);
    await writeState(next, stateDirectory);
    return next;
  });
}

async function writeState(state, stateDirectory) {
  const filePath = path.join(stateDirectory, STATE_FILE);
  try {
    const current = await lstat(filePath);
    if (current.isSymbolicLink() || !current.isFile()) throw new Error("plugin state file must be a regular file");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const temporaryPath = path.join(stateDirectory, `.${STATE_FILE}.${process.pid}.${randomBytes(5).toString("hex")}.tmp`);
  const handle = await open(temporaryPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temporaryPath, filePath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

async function withLock(stateDirectory, operation) {
  const lockPath = path.join(stateDirectory, LOCK_FILE);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let lockHandle;
  while (!lockHandle) {
    try {
      lockHandle = await open(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      await lockHandle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }), "utf8");
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      await removeStaleLock(lockPath);
      if (Date.now() >= deadline) throw new Error("timed out waiting for the feature workspace state lock");
      await delay(40);
    }
  }

  try {
    return await operation();
  } finally {
    await lockHandle.close().catch(() => {});
    await unlink(lockPath).catch(() => {});
  }
}

async function removeStaleLock(lockPath) {
  try {
    const [contents, fileInfo] = await Promise.all([readFile(lockPath, "utf8"), stat(lockPath)]);
    if (Date.now() - fileInfo.mtimeMs < STALE_LOCK_MS) return;
    let pid;
    try { pid = Number(JSON.parse(contents).pid); } catch { return; }
    if (!Number.isInteger(pid) || pid < 1 || processIsAlive(pid)) return;
    await unlink(lockPath);
  } catch (error) {
    if (error.code !== "ENOENT") return;
  }
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
