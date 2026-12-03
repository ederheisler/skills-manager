import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { approveSkillsRoot, fingerprintTree, globalCliLockPath, importSkill, moveReviewedSkill, recoverSkills, snapshotCliLock, withSkillsLock, type ApprovedSkillsRoot, type CliLockPublication } from "../../src/actions/boundary.js";
import { globalSkillDirectories } from "../../src/actions/cliDirectories.js";
import { disableSkill, enableSkill } from "../../src/actions/toggle.js";
import { removeManagedSkill } from "../../src/actions/remove.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return { ...actual, mkdir: vi.fn(actual.mkdir) };
});

const record = {
  source: "owner/repo", sourceType: "github", sourceUrl: "https://github.com/owner/repo.git",
  skillPath: "skills/foo", skillFolderHash: "a".repeat(64), ref: "original-branch",
  installedAt: "2026-12-02T00:00:00.000Z", updatedAt: "2026-12-02T00:00:00.000Z",
  opaque: { keep: [1, "unchanged"] },
};
const document = (name = "foo") => `---\nname: ${name}\ndescription: Public fixture\n---\nFixture body.\n`;
const catalog = (skills: Record<string, unknown>) => JSON.stringify({ version: 3, skills, preferences: { keep: true } }) + "\n";
let sandbox: string;
let canonical: string;
let agent: string;
let globalFile: string;
let root: ApprovedSkillsRoot;

async function skill(directory: string, contents = document()): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, "SKILL.md"), contents);
}
async function missing(file: string): Promise<void> {
  await expect(lstat(file)).rejects.toMatchObject({ code: "ENOENT" });
}
async function customRoot(): Promise<ApprovedSkillsRoot> {
  const directory = path.join(sandbox, "selected-skills");
  await skill(path.join(directory, "foo"));
  return approveSkillsRoot(directory);
}
async function writeIntent(selected: ApprovedSkillsRoot, publication?: CliLockPublication): Promise<string> {
  await withSkillsLock(selected, async () => {});
  const active = path.join(selected.path, "foo"), disabled = path.join(selected.path, ".disabled_skills", "foo");
  const fingerprint = await fingerprintTree(active);
  await mkdir(path.dirname(disabled), { recursive: true });
  await rename(active, disabled);
  const journal = path.join(selected.path, ".skills-manager", "journal");
  await writeFile(journal, JSON.stringify({
    version: 2, rootIdentity: selected.identity, phase: "intent",
    moves: [{ from: "foo", to: ".disabled_skills/foo", fingerprint }], rollbackCleanup: [], commitCleanup: [],
    ...(publication ? { cliLocks: [publication] } : {}),
  }), { mode: 0o600 });
  return journal;
}
function officialGlobalState(): Array<{ name: string; status: string }> {
  const source = `import {listSkills} from ${JSON.stringify(import.meta.resolve("skills"))};const result=await listSkills({scope:"global",cwd:${JSON.stringify(sandbox)}});process.stdout.write(JSON.stringify(result.skills.map(({name,status})=>({name,status}))));`;
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_DISABLE_COMPILE_CACHE: "1", DISABLE_TELEMETRY: "1", DO_NOT_TRACK: "1" };
  delete env.NODE_OPTIONS;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", source], { encoding: "utf8", env }));
}

async function interceptGlobalLease(action: () => Promise<void>): Promise<void> {
  const actual = await vi.importActual<typeof FsPromises>("node:fs/promises");
  const lease = `lock-${createHash("sha256").update(`cli:${globalFile}`).digest("hex")}`;
  vi.mocked(mkdir).mockImplementation(async (file, options) => {
    if (path.basename(String(file)) === lease) await action();
    return actual.mkdir(file, options);
  });
}
async function unavailableLease(): Promise<void> {
  throw Object.assign(new Error("Shared placement lock unavailable"), { code: "EACCES" });
}

beforeEach(async () => {
  const actual = await vi.importActual<typeof FsPromises>("node:fs/promises");
  vi.mocked(mkdir).mockImplementation(actual.mkdir);
  sandbox = await realpath(await mkdtemp(path.join(tmpdir(), "skills-tracking-authority-")));
  // Keep the backend's agent overrides and credentials out of this isolated HOME.
  for (const key of Object.keys(process.env)) {
    if (!["PATH", "TMPDIR", "TMP", "TEMP", "CI"].includes(key) && !key.startsWith("VITEST") && !key.startsWith("NODE_")) vi.stubEnv(key, undefined);
  }
  vi.stubEnv("HOME", path.join(sandbox, "home"));
  for (const key of ["CONFIG", "CACHE", "DATA", "STATE"]) vi.stubEnv(`XDG_${key}_HOME`, path.join(sandbox, key.toLowerCase()));
  canonical = path.join(process.env.HOME!, ".agents", "skills");
  await skill(path.join(canonical, "foo"));
  root = await approveSkillsRoot(canonical);
  const directories = await globalSkillDirectories();
  agent = directories.find((directory) => directory.startsWith(sandbox + path.sep) && directory !== canonical)!;
  if (!agent) throw new Error("The installed SDK exposes no isolated secondary global agent root.");
  globalFile = globalCliLockPath();
  await mkdir(path.dirname(globalFile), { recursive: true });
  await writeFile(globalFile, catalog({ foo: record }));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(sandbox, { recursive: true, force: true });
});

describe("tracking journal authority and staging", () => {
  it.each(["foreign-empty", "global-empty", "global-selected"] as const)("preserves shared catalog data for a forged missing-file %s journal", async (scenario) => {
    const selected = scenario === "foreign-empty" ? await customRoot() : root;
    const contents = catalog(scenario === "global-selected" ? { foo: record } : {});
    await writeFile(globalFile, contents);
    const snapshot = { ...await snapshotCliLock(globalFile), identity: "missing", content: "" };
    const journal = await writeIntent(selected, { snapshot, content: contents });

    const failure: unknown = await recoverSkills(selected).then(() => null, (cause) => cause);

    await expect(readFile(globalFile, "utf8")).resolves.toBe(contents);
    await expect(readFile(path.join(selected.path, ".disabled_skills", "foo", "SKILL.md"), "utf8")).resolves.toBe(document());
    expect(JSON.parse(await readFile(journal, "utf8")).phase).toBe("intent");
    expect(failure).toBeInstanceOf(Error);
  });

  it.each(["toggle", "import"] as const)("cleans only its own staging after a stale %s preflight and supports retry", async (kind) => {
    const selected = await customRoot();
    await withSkillsLock(selected, async () => {});
    const ownedFile = path.join(selected.path, ".skills-manager", "skills", ".skill-lock.json");
    await mkdir(path.dirname(ownedFile), { recursive: true, mode: 0o700 });
    await writeFile(ownedFile, catalog({ foo: record }), { mode: 0o600 });
    const before = await snapshotCliLock(ownedFile);
    const sibling = { ...record, skillPath: "skills/sibling" };
    const newer = catalog({ foo: record, sibling });
    await writeFile(ownedFile, newer);
    const original = path.join(selected.path, "foo");
    const fingerprint = await fingerprintTree(original);
    const staged = path.join(sandbox, "staged");
    await skill(staged, document() + "Replacement.\n");
    const stagedVersion = await fingerprintTree(staged);
    const apply = async (snapshot: typeof before, content: string): Promise<void> => {
      const publication = { snapshot, content };
      if (kind === "toggle") await moveReviewedSkill(selected, "foo", fingerprint, "disable", { metadata: '{"saved":"original"}', locks: [publication] });
      else await importSkill(selected, "foo", staged, { replace: true, expectedPath: original, expectedVersion: fingerprint, expectedStagedVersion: stagedVersion, metadata: '{"saved":"replacement"}', cliLocks: [publication] });
    };

    await expect(apply(before, catalog({}))).rejects.toThrow();

    await expect(readFile(path.join(original, "SKILL.md"), "utf8")).resolves.toBe(document());
    await expect(readFile(ownedFile, "utf8")).resolves.toBe(newer);
    for (const artifact of ["newmeta", "incoming", "journal"]) await missing(path.join(selected.path, ".skills-manager", artifact));
    await recoverSkills(selected);
    await apply(await snapshotCliLock(ownedFile), catalog({ sibling }));
    const destination = kind === "toggle" ? path.join(selected.path, ".disabled_skills", "foo") : original;
    await expect(readFile(path.join(destination, "SKILL.md"), "utf8")).resolves.toBe(kind === "toggle" ? document() : document() + "Replacement.\n");
    expect(JSON.parse(await readFile(ownedFile, "utf8")).skills).toEqual({ sibling });
  });

  it("revalidates global placement after acquiring the catalog lock", async () => {
    const selected = await customRoot();
    await rm(path.join(canonical, "foo"), { recursive: true });
    await symlink(path.join(selected.path, "foo"), path.join(canonical, "foo"));
    const before = await snapshotCliLock(globalFile), after = catalog({});
    const journal = await writeIntent(selected, { snapshot: before, content: after });
    await writeFile(globalFile, after);
    let armed = true;
    await interceptGlobalLease(async () => {
      if (!armed) return;
      armed = false;
      await unlink(path.join(canonical, "foo"));
    });

    const failure: unknown = await recoverSkills(selected).then(() => null, (cause) => cause);

    expect(officialGlobalState().filter((entry) => entry.status === "missing")).toEqual([]);
    expect(armed).toBe(false);
    await expect(readFile(globalFile, "utf8")).resolves.toBe(after);
    await expect(readFile(path.join(selected.path, ".disabled_skills", "foo", "SKILL.md"), "utf8")).resolves.toBe(document());
    expect(JSON.parse(await readFile(journal, "utf8")).phase).toBe("intent");
    expect(failure).toBeInstanceOf(Error);
  });

  it("does not reverse zero-publication placement moves without the shared lock", async () => {
    const journal = await writeIntent(root);
    const actual = await vi.importActual<typeof FsPromises>("node:fs/promises");
    await interceptGlobalLease(unavailableLease);

    const failure: unknown = await recoverSkills(root).then(() => null, (cause) => cause);

    await expect(readFile(path.join(root.path, ".disabled_skills", "foo", "SKILL.md"), "utf8")).resolves.toBe(document());
    expect(JSON.parse(await readFile(journal, "utf8")).phase).toBe("intent");
    expect(failure).toBeInstanceOf(Error);
    vi.mocked(mkdir).mockImplementation(actual.mkdir);
    await recoverSkills(root);
    await expect(readFile(path.join(root.path, "foo", "SKILL.md"), "utf8")).resolves.toBe(document());
    await missing(journal);
  });

  it("does not apply an untracked local import without the shared placement lock", async () => {
    const staged = path.join(sandbox, "staged");
    await skill(staged, document() + "Replacement.\n");
    await interceptGlobalLease(unavailableLease);

    const failure: unknown = await importSkill(root, "foo", staged, {
      replace: true, expectedPath: path.join(root.path, "foo"), expectedVersion: await fingerprintTree(path.join(root.path, "foo")),
      expectedStagedVersion: await fingerprintTree(staged),
    }).then(() => null, (cause) => cause);

    await expect(readFile(path.join(root.path, "foo", "SKILL.md"), "utf8")).resolves.toBe(document());
    await expect(readFile(path.join(staged, "SKILL.md"), "utf8")).resolves.toBe(document() + "Replacement.\n");
    await missing(path.join(root.path, ".skills-manager", "incoming"));
    expect(failure).toBeInstanceOf(Error);
  });
});

describe("actual independent global installations", () => {
  it.each(["disable", "remove", "ancestor-link"] as const)("does not count a dependent selected subtree for %s", async (operation) => {
    const selected = path.join(canonical, "foo");
    const nested = path.join(selected, "nested");
    if (operation === "ancestor-link") {
      await skill(path.join(nested, "foo"));
      await mkdir(path.dirname(agent), { recursive: true });
      await symlink(nested, agent);
    } else {
      await skill(nested);
      await mkdir(agent, { recursive: true });
      await symlink(nested, path.join(agent, "foo"));
    }
    const link = operation === "ancestor-link" ? agent : path.join(agent, "foo");
    const target = await readlink(link);
    if (operation === "remove") await removeManagedSkill(root, "foo", selected, await fingerprintTree(selected));
    else await disableSkill(root, "foo", await fingerprintTree(selected));

    expect(officialGlobalState().filter((entry) => entry.status === "missing")).toEqual([]);
    expect(JSON.parse(await readFile(globalFile, "utf8")).skills).not.toHaveProperty("foo");
    await expect(readlink(link)).resolves.toBe(target);
    await expect(stat(link)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not count an agent alias into the disabled entry being removed", async () => {
    await skill(path.join(agent, "foo"));
    await disableSkill(root, "foo", await fingerprintTree(path.join(canonical, "foo")));
    expect(JSON.parse(await readFile(globalFile, "utf8")).skills.foo).toEqual(record);
    await rm(path.join(agent, "foo"), { recursive: true });
    const selected = path.join(canonical, ".disabled_skills", "foo");
    await symlink(selected, path.join(agent, "foo"));

    await removeManagedSkill(root, "foo", selected, await fingerprintTree(selected));

    expect(officialGlobalState().filter((entry) => entry.status === "missing")).toEqual([]);
    expect(JSON.parse(await readFile(globalFile, "utf8")).skills).not.toHaveProperty("foo");
    await expect(readlink(path.join(agent, "foo"))).resolves.toBe(selected);
    await expect(stat(path.join(agent, "foo"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    ["different declared name", document("bar")],
    ["missing description", "---\nname: foo\n---\n"],
    ["invalid frontmatter", "---\nname: [broken\n---\n"],
  ])("does not retain foo for an independent folder with %s", async (_label, contents) => {
    await skill(path.join(agent, "foo"), contents);

    await disableSkill(root, "foo", await fingerprintTree(path.join(canonical, "foo")));

    expect(officialGlobalState().filter((entry) => entry.status === "missing")).toEqual([]);
    expect(JSON.parse(await readFile(globalFile, "utf8")).skills).not.toHaveProperty("foo");
    await expect(readFile(path.join(agent, "foo", "SKILL.md"), "utf8")).resolves.toBe(contents);
  });

  it("keeps an actual SDK-matched copy under a different folder and declared-name spelling", async () => {
    await skill(path.join(agent, "different-folder"), document("Foo"));

    await disableSkill(root, "foo", await fingerprintTree(path.join(canonical, "foo")));

    const listed = officialGlobalState();
    expect(listed.filter((entry) => entry.status === "missing")).toEqual([]);
    expect(listed).toContainEqual({ name: "Foo", status: "tracked" });
    expect(JSON.parse(await readFile(globalFile, "utf8")).skills.foo).toEqual(record);
    await enableSkill(root, "foo", await fingerprintTree(path.join(canonical, ".disabled_skills", "foo")));
    await expect(readFile(path.join(agent, "different-folder", "SKILL.md"), "utf8")).resolves.toBe(document("Foo"));
  });
});
