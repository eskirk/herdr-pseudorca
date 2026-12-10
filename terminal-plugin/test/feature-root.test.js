import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readlink, lstat, realpath, symlink, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  addFeatureRootMember, createFeatureRoot, defaultFeatureRoot,
  removeFeatureRootMember,
} from "../src/feature-root.js";

async function withTempDirectory(run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "herdr-feature-root-"));
  try { await run(directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

async function makeWorktree(directory, name) {
  const worktree = path.join(directory, name);
  await mkdir(worktree);
  return worktree;
}

test("creates a feature root with a context file and exact symlink ownership manifest", async () => {
  await withTempDirectory(async (directory) => {
    const featuresDirectory = path.join(directory, "features");
    const first = await makeWorktree(directory, "repo-a");
    const second = await makeWorktree(directory, "repo-b");
    const rootPath = path.join(featuresDirectory, "feature-one");
    const result = await createFeatureRoot({
      rootPath, featuresDirectory, featureId: "feature-one", name: "Feature One",
      members: [
        { path: first, repository: "repo", branch: "main" },
        { path: second, repository: "repo", branch: "main" },
      ],
    });
    assert.equal(result.links.length, 2);
    assert.notEqual(result.links[0].name, result.links[1].name);
    const canonicalFirst = await realpath(first);
    const canonicalSecond = await realpath(second);
    assert.equal(await readlink(path.join(rootPath, result.links[0].name)), canonicalFirst);
    assert.match(await readFile(path.join(rootPath, "context.md"), "utf8"), /Feature One/);
    const manifest = JSON.parse(await readFile(path.join(rootPath, ".herdr-feature-workspaces.json"), "utf8"));
    assert.equal(manifest.marker, "herdr-feature-workspaces/v1");
    assert.deepEqual(manifest.links.map((link) => link.target), [canonicalFirst, canonicalSecond]);
  });
});

test("refuses to overwrite existing roots and paths outside the managed feature directory", async () => {
  await withTempDirectory(async (directory) => {
    const featuresDirectory = path.join(directory, "features");
    await mkdir(featuresDirectory, { recursive: true });
    const rootPath = path.join(featuresDirectory, "existing");
    await mkdir(rootPath);
    await assert.rejects(createFeatureRoot({ rootPath, featuresDirectory, featureId: "f", name: "x", members: [] }), /EEXIST/);
    await assert.rejects(createFeatureRoot({ rootPath: path.join(directory, "outside"), featuresDirectory, featureId: "f", name: "x", members: [] }), /direct child/);
  });
});

test("adds and detaches only manifest-owned symlinks, leaving directories and targets intact", async () => {
  await withTempDirectory(async (directory) => {
    const featuresDirectory = path.join(directory, "features");
    const first = await makeWorktree(directory, "repo-a");
    const second = await makeWorktree(directory, "repo-b");
    const rootPath = path.join(featuresDirectory, "feature-one");
    await createFeatureRoot({ rootPath, featuresDirectory, featureId: "f", name: "Feature", members: [{ path: first, repository: "a", branch: "one" }] });
    const added = await addFeatureRootMember({ rootPath, featuresDirectory, featureId: "f", member: { path: second, repository: "b", branch: "two" } });
    assert.equal(added.changed, true);
    assert.equal((await addFeatureRootMember({ rootPath, featuresDirectory, featureId: "f", member: { path: second, repository: "b", branch: "two" } })).changed, false);
    assert.deepEqual(await removeFeatureRootMember({ rootPath, featuresDirectory, featureId: "f", worktreePath: first }), { changed: true, name: "a-one" });
    await assert.rejects(lstat(path.join(rootPath, "a-one")), { code: "ENOENT" });
    await lstat(second);
    await lstat(rootPath);
    const manifest = JSON.parse(await readFile(path.join(rootPath, ".herdr-feature-workspaces.json"), "utf8"));
    assert.deepEqual(manifest.links.map((link) => link.target), [await realpath(second)]);
  });
});

test("refuses to follow a feature-root symlink outside the managed feature directory", async () => {
  await withTempDirectory(async (directory) => {
    const featuresDirectory = path.join(directory, "features");
    const externalDirectory = path.join(directory, "external-features");
    const externalRoot = path.join(externalDirectory, "feature-one");
    await createFeatureRoot({ rootPath: externalRoot, featuresDirectory: externalDirectory, featureId: "f", name: "Feature", members: [] });
    await mkdir(featuresDirectory, { recursive: true });
    const linkedRoot = path.join(featuresDirectory, "feature-one");
    await symlink(externalRoot, linkedRoot, "dir");
    await assert.rejects(addFeatureRootMember({
      rootPath: linkedRoot,
      featuresDirectory,
      featureId: "f",
      member: { path: externalDirectory, repository: "external", branch: "main" },
    }), /real directory/);
    await lstat(path.join(externalRoot, ".herdr-feature-workspaces.json"));
  });
});

test("refuses to unlink an entry whose target no longer matches its manifest", async () => {
  await withTempDirectory(async (directory) => {
    const featuresDirectory = path.join(directory, "features");
    const first = await makeWorktree(directory, "repo-a");
    const other = await makeWorktree(directory, "other");
    const rootPath = path.join(featuresDirectory, "feature-one");
    const created = await createFeatureRoot({ rootPath, featuresDirectory, featureId: "f", name: "Feature", members: [{ path: first, repository: "a", branch: "one" }] });
    const entryPath = path.join(rootPath, created.links[0].name);
    await rm(entryPath);
    await symlink(other, entryPath, "dir");
    await assert.rejects(removeFeatureRootMember({ rootPath, featuresDirectory, featureId: "f", worktreePath: first }), /no longer matches/);
    assert.equal(await readlink(entryPath), other);
    await lstat(first);
  });
});

test("builds stable feature root names from a feature id and title", () => {
  assert.equal(defaultFeatureRoot("/tmp/features", { id: "feature-12345678", name: "Journey Create Redesign" }), "/tmp/features/journey-create-redesign-12345678");
});
