{
  pkgs,
  bun,
}: let
  inherit (pkgs) lib;
  root = ../.;
  manifest = builtins.fromJSON (builtins.readFile ../package.json);
  # Include only tracked files, even when building from a developer checkout.
  files = lib.fileset;
  source = files.intersection (files.gitTrackedWith {recurseSubmodules = true;} root) (files.unions [
    ../bun.lock
    ../package.json
    ../tsconfig.json
    ../boardgame.io
    ../packages
    ../projects/western-cards/package.json
    ../projects/western-cards/game.ts
    ../projects/western-cards/setup/setup.generated.ts
    ../svgedit/bun.lock
    ../svgedit/package.json
    ../svgedit/packages/react-test/package.json
    ../svgedit/packages/svgcanvas
  ]);
  manifests = files.toSource {
    inherit root;
    fileset = files.intersection source (files.fileFilter (f: builtins.elem f.name ["package.json" "bun.lock"]) root);
  };
  # Preserve Bun's relative workspace links by installing in the same directory
  # layout used by both the build and the installed application.
  dependencies = production: hash:
    pkgs.runCommand "digitable-${
      if production
      then "runtime"
      else "build"
    }-deps-${builtins.substring 0 12 (baseNameOf manifests)}" {
      nativeBuildInputs = [bun];
      outputHashMode = "recursive";
      outputHash = hash;
    } ''
      export HOME="$TMPDIR"
      mkdir "$out"
      cp -r ${manifests}/. "$out/"
      chmod -R u+w "$out"
      cd "$out"
      bun install --ignore-scripts --frozen-lockfile ${lib.optionalString production "--production"}
      # Bun races when hoisting fallback versions and linking transitive CLIs.
      # Retain only the runtime lookups needed by Drizzle and Colyseus.
      find node_modules/.bun -type d -name .bin -prune -exec rm -rf {} +
      ${
        if production
        then ''
          find node_modules/.bun/node_modules -type l \
            ! -name pg ! -name drizzle-orm ! -path '*/@colyseus/better-call' -delete
        ''
        else ''
          (cd svgedit && bun install --ignore-scripts --frozen-lockfile)
          rm -rf node_modules/.bun/node_modules
        ''
      }
    '';
  buildDeps = dependencies false "sha256-R1n1gY/K50b20oh+sfljEFYF3vjgrb/QmQDuCA0azNA=";
  runtimeDeps = dependencies true "sha256-+i+l/FVwcDBw8URpF8ILz2FzLNzbxK4pE55sv8SAHoQ=";
in
  assert lib.assertMsg (manifest.packageManager == "bun@${bun.version}") "Update the deployment Bun pin to ${manifest.packageManager}";
    pkgs.stdenvNoCC.mkDerivation {
      name = "digitable";
      src = files.toSource {
        inherit root;
        fileset = source;
      };
      nativeBuildInputs = [bun pkgs.nodejs];
      dontConfigure = true;
      dontFixup = true;
      buildPhase = ''
        export HOME="$TMPDIR" CI=1
        export BETTER_AUTH_URL=http://localhost BETTER_AUTH_SECRET=build-only-placeholder-not-a-credential
        cp -a ${buildDeps}/. .
        chmod -R u+w .
        patchShebangs --build node_modules svgedit/node_modules
        bun run build:engine
        (cd svgedit && ./node_modules/.bin/vite build packages/svgcanvas)
        (cd packages/sync-server && ./node_modules/.bin/tsc)
        (cd packages/app && NODE_OPTIONS=--max-old-space-size=8192 ./node_modules/.bin/vite build)
        (cd packages/studio && ./node_modules/.bin/vite build)
      '';
      installPhase = ''
        # Reuse the large dependency store across deploys. Keep workspace links local.
        mkdir -p "$out/node_modules"
        cp -a ${runtimeDeps}/{package.json,boardgame.io,packages,projects,svgedit} "$out/"
        cp -a ${runtimeDeps}/node_modules/* "$out/node_modules/"
        ln -s ${runtimeDeps}/node_modules/.bun "$out/node_modules/.bun"
        chmod -R u+w "$out"
        cp -r --parents boardgame.io/dist svgedit/packages/svgcanvas/dist \
          packages/{app,studio,sync-server}/build packages/{game-server,auth,db,rules-runtime,table,svgeditor}/src \
          packages/game-server/tsconfig.json packages/db/{drizzle.config.ts,migrations} packages/studio/src/lib/legal \
          projects/western-cards/{game.ts,setup/setup.generated.ts} "$out/"
        broken=$(find "$out" -xtype l -print -quit)
        test -z "$broken" || { echo "Broken dependency: $broken"; exit 1; }
      '';
    }
