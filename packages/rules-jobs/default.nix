{pkgs}: let
  # Avoid hasInfix's whole-string regex: bun.lock exceeds the evaluator stack.
  lock = builtins.readFile ../../bun.lock;
  locked = text: builtins.replaceStrings [text] [""] lock != lock;
  # Only these dependencies of the headless reducer have runtime imports.
  # Fetch the locked tarballs during Nix realization, without install scripts.
  dependency = name: version: hash: let
    src = pkgs.fetchurl {
      url = "https://registry.npmjs.org/${name}/-/${name}-${version}.tgz";
      inherit hash;
    };
  in
    assert locked ''"${name}@${version}"'';
    assert locked hash; ''
      mkdir -p node_modules/${name}
      tar xzf ${src} --strip-components=1 -C node_modules/${name}
    '';

  # Precompile the trusted dependency graph. Splitting keeps a single copy of
  # shared engine state when the game and runtime import the same modules.
  libraries =
    pkgs.runCommand "rules-libraries" {
      nativeBuildInputs = [pkgs.esbuild pkgs.typescript];
    } ''
      ${dependency "immer" "11.2.15" "sha512-KbRz5Jw/RH4d3OYZrRLqoSLS6E7/8HP2MN31oxO9ZnLaWgEEHIyR7cByB+JbfTCrir4m3CYsP079x5FVYMN7ug=="}
      ${dependency "lodash.isplainobject" "4.0.6" "sha512-oSXzaWypCMHkPC3NvBEaPHf0KsA5mvPrOPgQWDsbg8n7orZ290M0BmC/jgRZ4vcJ6DTAhjrsSYgdsW/F+MFOBA=="}
      ${dependency "rfc6902" "5.5.0" "sha512-YB4sZ1yAb66eler5izrC0Y8RKE43HWViKhlYJDNRAj6JDep+Tq88llap1uJr1FUR09+Nj46pne8z/LYcTr/2eA=="}
      mkdir engine
      cp -r ${../../boardgame.io/src} engine/src
      cp -r ${../../boardgame.io/packages} engine/packages
      cp -r ${../rules-runtime/src} runtime
      cp -r ${../table/src} table
      echo "export { TurnOrder } from './engine/packages/core';" > main.ts
      echo "export type * from './engine/src/types';" >> main.ts
      cat > internal.ts <<'EOF'
      export { InitializeGame } from './engine/src/core/initialize';
      export { ProcessGameConfig } from './engine/src/core/game';
      export { CreateGameReducer } from './engine/src/core/reducer';
      EOF
      cat > tsconfig.json <<'EOF'
      {
        "compilerOptions": {
          "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler",
          "strict": true, "declaration": true, "emitDeclarationOnly": true,
          "noCheck": true, "paths": {
            "boardgame.io": ["./main.ts"],
            "boardgame.io/core": ["./engine/packages/core.ts"],
            "boardgame.io/internal": ["./internal.ts"],
            "@svg-table/table": ["./table/index.ts"]
          }
        },
        "files": ["runtime/index.ts", "table/setup.ts"]
      }
      EOF
      tsc --outDir "$out/types"
      esbuild runtime/index.ts main.ts engine/packages/core.ts table/index.ts table/setup.ts \
        --bundle --splitting --format=esm --target=es2022 --outdir="$out/js" \
        --define:process.env.NODE_ENV='"production"'
    '';

  wrapper = name: script:
    pkgs.runCommand "rules-${name}" {
      nativeBuildInputs = [pkgs.makeBinaryWrapper pkgs.esbuild];
    } ''
      mkdir -p "$out/bin" protocol
      cp ${../rules-protocol/src/json.ts} protocol/json.ts
      cp ${../rules-protocol/src/schema.ts} protocol/schema.ts
      echo "export * from './protocol/json'; export * from './protocol/schema';" | \
        esbuild --bundle --format=esm --outfile="$out/protocol.mjs"
      ${script}
    '';
  image = name:
    pkgs.runCommand "rules-${name}" {
      nativeBuildInputs = [pkgs.stdenv.cc];
      buildInputs = [pkgs.jansson pkgs.libwebp];
    } ''
      mkdir -p "$out/bin"
      $CC -std=c11 -O2 -Wall -Wextra -Werror -D${pkgs.lib.toUpper name} \
        ${./image.c} -o "$out/bin/job" -ljansson -lwebp \
        ${pkgs.lib.optionalString (name == "decode") "-lwebpdemux"}
    '';
in {
  build = wrapper "build" ''
    # Build the JS API from the very same source as the pinned Go binary.
    esbuild ${pkgs.esbuild.src}/lib/npm/node.ts --bundle --platform=node \
      --define:WASM=false --define:ESBUILD_VERSION='"${pkgs.esbuild.version}"' \
      --external:esbuild --outfile="$out/node_modules/esbuild/index.js"
    ln -s ${pkgs.typescript}/lib/node_modules/typescript "$out/node_modules/typescript"
    ln -s ${libraries} "$out/libraries"
    cp ${./build.mjs} "$out/build.mjs"
    makeBinaryWrapper ${pkgs.nodejs}/bin/node "$out/bin/job" \
      --set ESBUILD_BINARY_PATH ${pkgs.esbuild}/bin/esbuild \
      --set GOMAXPROCS 1 \
      --add-flags "--max-old-space-size=640 $out/build.mjs"
  '';

  run = wrapper "run" ''
    cp ${./run.mjs} "$out/run.mjs"
    makeBinaryWrapper ${pkgs.deno}/bin/deno "$out/bin/job" \
      --set DENO_NO_UPDATE_CHECK 1 --set DENO_DIR /tmp/deno --set DENO_JOBS 1 \
      --add-flags "run --quiet --no-prompt --no-config --no-lock --no-npm --no-remote --cached-only --no-code-cache" \
      --add-flags "--deny-read --deny-write --deny-net --deny-env --deny-run --deny-ffi --deny-sys --deny-import" \
      --add-flags "--v8-flags=--max-old-space-size=128 $out/run.mjs"
  '';

  decode = image "decode";
  encode = image "encode";
}
