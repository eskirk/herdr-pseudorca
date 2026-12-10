import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, lstatSync, readlinkSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../mods/feature-workspaces/feature_root.py", import.meta.url));

function run(home, args) {
  return spawnSync("python3", [script, ...args], { encoding: "utf8", env: { ...process.env, HOME: home } });
}

test("creates, extends, and safely detaches only manifest-owned symlinks", () => {
  const temp = mkdtempSync(join(tmpdir(), "herdr-feature-root-test-"));
  const home = join(temp, "home");
  const first = join(temp, "repo-a", "worktree");
  const second = join(temp, "repo-b", "worktree");
  const root = join(home, ".herdr", "features", "demo");
  mkdirSync(first, { recursive: true });
  mkdirSync(second, { recursive: true });
  mkdirSync(home, { recursive: true });

  try {
    const created = run(home, ["create", root, "feature-demo", "Cross repo feature", JSON.stringify([
      { path: first, repository: "repo-a", branch: "feat/a" },
    ])]);
    assert.equal(created.status, 0, created.stderr);
    const firstLink = join(root, "repo-a-feat-a");
    assert.equal(readlinkSync(firstLink), first);
    assert.match(readFileSync(join(root, "context.md"), "utf8"), /shared context/);

    const added = run(home, ["add", root, "feature-demo", JSON.stringify({ path: second, repository: "repo-b", branch: "feat/b" })]);
    assert.equal(added.status, 0, added.stderr);
    const secondLink = join(root, "repo-b-feat-b");
    assert.equal(readlinkSync(secondLink), second);

    const detached = run(home, ["remove", root, "feature-demo", second]);
    assert.equal(detached.status, 0, detached.stderr);
    assert.throws(() => lstatSync(secondLink), { code: "ENOENT" });
    assert.equal(readlinkSync(firstLink), first);
    assert.equal(readFileSync(join(root, "context.md"), "utf8").includes("shared context"), true);

    unlinkSync(firstLink);
    const restored = run(home, ["add", root, "feature-demo", JSON.stringify({ path: first, repository: "repo-a", branch: "feat/a" })]);
    assert.equal(restored.status, 0, restored.stderr);
    assert.equal(readlinkSync(firstLink), first);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("refuses to overwrite an existing feature directory", () => {
  const temp = mkdtempSync(join(tmpdir(), "herdr-feature-root-existing-"));
  const home = join(temp, "home");
  const root = join(home, ".herdr", "features", "demo");
  mkdirSync(root, { recursive: true });
  const sentinel = join(root, "keep.txt");
  writeFileSync(sentinel, "leave me");

  try {
    const result = run(home, ["create", root, "feature-demo", "Demo", "[]"]);
    assert.notEqual(result.status, 0);
    assert.equal(readFileSync(sentinel, "utf8"), "leave me");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("refuses to unlink a link whose target no longer matches the manifest", () => {
  const temp = mkdtempSync(join(tmpdir(), "herdr-feature-root-tamper-"));
  const home = join(temp, "home");
  const first = join(temp, "repo-a");
  const other = join(temp, "other");
  const root = join(home, ".herdr", "features", "demo");
  mkdirSync(first, { recursive: true });
  mkdirSync(other, { recursive: true });
  mkdirSync(home, { recursive: true });

  try {
    const created = run(home, ["create", root, "feature-demo", "Demo", JSON.stringify([
      { path: first, repository: "repo-a", branch: "main" },
    ])]);
    assert.equal(created.status, 0, created.stderr);
    const linkPath = join(root, "repo-a-main");
    unlinkSync(linkPath);
    execFileSync("ln", ["-s", other, linkPath]);

    const result = run(home, ["remove", root, "feature-demo", first]);
    assert.notEqual(result.status, 0);
    assert.equal(readlinkSync(linkPath), other);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
