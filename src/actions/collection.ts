import type { SkillsRootSelection } from "../onboarding.js";
import type { Skill } from "../state/types.js";
import { withSkillsLock, type ApprovedSkillsRoot } from "./boundary.js";
import { applyPreparedChange, discardPreparedChange, prepareAdd, type PreparedSkillChange } from "./skillsCli.js";
import { prepareUpdates } from "./update.js";

export interface PreparedCollectionChange {
  root: ApprovedSkillsRoot;
  change: PreparedSkillChange;
}

export interface CollectionPreparationResult {
  prepared: PreparedCollectionChange[];
  failed: Array<{ path: string; reason: string }>;
}

export interface CollectionApplyResult {
  path: string;
  status: "applied" | "failed" | "uncertain";
  reason?: string;
}

export interface SkillUpdateResult {
  name: string;
  status: "updated" | "current" | "failed" | "uncertain";
  reason?: string;
}

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

function approvedSelection(root: SkillsRootSelection): ApprovedSkillsRoot {
  if (root.identity === null) throw new Error("Selected skills directory is unavailable; select and approve it before changing skills.");
  return root;
}

/** Selected roots already carry canonical paths; never turn a missing selection into write approval. */
export async function prepareCollectionAdd(roots: readonly SkillsRootSelection[], source: string): Promise<CollectionPreparationResult> {
  const prepared: PreparedCollectionChange[] = [];
  const failed: CollectionPreparationResult["failed"] = [];
  const seen = new Set<string>();
  for (const selection of roots) {
    if (seen.has(selection.path)) continue;
    seen.add(selection.path);
    try {
      const root = approvedSelection(selection);
      prepared.push({ root, change: await prepareAdd(root, source) });
    } catch (error) {
      failed.push({ path: selection.path, reason: errorMessage(error) });
    }
  }
  return { prepared, failed };
}

async function applyCollectionChange(
  root: ApprovedSkillsRoot,
  change: PreparedSkillChange,
  shouldApply?: () => boolean,
): Promise<CollectionApplyResult> {
  let applying = false;
  let result: CollectionApplyResult;
  try {
    if (root.path !== change.skillsDir) throw new Error("Prepared change does not match its selected skills directory.");
    await withSkillsLock(root, async () => {
      if (shouldApply?.() === false) throw new Error("Skill update cancelled before applying changes.");
      applying = true;
      await applyPreparedChange(change);
    });
    result = { path: root.path, status: "applied" };
  } catch (error) {
    result = { path: root.path, status: applying ? "uncertain" : "failed", reason: errorMessage(error) };
  }
  try {
    await discardPreparedChange(change);
  } catch (error) {
    if (result.status === "applied") result.status = "uncertain";
    result.reason = `${result.reason ? `${result.reason} ` : ""}Cleanup failed: ${errorMessage(error)}`;
  }
  return result;
}

/** Each CLI preview keeps its own root, lock snapshot and cleanup lifecycle; this is not an atomic batch. */
export async function applyCollectionChanges(prepared: readonly PreparedCollectionChange[]): Promise<CollectionApplyResult[]> {
  const results: CollectionApplyResult[] = [];
  const seen = new Set<PreparedSkillChange>();
  for (const { root, change } of prepared) {
    if (seen.has(change)) continue;
    seen.add(change);
    results.push(await applyCollectionChange(root, change));
  }
  return results;
}

export async function discardCollectionChanges(prepared: readonly PreparedCollectionChange[]): Promise<void> {
  const errors: string[] = [];
  const seen = new Set<PreparedSkillChange>();
  for (const { root, change } of prepared) {
    if (seen.has(change)) continue;
    seen.add(change);
    try {
      await discardPreparedChange(change);
    } catch (error) {
      errors.push(`${root.path}: ${errorMessage(error)}`);
    }
  }
  if (errors.length) throw new Error(errors.join("; "));
}

/** Only the existing CLI backend decides which selected skills are updated or current. */
export async function updateSkillsInRoots(
  groups: readonly { root: SkillsRootSelection; skills: readonly Skill[] }[],
  onProgress?: (root: SkillsRootSelection) => void,
  shouldApply?: () => boolean,
): Promise<Map<string, SkillUpdateResult>> {
  const grouped = new Map<string, { root: SkillsRootSelection; skills: Map<string, Skill> }>();
  for (const { root, skills } of groups) {
    if (!skills.length) continue;
    let group = grouped.get(root.path);
    if (!group) {
      group = { root, skills: new Map() };
      grouped.set(root.path, group);
    }
    for (const skill of skills) group.skills.set(skill.id, skill);
  }
  const results = new Map<string, SkillUpdateResult>();
  for (const { root: selection, skills: selected } of grouped.values()) {
    const skills = [...selected.values()];
    let change: PreparedSkillChange | undefined;
    try {
      if (shouldApply?.() === false) throw new Error("Skill update cancelled before applying changes.");
      onProgress?.(selection);
      const root = approvedSelection(selection);
      change = await prepareUpdates(root, skills);
      if (shouldApply?.() === false) throw new Error("Skill update cancelled before applying changes.");
      const changedPaths = new Set(change.changes.map((entry) => entry.destination));
      for (const item of change.failed ?? []) {
        results.set(item.id, { name: item.name, status: "failed", reason: item.reason });
      }
      for (const skill of skills) {
        if (!results.has(skill.id) && !changedPaths.has(skill.path)) {
          results.set(skill.id, { name: skill.name, status: "current" });
        }
      }
      if (change.changes.length) {
        const applied = await applyCollectionChange(root, change, shouldApply);
        change = undefined;
        for (const skill of skills) {
          if (!changedPaths.has(skill.path)) continue;
          const result: SkillUpdateResult = { name: skill.name, status: applied.status === "applied" ? "updated" : applied.status };
          if (applied.reason !== undefined) result.reason = applied.reason;
          results.set(skill.id, result);
        }
      }
    } catch (error) {
      for (const skill of skills) results.set(skill.id, { name: skill.name, status: "failed", reason: errorMessage(error) });
    } finally {
      if (change) {
        try {
          await discardPreparedChange(change);
        } catch (error) {
          for (const skill of skills) {
            const previous = results.get(skill.id);
            results.set(skill.id, { name: skill.name, status: "failed",
              reason: `${previous?.reason ? `${previous.reason} ` : ""}Cleanup failed: ${errorMessage(error)}` });
          }
        }
      }
    }
  }
  return results;
}
