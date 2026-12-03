# skills-manager

## Paste this into your coding agent

```text
Make sure that Node.js 26.13.0 or later in the 26.x release line, npm, and Git are available.
Install missing requirements if needed. Node.js 24 is not supported.
Open an interactive terminal and run:

npx --yes github:ederheisler/skills-manager

This launcher installs the Vercel skills dependency automatically.
Do not install a separate global skills CLI or the unrelated npm skills-manager package.
Do not substitute a clone or manual build.
Let me complete setup inside the app.
```

Browse and manage agent skills in a terminal on macOS and Linux. Combine Universal, Claude Code, and custom skills folders without moving their contents. Local browsing needs neither Git nor a global `skills` CLI.

AI coding agents wrote most of the code under the maintainer's guidance.

## Quick start

Run this command in an interactive terminal:

```sh
npx --yes github:ederheisler/skills-manager
```

Complete setup inside the app. Onboarding detects Universal (`~/.agents/skills`) and Claude Code (`~/.claude/skills`) folders. Choose either, both, or custom folders. Choose a default install destination separately. There are no command-line setup prompts.

Press `w` to change folders, browse visibility, or the default install destination. Hiding a folder does not remove it from install choices. Same-name skills in different folders stay separate. Paths that resolve to the same physical folder appear once.

Press `g` to open Git for the selected skill's folder. If that folder has no repository, the app offers initialization with explicit confirmation. Browsing does not require Git.

You can use the same `npx` command for later launches. For a persistent installation, press `x` in browse mode to open Application updates. Press `r` and approve the persistent installation. The app uses the configured npm global prefix and restarts after installation.

After that installation, run:

```sh
skills-manager
```

The launcher downloads the project and builds it locally. To use only one folder for this launch, run `npx --yes github:ederheisler/skills-manager --skills-dir /absolute/path/to/skills`. This override does not replace the saved collection. The path is the skills folder itself, not its parent.

## Screenshots

### Onboarding

<img src="docs/screenshots/onboarding.png" alt="In-app skills directory selection" width="720">

### Browse

<img src="docs/screenshots/browse.png" alt="Skills browse view" width="720">

### Git

<img src="docs/screenshots/git.png" alt="Git view for the selected skills directory" width="720">

## Requirements

- Node.js 26.13.0 or later in the 26.x release line (`>=26.13.0 <27`). Node.js 24 is not supported. OpenTUI uses `node:ffi`, Node's native foreign function interface, to call its terminal library.
- npm and Git to download dependencies. No C compiler is required; OpenTUI supplies its published prebuilt runtime binaries.
- A terminal. A Nerd Font is not required.
- macOS or Linux with glibc, on arm64 or x86_64. Windows and Linux with musl are not supported.

### Why Node.js 24 is not supported

OpenTUI calls its native terminal library through `node:ffi`. Node.js [introduced this API in 26.1.0](https://nodejs.org/docs/latest-v26.x/api/ffi.html), so Node.js 24 cannot run the current Node backend. Lowering the version check does not supply the missing API.

OpenTUI 0.5.11 declares Node.js 26.4.0 or later. The application's current supported range is stricter: `>=26.13.0 <27`.

OpenTUI also supports Bun, a separate JavaScript runtime. However, skills-manager does not provide a Bun launcher or verified Bun compatibility. Running `npx` with Node.js 24 does not automatically switch the app to Bun.

Before installation or launch, make sure that `node --version` reports a supported version in the same terminal. Unsupported versions stop before the app's build or terminal startup. Switch Node versions and rerun the original command.

Once built, local browsing needs Node, a terminal, and a supported operating system. It does not need Git or a global `skills` CLI. Remote preparation on Linux needs Bubblewrap and the required kernel permissions. Optional in-app Git actions need Git 2.48 or later. See the [security policy](https://github.com/ederheisler/skills-manager/blob/main/SECURITY.md) for details.

## Application and CLI updates

In browse mode, press `x` to open Application updates. Each opening requests an immediate check of both components, even when automatic checks are off. Press `c` to check the selected component again. These actions do not enable automatic checks. Background checks default to off and require separate persistent opt-ins for their disclosed hosts. Enter opens the opt-in prompt, and `y` approves it. You can disable either check.

The app check contacts `api.github.com`. The CLI check contacts the configured npm registry, `registry.npmjs.org` by default. Each host sees your connection's IP address. An opt-in starts a check, then permits daily checks for that component and host while the app runs. Completed results are saved and the menu shows when a check is in progress.

The app check compares the running build's full commit SHA with GitHub `main`. The CLI check compares its resolved version with the registry's `latest` tag. A different commit is not necessarily newer, and `latest` does not guarantee compatibility. An unknown identity or unavailable check is not a match.

Update and restart installs the app from `main` and refreshes the CLI. A CLI-only refresh keeps a verified, clean app commit and selects the latest CLI. Both actions update the persistent npm-global installation and restart the app. The restart keeps the saved collection and default destination, or the explicit `--skills-dir` override for that launch. An update from a checkout or temporary installation requires approval before global installation. The app does not overwrite the checkout.

After approval, the terminal shows download, build, installation, and restart progress. If a step fails, it shows the reason and a recovery command.

npm runs repository and dependency scripts with your normal permissions. Approve only trusted code. The update does not use `sudo`. After a failed persistent update, run `skills-manager` to reuse the saved collection. Add `--skills-dir /absolute/path/to/skills` only for an intentional one-folder override. See the [security policy](SECURITY.md#application-and-cli-updates) for details.

## Development

Clone the repository only to work on the code. A clone is not required to run the app.

```sh
git clone https://github.com/ederheisler/skills-manager.git
cd skills-manager
npm ci
node dist/cli.js
```

For development, use `npm run dev`. Rebuild with `npm run build` after changing the source.

Run `npm test` before opening a pull request. The Release workflow runs on pushes to `main` and publishes new manifest versions. No hosted build or test checks run.

## Using the app safely

Onboarding adopts existing folders in place. It never moves, merges, or links folders. A missing folder can open read-only without being created. A linked folder requires approval of its resolved target. A skill link does not authorize writes to its target, even when that target is another configured folder.

Completed setup is saved in `$XDG_CONFIG_HOME/skills-manager/config.json` when `XDG_CONFIG_HOME` is absolute. Otherwise, the path is `~/.config/skills-manager/config.json`. Existing one-folder setup becomes a collection with that same folder and install destination. Later launches recheck each physical folder before reusing it. Changed folders require fresh selection.

The browse list identifies each skill's location. Enable, disable, remove, and update act in that entry's folder. Each folder keeps its own disabled entries and managed tracking. A failure in one folder does not prevent actions in the others.

The `skills` CLI keeps an active catalog, its record of installed skills. Disable and remove clear the selected record after its last active agent copy disappears. Disable saves the original CLI source record for re-enable. Other active copies keep their shared record. Upstream repository locks stay read-only.

Disabled skills still receive CLI checks, updates, and reviewed replacements from their saved source. Re-enable restores the saved record without inventing source or version data. A conflicting record stops the action instead of replacing another installation's tracking.

Before installation, the review shows `Install to`. Press `c` in search results or the review to choose another configured folder, including one hidden from browsing. You can choose a destination before preparing an unavailable default. Use Space to select multiple destinations explicitly. The default selects only one folder. Each destination runs separately, and partial failures remain visible. Successful destinations are not rolled back when another fails.

Onboarding does not create Git state, rewrite installer locks, or ask about Git. Git view uses one active skills folder and its repository at a time. File changes and local commits stay within that folder. The app never initializes Git, commits, changes a remote, or pushes automatically. Review dialogs default to cancellation.

Push is an explicit action in Git view. It sends branch history for the whole repository, including commits outside the selected skills directory. Review the repository, destination, and history before approving a push. Push does not include uncommitted changes.

The underlying `skills` CLI is the backend for discovery, installation, update checks, and updates. The app uses its `find`, `add`, `check`, and `update` commands; it does not independently decide which versions need updating. Known sources are checked in the background on startup and refresh. Checks do not install updates.

The middle footer row right-aligns action messages, update checks, and background notices; shortcuts appear above it and the selected directory below. It shows available updates and source-associated skills that could not be checked. Local skills without a recorded source are excluded. While checks run, it shows `Checking skill updates…`. Available skills have a list marker; unavailable checks retain the affected skill and reason.

Press `u` to update the selected skill or `p` to update tracked skills in the visible folders immediately. Neither shortcut asks for confirmation or displays the full skill. The CLI performs each folder's update and generates its tracking. The app confines the operation and publishes those results while preserving unrelated entries. Installations and replacements still require review.

Press `?` for help in the current view. In browse mode, `x` opens Application updates and appears immediately before `?`. Git controls and repository status appear in Git view, not the browse footer. Shortcuts use Option on macOS and Alt on Linux.

The browse source filter offers All, From a repo, and Local. Local includes skills without a recorded remote association. It does not mean that you authored them.

The separate state filter starts at Enabled. Press `e` to cycle through Disabled, All, and back to Enabled. Source All includes every source category, but still respects the state filter, search, and folder visibility.

In the skill list, ◉ means enabled, ○ means disabled, and ! means missing. ⎇ marks a repository source. No source marker means local. No special font is required. Up and Down keep the selected skill visible and stop at the ends of the list.

Local browsing works without network access, though background skill update checks can be unavailable. Automatic app and CLI update checks require the separate opt-ins described above. Search, remote installation, fetch, pull, and push require explicit actions. Remote preparation runs behind an operating-system boundary, not a general-purpose hostile-code sandbox. Do not edit or move files, or run Git commands, concurrently with an app action.

Local file and Git safeguards run inside the TypeScript app, not an operating-system confinement boundary. They check approved roots, normalized paths, links, stale previews, and recovery state. They do not protect against hostile concurrent filesystem or Git changes.

See the [security policy](https://github.com/ederheisler/skills-manager/blob/main/SECURITY.md) for file operations, remote actions, privacy, recovery, and vulnerability reporting.

## More information

- [Release plan and test evidence](https://github.com/ederheisler/skills-manager/blob/main/docs/superpowers/plans/2026-11-03-portable-open-source-release.md#release-completion)
- [Product decisions](https://github.com/ederheisler/skills-manager/blob/main/docs/decisions/README.md) and the [historical design](https://github.com/ederheisler/skills-manager/blob/main/docs/superpowers/specs/2026-09-16-skills-manager-design.md)
- [MIT license](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES)
