import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { lstat, mkdtemp, mkdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import { approveSkillsRoot, type ApprovedSkillsRoot } from "../../src/actions/boundary.js";
import { applyCollectionChanges, discardCollectionChanges, prepareCollectionAdd, updateSkillsInRoots, type PreparedCollectionChange } from "../../src/actions/collection.js";
import { inspectSelectedSkillsDirectory } from "../../src/onboarding.js";
import { scanSkills } from "../../src/state/repo.js";
import { cliLockPath } from "../../src/state/upstreamProvenance.js";

const directories: string[] = [];
const servers: Server[] = [];
const previews: PreparedCollectionChange[] = [];
const document = (body: string): string => `---\nname: example\ndescription: Collection fixture\n---\n\n${body}\n`;

async function fixture() {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "skills-collection-")));
  directories.push(base);
  const source = path.join(base, "source");
  await mkdir(path.join(source, "example"), { recursive: true });
  await writeFile(path.join(source, "example", "SKILL.md"), document("reviewed source"));
  const roots: ApprovedSkillsRoot[] = [];
  for (const name of ["universal", "claude", "custom"]) {
    const selected = path.join(base, name);
    await mkdir(selected, { recursive: true });
    roots.push(await approveSkillsRoot(selected));
  }
  return { base, source, roots };
}

async function prepare(roots: readonly ApprovedSkillsRoot[], source: string) {
  const result = await prepareCollectionAdd(roots, source);
  previews.push(...result.prepared);
  return result;
}

/** Real CLI operations use only this disposable loopback Git remote. */
async function gitRemote(base: string, onRequest?: () => void) {
  const work = path.join(base, "git-work");
  const bare = path.join(base, "owner", "fixture.git");
  await mkdir(work);
  await mkdir(path.dirname(bare));
  const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: base, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file:http" };
  const git = async (cwd: string, ...args: string[]) => (await execa("git", args, { cwd, env, extendEnv: false })).stdout;
  await git(work, "init", "-q", "-b", "main");
  await git(work, "config", "user.name", "Fixture");
  await git(work, "config", "user.email", "fixture@example.invalid");
  await writeFile(path.join(work, "SKILL.md"), document("first remote version"));
  await git(work, "add", ".");
  await git(work, "commit", "-q", "-m", "initial fixture");
  await git(base, "clone", "-q", "--bare", work, bare);
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    onRequest?.();
    const child = spawn("git", ["http-backend"], {
      env: { ...env, GIT_PROJECT_ROOT: base, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1), REQUEST_METHOD: request.method ?? "GET",
        CONTENT_TYPE: request.headers["content-type"] ?? "", CONTENT_LENGTH: request.headers["content-length"] ?? "" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    request.pipe(child.stdin);
    let headers = Buffer.alloc(0);
    let sent = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (sent) { response.write(chunk); return; }
      headers = Buffer.concat([headers, chunk]);
      const end = headers.indexOf("\r\n\r\n");
      if (end < 0) return;
      let status = 200;
      for (const line of headers.subarray(0, end).toString().split("\r\n")) {
        const separator = line.indexOf(":");
        if (separator < 0) continue;
        const key = line.slice(0, separator);
        const value = line.slice(separator + 1).trim();
        if (key.toLowerCase() === "status") status = Number.parseInt(value, 10);
        else response.setHeader(key, value);
      }
      response.writeHead(status);
      response.write(headers.subarray(end + 4));
      sent = true;
    });
    child.on("error", () => { if (!response.headersSent) response.writeHead(500); response.end(); });
    child.on("close", () => response.end());
  });
  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  server.listen(0, "127.0.0.1", listening.resolve);
  await listening.promise;
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No local Git fixture address");
  return { url: `http://127.0.0.1:${address.port}/owner/fixture.git`, async advance() {
    await writeFile(path.join(work, "SKILL.md"), document("second remote version"));
    await git(work, "commit", "-qam", "update fixture");
    await git(work, "push", "-q", bare, "main");
  } };
}

afterEach(async () => {
  await discardCollectionChanges(previews.splice(0));
  for (const server of servers.splice(0)) {
    const closed = Promise.withResolvers<void>();
    server.close((error) => error ? closed.reject(error) : closed.resolve());
    await closed.promise;
  }
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("collection CLI actions", () => {
  it("keeps same-name updates independent and publishes each root's real CLI lock", async () => {
    const { base, roots: [universal, claude] } = await fixture();
    const remote = await gitRemote(base);
    const first = await prepare([universal], remote.url);
    expect(first.failed).toEqual([]);
    expect(await applyCollectionChanges(first.prepared)).toEqual([{ path: universal.path, status: "applied" }]);
    await remote.advance();
    const second = await prepare([claude], remote.url);
    expect(second.failed).toEqual([]);
    expect(await applyCollectionChanges(second.prepared)).toEqual([{ path: claude.path, status: "applied" }]);
    const [outdated] = await scanSkills(universal.path);
    const [current] = await scanSkills(claude.path);
    const progressed: string[] = [];
    const result = await updateSkillsInRoots([
      { root: universal, skills: [outdated] },
      { root: { ...universal }, skills: [outdated] },
      { root: claude, skills: [current] },
    ], (root) => { progressed.push(root.path); });
    expect([...result]).toEqual([
      [outdated.id, { name: "example", status: "updated" }],
      [current.id, { name: "example", status: "current" }],
    ]);
    expect(progressed).toEqual([universal.path, claude.path]);
    for (const root of [universal, claude]) {
      expect(await readFile(path.join(root.path, "example", "SKILL.md"), "utf8")).toBe(document("second remote version"));
      const lock = JSON.parse(await readFile(await cliLockPath(root.path), "utf8"));
      expect(lock.skills.example).toMatchObject({ sourceUrl: remote.url, installMode: "copy" });
      expect((await scanSkills(root.path))[0].lockEntry).toMatchObject(lock.skills.example);
    }
  }, 30_000);

  it("deduplicates canonical aliases without applying the same preview twice", async () => {
    const { base, source, roots: [root] } = await fixture();
    const alias = path.join(base, "alias");
    await symlink(root.path, alias);
    const inspected = await inspectSelectedSkillsDirectory(alias);
    const aliasRoot = await approveSkillsRoot(inspected.skillsDir);
    const result = await prepare([root, aliasRoot], source);
    expect(result.failed).toEqual([]);
    expect(result.prepared.map((item) => item.root.path)).toEqual([root.path]);
    expect(await applyCollectionChanges([...result.prepared, ...result.prepared])).toEqual([{ path: root.path, status: "applied" }]);
    expect(await readlink(alias)).toBe(root.path);
    expect((await scanSkills(alias)).map((skill) => skill.name)).toEqual(["example"]);
  });

  it("isolates an unavailable add destination without creating it or losing the available target", async () => {
    const { base, source, roots: [root] } = await fixture();
    const missing = path.join(base, "missing", "skills");
    const result = await prepareCollectionAdd([{ path: missing, identity: null }, root], source);
    previews.push(...result.prepared);
    expect(result.failed).toEqual([{ path: missing, reason: expect.stringMatching(/unavailable/i) }]);
    expect(await applyCollectionChanges(result.prepared)).toEqual([{ path: root.path, status: "applied" }]);
    expect(await readFile(path.join(root.path, "example", "SKILL.md"), "utf8")).toBe(document("reviewed source"));
    await expect(lstat(missing)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps checking another same-name skill when an approved update root disappears", async () => {
    const { base, roots: [unavailable, available] } = await fixture();
    const remote = await gitRemote(base);
    const added = await prepare([unavailable, available], remote.url);
    expect(added.failed).toEqual([]);
    expect((await applyCollectionChanges(added.prepared)).map((result) => result.status)).toEqual(["applied", "applied"]);
    const [missingSkill] = await scanSkills(unavailable.path);
    const [availableSkill] = await scanSkills(available.path);
    await rename(unavailable.path, `${unavailable.path}-moved`);
    const result = await updateSkillsInRoots([
      { root: unavailable, skills: [missingSkill] },
      { root: available, skills: [availableSkill] },
    ]);
    expect(result.get(missingSkill.id)).toMatchObject({ name: "example", status: "failed", reason: expect.any(String) });
    expect(result.get(availableSkill.id)).toEqual({ name: "example", status: "current" });
    expect(await readFile(path.join(available.path, "example", "SKILL.md"), "utf8")).toBe(document("first remote version"));
  }, 30_000);

  it("preserves successful sibling remote installs around a partial apply failure without writing through a late skill link", async () => {
    const { base, roots: [first, linked, last] } = await fixture();
    const remote = await gitRemote(base);
    const result = await prepare([first, linked, last], remote.url);
    expect(result.failed).toEqual([]);
    const outside = path.join(base, "outside-example");
    await mkdir(outside);
    await writeFile(path.join(outside, "SKILL.md"), "outside must stay unchanged");
    await symlink(outside, path.join(linked.path, "example"));
    expect(await applyCollectionChanges(result.prepared)).toEqual([
      { path: first.path, status: "applied" },
      { path: linked.path, status: "uncertain", reason: expect.stringMatching(/already exists/i) },
      { path: last.path, status: "applied" },
    ]);
    for (const root of [first, last]) {
      expect(await readFile(path.join(root.path, "example", "SKILL.md"), "utf8")).toBe(document("first remote version"));
      const lock = JSON.parse(await readFile(await cliLockPath(root.path), "utf8"));
      expect(lock.skills.example).toMatchObject({ sourceUrl: remote.url, installMode: "copy" });
      expect((await scanSkills(root.path))[0].lockEntry).toMatchObject(lock.skills.example);
    }
    expect(await readlink(path.join(linked.path, "example"))).toBe(outside);
    expect(await readFile(path.join(outside, "SKILL.md"), "utf8")).toBe("outside must stay unchanged");
    for (const item of result.prepared) await expect(lstat(item.change.workspace)).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("rejects a replaced root identity while still applying to the other approved root", async () => {
    const { source, roots: [replaced, available] } = await fixture();
    const result = await prepare([replaced, available], source);
    expect(result.failed).toEqual([]);
    await rename(replaced.path, `${replaced.path}-old`);
    await mkdir(replaced.path);
    expect(await applyCollectionChanges(result.prepared)).toEqual([
      { path: replaced.path, status: "failed", reason: expect.stringMatching(/changed since approval/i) },
      { path: available.path, status: "applied" },
    ]);
    await expect(lstat(path.join(replaced.path, "example"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(path.join(`${replaced.path}-old`, "example"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(available.path, "example", "SKILL.md"), "utf8")).toBe(document("reviewed source"));
  });

  it("cancels updates prepared during shutdown without publishing to that root or later roots", async () => {
    const { base, roots: [first, second] } = await fixture();
    let cancelling = false;
    let active = true;
    const remote = await gitRemote(base, () => { if (cancelling) active = false; });
    const added = await prepare([first, second], remote.url);
    expect(added.failed).toEqual([]);
    expect((await applyCollectionChanges(added.prepared)).map((result) => result.status)).toEqual(["applied", "applied"]);
    const roots = [first, second];
    const locks = await Promise.all(roots.map(async (root) => readFile(await cliLockPath(root.path), "utf8")));
    await remote.advance();
    const groups = await Promise.all(roots.map(async (root) => ({ root, skills: await scanSkills(root.path) })));
    cancelling = true;
    const result = await updateSkillsInRoots(groups, undefined, () => active);
    expect([...result.keys()]).toEqual(groups.flatMap((group) => group.skills.map((skill) => skill.id)));
    expect([...result.values()]).toEqual([
      { name: "example", status: "failed", reason: expect.stringMatching(/cancelled/i) },
      { name: "example", status: "failed", reason: expect.stringMatching(/cancelled/i) },
    ]);
    for (const [index, root] of roots.entries()) {
      expect(await readFile(path.join(root.path, "example", "SKILL.md"), "utf8")).toBe(document("first remote version"));
      expect(await readFile(await cliLockPath(root.path), "utf8")).toBe(locks[index]);
    }
  }, 30_000);

  it("discards every declined target without installing any prepared skill", async () => {
    const { source, roots } = await fixture();
    const result = await prepare(roots, source);
    expect(result.failed).toEqual([]);
    await discardCollectionChanges(result.prepared);
    for (const item of result.prepared) {
      await expect(lstat(item.change.workspace)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(path.join(item.root.path, "example"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });
});
