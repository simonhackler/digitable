# Rules job entry points

`import ./packages/rules-jobs { inherit pkgs; }` returns four Nix derivations.
Start each `$out/bin/job` once, with an empty environment and only its read-only
closure. The launcher owns isolation, deadlines, resource limits and cleanup.
The broker must check exit status, output length and EOF, even for the runner:
the game can write directly to stdout.

Each input starts with a big-endian unsigned 32-bit JSON byte count, then that
many UTF-8 bytes. For the three publication jobs, the rest of stdin is one raw
attachment, and stdout is the raw result:

| Job      | JSON                       | Attachment → result                                                                                                                                 |
| -------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build`  | `{files:[{path,bytes},…]}` | `game.ts` and `setup/setup.generated.ts` concatenated in list order → self-contained ES module exporting the default `createRuntime(game)` instance |
| `decode` | `{width,height}`           | static WebP → tightly packed RGBA8, top row first                                                                                                   |
| `encode` | `{width,height}`           | exactly `4 * width * height` bytes → WebP, fixed quality 85                                                                                         |

Build dependencies are fetched at Nix realization. Publication uses a virtual
source tree with strict TypeScript checking, then bundles offline. Export
`game` or a default game. For Western Draft, use `./setup/setup.generated`
instead of the old workspace setup import.

`run` imports the verified module mounted at `/game.js`. Send only the framed
`{v:1,op,input}` and EOF. It returns one length-prefixed JSON result. Map
preflight to `initialize` before launching. See [protocol v1](../../plans/rules-submissions.md).

## Linux process test

With submodules initialized and workspace dependencies installed:

```sh
devenv shell -- bun run build:engine
devenv shell -- bun packages/rules-jobs/test.ts
```

The test uses unprivileged user namespaces and Bubblewrap to exercise the exact
job closures offline, and compares fresh Deno processes with uninterrupted Bun.
The separate NixOS test covers the production broker and gVisor boundary.
