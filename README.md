# Digitable

Digitable is a free and open source board game engine.

[![Discord](https://img.shields.io/badge/Discord-Join%20Chat-5865F2?logo=discord&logoColor=white)](https://discord.gg/sasxJ5MRWX)

Try it out at: https://digitable.ink/

## Design philosphy

- Open source. There are a lot of reasons for this. Me personally I only use open source software and want board game design software to be open as well.
- (almost) Everything is files. A great writeup of this philosophy: https://stephango.com/file-over-app
- Made for everyone. Digitable should be used by designers creating their first prototype and professionals working on their 100th game.
- Support the whole game design lifecycle. The goals is to be able to create the first prototype and continously refine it in digitable until it is sent off to the printer.

## Local projects and sharing

Projects work offline. On first open, Automerge Repo v3 builds new history from your authoring
files in `.automerge/v3/`. Older checkpoints, branches and sharing links do not carry over.

Sign in and select **Share project → Enable cloud sync** to sync a private project.
**Create invitation** gives one signed-in editor access to the project and its history.
Each link works once and expires in 24 hours. Removing an editor stops future sync;
it cannot erase existing local copies. **Stop sharing** disconnects the project and
revokes all editors and unused invitations.

## Deck files and recovery

Deck discovery recognizes `components/<name>/front.svg`, `back.svg`, and `data.csv`.
A directory containing only notes or other extra files does not create a deck.
Deleting a deck preserves those extra files.

When a shared deletion or replacement conflicts with an external file edit, the local edit is
preserved under `.automerge/v3/recovery/<file-id>/<content-hash>/<original-path>` before cleanup.
These recovery copies stay on that device and are not synchronized. To recover one, copy it into
a new deck's folder. Interrupted deletion or rename cleanup resumes when the project is reopened.

## Developing

The rules engine is a pinned Git submodule and Bun workspace. After cloning or
updating a worktree, run:

```sh
git submodule update --init
devenv shell -- bun install --frozen-lockfile
```

Starting the app or game server builds `boardgame.io`. To rebuild JavaScript and
declarations after engine edits, run `devenv shell -- bun run build:engine`.
Push engine changes in its own repository before committing the new submodule pin here.

Choose a stack with `devenv up`:

| Command                     | Starts                                                     |
| --------------------------- | ---------------------------------------------------------- |
| `devenv up`                 | Full stack: Studio, app, sync server, game server and docs |
| `devenv up studio`          | Studio only                                                |
| `devenv up app`             | App and sync server                                        |
| `devenv up app game-server` | App, sync server and game server                           |

All four start PostgreSQL and the branch proxy. App modes also start Garage and build
svgcanvas. Use the printed Studio URL for `/` or the Frontend URL for `/app`.

In devenv, opening `/app` signs you in as Demo User 1 if you're signed out. Use `/app?player=2`
in a separate browser profile for Demo User 2. Direct links such as `/app/games` skip auto-login.
To test manual sign-in and sign-up, start the full stack with `DEV_AUTO_LOGIN=false devenv up`
so Studio serves those pages.

Add `-d` to run in the background. Run `devenv down` before switching stacks.

### Local multiplayer

On x86-64 Linux with KVM, `devenv up` and `devenv up app game-server` automatically
start the `rules` process. Only the sandbox runs in a VM. The app uses your usual
branch URL, accounts, projects, database and Garage bucket. The first start builds
the VM image; subsequent starts reuse it. Check `devenv processes logs rules` for
`rules isolation ready`.

To publish as the project owner, choose **Share project → Enable cloud sync**, then
**Playtests → Create Playtest → Play mode → Rules-based**. Keep the tab open until
the build is queued. After editing rules, publish again to get a new invitation.
Referenced source images can total up to 32 MiB. The browser renders smaller
WebPs for play, with a separate 8 MiB limit for the finished artwork.

On other platforms or without `/dev/kvm`, local play and freeform multiplayer still
work. To skip the sandbox explicitly (for example, if you lack KVM permissions),
use `DEV_RULES=false devenv up`. Use the same setting when running browser tests.

With `devenv up app game-server` running, use a second terminal:

```sh
devenv shell -- multiplayer
```

This opens two Chromium windows with separate demo accounts. Each player's browser profile
persists under `.devenv/state/multiplayer/`. To open the same playtest in both windows, pass
its local invite URL: `devenv shell -- multiplayer '<invite-url>'`.

## Code quality

Run project commands inside devenv:

```sh
devenv shell -- bun run format
devenv shell -- bun run format:check
devenv shell -- bun run lint
devenv shell -- bun run check
```

- **Lint:** `lint` runs the standard Oxlint CLI followed by `lint:svelte`, a standard ESLint command limited to Svelte files. Storybook's JS rules run in Oxlint. `lint:ci` caches the ESLint portion, as used by `devenv test`. Staged-file hooks invoke Oxlint and ESLint separately with the relevant filenames. For a focused run, use `bun run oxlint <paths>` or `bun run eslint <svelte-paths>`.
- **Types:** `svelte-check` retains the app's complete Svelte/TypeScript checks. Rust-based `tsrs` checks game-server and sync-server without emitting files. This adds server checks to the previous app-only root command; it does not claim to type-check every workspace.
- **Formatting:** `format` is the standard `oxfmt` command; `format:check` is `oxfmt --check`. Oxfmt handles file discovery and ignores directly, with no custom wrapper. Staged-file hooks, CI, and jsrepo-generated components also use Oxfmt. `.oxfmtrc.json` preserves tabs, single quotes, no trailing commas, 100-column wrapping, and Tailwind class sorting, with Svelte enabled. Game assets, the SVG-edit submodule, build outputs, and generated Paraglide code are excluded. Pass file paths to scope either command.

CI and git hooks use these same commands through `devenv.nix`. Formatting and linting configuration lives in `.oxfmtrc.json`, `.oxlintrc.json`, and `eslint.config.js`. `eslint-config-prettier` only disables conflicting ESLint style rules; the standalone Prettier formatter is not installed.
