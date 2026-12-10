import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadState, updateState } from "../src/store.js";
import { addRepository, createFeature } from "../src/model.js";

async function withTempDirectory(run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "herdr-feature-state-"));
  try { await run(directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

test("loads empty state and atomically persists feature and repository metadata", async () => {
  await withTempDirectory(async (directory) => {
    assert.deepEqual(await loadState(directory), { version: 1, repositories: [], features: [], worktreeParents: {}, agentStatuses: {} });
    await updateState((state) => createFeature(addRepository(state, "/tmp/repo"), "Feature"), directory);
    const state = await loadState(directory);
    assert.deepEqual(state.repositories, ["/tmp/repo"]);
    assert.equal(state.features[0].name, "Feature");
    assert.match(await readFile(path.join(directory, "feature-workspaces.json"), "utf8"), /"version": 1/);
  });
});

test("serializes concurrent read-modify-write updates", async () => {
  await withTempDirectory(async (directory) => {
    await Promise.all(Array.from({ length: 20 }, (_, index) => updateState(
      (state) => addRepository(state, `/tmp/repo-${index}`), directory,
    )));
    const state = await loadState(directory);
    assert.equal(state.repositories.length, 20);
  });
});

test("rejects corrupt and future-version state instead of overwriting it", async () => {
  await withTempDirectory(async (directory) => {
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, "feature-workspaces.json");
    await writeFile(file, "{");
    await assert.rejects(loadState(directory), /could not read feature workspace state/);
    await writeFile(file, JSON.stringify({ version: 99, repositories: [] }));
    await assert.rejects(loadState(directory), /newer than this plugin/);
  });
});
