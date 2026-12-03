import type { ApprovedSkillsRoot } from "./boundary.js";
import { changeSkillTracking } from "./skillsCli.js";

/** Remove only the path and version explicitly confirmed by the caller. */
export async function removeManagedSkill(root: ApprovedSkillsRoot, name: string, expectedPath: string, expectedVersion: string): Promise<void> {
  await changeSkillTracking(root, name, expectedVersion, "remove", expectedPath);
}
