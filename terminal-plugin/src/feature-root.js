import { randomUUID } from "node:crypto";
import { mkdir, lstat, readFile, readlink, realpath, rename, symlink, unlink, writeFile, open, rmdir } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { featureSlug, normalizePath } from "./model.js";

const MARKER = "herdr-feature-workspaces/v1";
const MANIFEST = ".herdr-feature-workspaces.json";
const CONTEXT = "context.md";

export function defaultFeatureRoot(featuresDirectory, feature) {
  const idSuffix = String(feature.id).slice(-8).replace(/[^a-zA-Z0-9-]/g, "-");
  return path.join(featuresDirectory, `${featureSlug(feature.name)}-${idSuffix || "feature"}`);
}

export function defaultFeaturesDirectory(homeDirectory = os.homedir()) {
  return path.join(homeDirectory, ".herdr", "features");
}

export async function createFeatureRoot({ rootPath, featureId, name, members, featuresDirectory }) {
  const root = checkedRootPath(rootPath, featuresDirectory);
  await ensureBase(featuresDirectory);
  await mkdir(root);
  const links = [];
  const createdLinks = [];
  const createdFiles = [];
  try {
    const normalizedMembers = await Promise.all(members.map(normalizeMember));
    const used = new Set();
    for (const member of normalizedMembers) {
      const alias = makeAlias(member, used);
      const linkPath = path.join(root, alias);
      await symlink(member.path, linkPath, "dir");
      createdLinks.push({ path: linkPath, target: member.path });
      links.push({ name: alias, target: member.path });
    }
    const contextPath = path.join(root, CONTEXT);
    await writeFile(contextPath, contextText(name), { encoding: "utf8", flag: "wx", mode: 0o600 });
    createdFiles.push(contextPath);
    const manifestPath = path.join(root, MANIFEST);
    await writeFile(manifestPath, `${JSON.stringify({ marker: MARKER, featureId, links }, null, 2)}\n`, {
      encoding: "utf8", flag: "wx", mode: 0o600,
    });
    createdFiles.push(manifestPath);
    return { rootPath: root, links };
  } catch (error) {
    for (const link of createdLinks.reverse()) {
      try {
        if (await isExactSymlink(link.path, link.target)) await unlink(link.path);
      } catch {}
    }
    for (const filePath of createdFiles.reverse()) await unlink(filePath).catch(() => {});
    await rmdir(root).catch(() => {});
    throw error;
  }
}

export async function addFeatureRootMember({ rootPath, featureId, member, featuresDirectory }) {
  const root = await checkedExistingRoot(rootPath, featuresDirectory);
  const manifest = await readManifest(root, featureId);
  const normalized = await normalizeMember(member);
  const existing = manifest.links.find((link) => link.target === normalized.path);
  if (existing) {
    const linkPath = path.join(root, existing.name);
    if (await exists(linkPath)) {
      if (!(await isExactSymlink(linkPath, normalized.path))) {
        throw new Error("refusing to replace a feature-root entry that no longer matches its manifest");
      }
      return { changed: false, name: existing.name };
    }
    await symlink(normalized.path, linkPath, "dir");
    return { changed: true, name: existing.name };
  }

  const used = new Set(manifest.links.map((link) => link.name));
  const alias = makeAlias(normalized, used);
  const linkPath = path.join(root, alias);
  if (await exists(linkPath)) throw new Error(`refusing to overwrite existing feature-root entry: ${alias}`);
  await symlink(normalized.path, linkPath, "dir");
  manifest.links.push({ name: alias, target: normalized.path });
  try {
    await writeManifest(root, manifest);
  } catch (error) {
    if (await isExactSymlink(linkPath, normalized.path)) await unlink(linkPath).catch(() => {});
    throw error;
  }
  return { changed: true, name: alias };
}

export async function removeFeatureRootMember({ rootPath, featureId, worktreePath, featuresDirectory }) {
  const root = await checkedExistingRoot(rootPath, featuresDirectory);
  let target = normalizePath(worktreePath);
  try { target = normalizePath(await realpath(target)); } catch {}
  const manifest = await readManifest(root, featureId);
  const removed = manifest.links.filter((link) => link.target === target);
  if (removed.length === 0) return { changed: false };
  if (removed.length > 1) throw new Error("multiple feature-root links claim the same worktree");

  const entry = removed[0];
  const linkPath = path.join(root, entry.name);
  if (await exists(linkPath)) {
    if (!(await isExactSymlink(linkPath, entry.target))) {
      throw new Error("refusing to remove a feature-root entry that no longer matches its manifest");
    }
    await unlink(linkPath);
  }
  manifest.links = manifest.links.filter((link) => link.target !== target);
  await writeManifest(root, manifest);
  return { changed: true, name: entry.name };
}

async function normalizeMember(member) {
  if (!member || typeof member.path !== "string" || !member.path.trim()) throw new Error("invalid worktree member");
  const target = normalizePath(await realpath(member.path));
  const targetInfo = await lstat(target);
  if (!targetInfo.isDirectory()) throw new Error(`worktree path is not a directory: ${target}`);
  return {
    path: target,
    repository: String(member.repository ?? "repository"),
    branch: String(member.branch ?? "detached"),
  };
}

function checkedRootPath(rootPath, featuresDirectory) {
  if (!featuresDirectory) throw new Error("feature directory base is required");
  const base = path.resolve(featuresDirectory);
  const root = path.resolve(rootPath);
  if (path.dirname(root) !== base) throw new Error("feature directory must be a direct child of the configured feature directory");
  if (root === base || root === path.parse(root).root) throw new Error("invalid feature directory path");
  return root;
}

async function checkedExistingRoot(rootPath, featuresDirectory) {
  const root = checkedRootPath(rootPath, featuresDirectory);
  await ensureBase(featuresDirectory);
  const info = await lstat(root);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("feature root must be a real directory");
  const [baseRealPath, rootRealPath] = await Promise.all([realpath(featuresDirectory), realpath(root)]);
  if (path.dirname(rootRealPath) !== baseRealPath) throw new Error("feature directory must be a direct child of the configured feature directory");
  return root;
}

async function ensureBase(featuresDirectory) {
  const base = path.resolve(featuresDirectory);
  await mkdir(base, { recursive: true, mode: 0o700 });
  const info = await lstat(base);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("feature directory base must be a real directory");
}

async function readManifest(root, featureId) {
  const manifestPath = path.join(root, MANIFEST);
  const info = await lstat(manifestPath);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error("feature ownership manifest must be a regular file");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (manifest?.marker !== MARKER || manifest?.featureId !== featureId || !Array.isArray(manifest.links)) {
    throw new Error("feature ownership manifest does not match this group");
  }
  const names = new Set();
  const targets = new Set();
  for (const link of manifest.links) {
    if (!link || typeof link.name !== "string" || path.basename(link.name) !== link.name
      || !link.name || [".", "..", CONTEXT, MANIFEST].includes(link.name) || names.has(link.name)) {
      throw new Error("invalid or duplicate link name in feature ownership manifest");
    }
    if (typeof link.target !== "string" || !path.isAbsolute(link.target) || targets.has(link.target)) {
      throw new Error("invalid or duplicate link target in feature ownership manifest");
    }
    names.add(link.name);
    targets.add(link.target);
  }
  return manifest;
}

async function writeManifest(root, manifest) {
  const target = path.join(root, MANIFEST);
  const temporary = path.join(root, `.manifest-${process.pid}-${randomUUID()}.tmp`);
  try {
    await open(temporary, "wx", 0o600).then(async (handle) => {
      try { await handle.writeFile(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"); }
      finally { await handle.close(); }
    });
    await rename(temporary, target);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

function makeAlias(member, used) {
  const base = featureSlug(`${member.repository}-${member.branch}`) || "worktree";
  let alias = base;
  let suffix = 2;
  while (used.has(alias) || [CONTEXT, MANIFEST].includes(alias)) alias = `${base}-${suffix++}`;
  used.add(alias);
  return alias;
}

async function isExactSymlink(linkPath, target) {
  try {
    const info = await lstat(linkPath);
    if (!info.isSymbolicLink()) return false;
    return normalizePath(await readlink(linkPath)) === normalizePath(target);
  } catch {
    return false;
  }
}

async function exists(filePath) {
  try { await lstat(filePath); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

function contextText(name) {
  return [
    `# ${name}`,
    "",
    "## shared context",
    "",
    "Add research, decisions, and instructions shared by the worktrees in this feature.",
    "",
    "Each repository is available in a sibling directory. Git changes stay in that repository's worktree.",
    "",
  ].join("\n");
}
