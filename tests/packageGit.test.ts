import { execFile } from "node:child_process";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const project = fileURLToPath(new URL("../", import.meta.url));

describe("Git-source release artifact", () => {
  it("installs a runnable bundled backend and refuses npm's symlinked packing root", async () => {
    const temporary = await realpath(await mkdtemp(path.join(tmpdir(), "skills-git-package-")));
    const source = path.join(temporary, "source");
    const artifacts = path.join(temporary, "dependencies");
    const packed = path.join(temporary, "packed");
    const rejected = path.join(temporary, "rejected");
    const consumer = path.join(temporary, "consumer");
    const alias = path.join(temporary, "alias");
    const env = {
      PATH: process.env.PATH,
      HOME: temporary,
      TMPDIR: temporary, TMP: temporary, TEMP: temporary,
      NODE_DISABLE_COMPILE_CACHE: "1",
      npm_config_userconfig: path.join(temporary, "empty-npmrc"),
      npm_config_globalconfig: path.join(temporary, "empty-global-npmrc"),
      npm_config_cache: path.join(temporary, "npm-cache"),
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_update_notifier: "false",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
    };
    const packages = new Map<string, { manifest: Record<string, unknown>; archive: string; integrity: string }>();
    let registry = "";
    const server = createServer((request, response) => {
      const name = decodeURIComponent(new URL(request.url!, registry).pathname.slice(1));
      if (name.startsWith("tarballs/")) {
        const dependency = packages.get(name.slice("tarballs/".length));
        if (dependency) { createReadStream(dependency.archive).pipe(response); return; }
      }
      const dependency = packages.get(name);
      if (!dependency) { response.writeHead(404); response.end(); return; }
      const version = String(dependency.manifest.version);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({
        name, "dist-tags": { latest: version },
        versions: { [version]: { ...dependency.manifest, dist: {
          tarball: `${registry}tarballs/${encodeURIComponent(name)}`, integrity: dependency.integrity,
        } } },
      }));
    });

    try {
      await Promise.all([source, artifacts, packed, rejected, consumer].map((directory) => mkdir(directory)));
      const production = JSON.parse(await readFile(path.join(project, "package.json"), "utf8"));
      const skillsManifest = createRequire(path.join(project, "package.json")).resolve("skills/package.json");
      const nodeTypes = createRequire(path.join(project, "package.json")).resolve("@types/node/package.json");
      for (const [name, requester] of [
        ["skills", path.join(project, "package.json")], ["tar", skillsManifest], ["nostics", skillsManifest],
        ["yaml", skillsManifest], ["typescript", path.join(project, "package.json")],
        ["@types/node", path.join(project, "package.json")], ["undici-types", nodeTypes],
      ]) {
        const manifestFile = createRequire(requester).resolve(`${name}/package.json`);
        const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
        const { stdout } = await run("npm", ["pack", path.dirname(manifestFile), "--ignore-scripts", "--json", "--pack-destination", artifacts], {
          cwd: temporary, env, maxBuffer: 10 * 1024 * 1024,
        });
        const artifact = JSON.parse(stdout)[0];
        packages.set(name, { manifest, archive: path.join(artifacts, artifact.filename), integrity: artifact.integrity });
      }
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture registry address");
      registry = `http://127.0.0.1:${address.port}/`;
      const npmEnv = { ...env, npm_config_registry: registry };

      // The real build and package checker prepare a small app around the real upstream CLI.
      await mkdir(path.join(source, "scripts"));
      await mkdir(path.join(source, "src", "actions"), { recursive: true });
      await mkdir(path.join(source, "src", "state"), { recursive: true });
      for (const relative of [
        "scripts/build.mjs", "scripts/build-identity.mjs", "scripts/check-package.mjs",
        "src/nodeRuntime.js", "src/actions/sandbox.ts", "src/state/validation.ts", "src/state/types.ts",
        "LICENSE", "THIRD_PARTY_NOTICES", "tsconfig.json",
      ]) await cp(path.join(project, relative), path.join(source, relative));
      await writeFile(path.join(source, "scripts", "build-identity.template"), "$Format:%H$\n$Format:%T$\n");
      await writeFile(path.join(source, ".gitignore"), "/dist/\n/node_modules/\n");
      await writeFile(path.join(source, "src", "cli.ts"), [
        'import { execFileSync } from "node:child_process";',
        'import { inspectSkillsRuntime } from "./actions/sandbox.js";',
        'const runtime = await inspectSkillsRuntime();',
        'const version = execFileSync(process.execPath, [runtime.executable, "--version"], { encoding: "utf8" }).trim();',
        'console.log(JSON.stringify({ ...runtime, cliVersion: version }));', "",
      ].join("\n"));
      await writeFile(path.join(source, "package.json"), JSON.stringify({
        name: production.name, version: production.version, type: production.type,
        bin: production.bin, scripts: { build: production.scripts.build, prepare: production.scripts.prepare },
        dependencies: { skills: production.dependencies.skills },
        devDependencies: { typescript: production.devDependencies.typescript, "@types/node": production.devDependencies["@types/node"] },
        overrides: production.overrides, bundleDependencies: production.bundleDependencies,
        files: ["dist/cli.js", "dist/nodeRuntime.js", "dist/actions/sandbox.js", "dist/state/validation.js",
          "dist/state/types.js", "dist/state/buildIdentity.json", "LICENSE", "THIRD_PARTY_NOTICES"],
      }));
      const git = async (...args: string[]) => run("git", [
        "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "init.templateDir=", ...args,
      ], { cwd: source, env });
      await git("init", "-q");
      await git("add", "--all");
      await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Local Git package fixture");
      const spec = `git+${pathToFileURL(source).href}`;
      await run("npm", ["pack", spec, "--foreground-scripts", "--pack-destination", packed], {
        cwd: temporary, env: npmEnv, maxBuffer: 10 * 1024 * 1024,
      });
      const archive = path.join(packed, `${production.name}-${production.version}.tgz`);
      await run("npm", ["install", archive, "--offline"], { cwd: consumer, env: npmEnv, maxBuffer: 10 * 1024 * 1024 });
      const installed = path.join(consumer, "node_modules", production.name);
      const { stdout: runtimeOutput } = await run(process.execPath, [path.join(installed, "dist", "cli.js")], { cwd: consumer, env });
      const runtime = JSON.parse(runtimeOutput);
      expect(runtime.packageRoot).toBe(path.join(installed, "node_modules", "skills"));
      expect(runtime.cliVersion).toBe(packages.get("skills")!.manifest.version);
      expect(runtime.version).toBe(runtime.cliVersion);
      const bundledTar = createRequire(path.join(runtime.packageRoot, "package.json")).resolve("tar/package.json");
      expect(JSON.parse(await readFile(bundledTar, "utf8")).version).toBe(production.overrides.skills.tar);

      await symlink(temporary, alias, "dir");
      await expect(run("npm", ["pack", spec, "--foreground-scripts", "--pack-destination", rejected], {
        cwd: temporary,
        env: { ...npmEnv, npm_config_cache: path.join(alias, "npm-cache") },
        maxBuffer: 10 * 1024 * 1024,
      })).rejects.toThrow(/canonical npm cache path/);
      expect(await readdir(rejected)).toEqual([]);
    } finally {
      if (server.listening) await promisify(server.close.bind(server))();
      await rm(temporary, { recursive: true, force: true });
    }
  }, 60_000);
});
