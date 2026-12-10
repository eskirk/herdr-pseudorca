import {
  addRepository, attachWorktree, branchPathName, createFeature, setWorktreeParent,
} from "./model.js";
import { createChildWorktree } from "./commands.js";

export function defaultFeatureBranch(name) {
  const slug = branchPathName(name).toLowerCase().replace(/\.+/g, "-").replace(/^-+|-+$/g, "") || "feature";
  return `feature/${slug}`;
}

export function createFeatureWithWorktrees({
  state, name, branch, parents, worktrees, createWorktree = createChildWorktree,
}) {
  if (!Array.isArray(parents) || parents.length === 0) throw new Error("Select at least one repository.");
  const next = createFeature(state, name);
  if (!next) throw new Error("Enter a feature name.");

  const featureId = next.features.at(-1).id;
  const allWorktrees = [...worktrees];
  const created = [];
  let current = next;
  let failed = null;

  for (const parent of parents) {
    try {
      const worktree = createWorktree({ parent, branch, worktrees: allWorktrees });
      const withParent = setWorktreeParent(current, worktree.path, parent.path, [...allWorktrees, worktree]);
      if (!withParent) throw new Error(`Created the worktree at ${worktree.path}, but could not record its parent link.`);
      current = attachWorktree(addRepository(withParent, parent.repository), featureId, worktree.path);
      allWorktrees.push(worktree);
      created.push({ parent, worktree });
    } catch (error) {
      failed = { parent, error };
      break;
    }
  }

  if (created.length === 0) throw failed.error;
  return {
    state: current,
    feature: current.features.find((item) => item.id === featureId),
    created,
    failed,
  };
}
