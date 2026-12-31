{
  description = "Digitable studio server for install, VM testing, and deploy-rs";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-25.11";
    bun-nixpkgs.url = "github:NixOS/nixpkgs/b86751bc4085f48661017fa226dee99fab6c651b";
    deploy-rs.url = "github:serokell/deploy-rs";
    deploy-rs.inputs.nixpkgs.follows = "nixpkgs";
    disko.url = "github:nix-community/disko";
    disko.inputs.nixpkgs.follows = "nixpkgs";

    sops-nix = {
      url = "github:Mic92/sops-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = inputs @ {
    self,
    nixpkgs,
    deploy-rs,
    disko,
    sops-nix,
    ...
  }: let
    system = "x86_64-linux";
    lib = nixpkgs.lib;
    pkgs = import nixpkgs {inherit system;};
    bunPkgs = import inputs."bun-nixpkgs" {inherit system;};
    packageJson = builtins.fromJSON (builtins.readFile ../../package.json);
    expectedBunVersion = lib.removePrefix "bun@" packageJson.packageManager;
    bunPackage = assert lib.assertMsg (bunPkgs.bun.version == expectedBunVersion) "Deploy Bun ${bunPkgs.bun.version} does not match package.json ${packageJson.packageManager}"; bunPkgs.bun;
    repoRoot = builtins.toString ../..;
    repoRootPath = /. + repoRoot;
    adminPublicKeys = [
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAID3iigCfo016qrs9rlsr6uISm/3x6nOa5b66FcwjnnRF simonhackler@gmail.com"
    ];
    studioProdDomain = "digitable.ink";

    studioInstallDomain = let
      envDomain = builtins.getEnv "STUDIO_DOMAIN";
    in
      if envDomain == ""
      then "localhost"
      else envDomain;

    studioPort = 3000;
    appPort = 3001;
    gameServerPort = 3002;
    syncServerPort = 3003;
    gameServerPublicPort = 2567;

    workspacePackageDirs = [
      "boardgame.io"
      "packages/app"
      "packages/auth"
      "packages/db"
      "packages/docs"
      "packages/game-server"
      "packages/project"
      "packages/rules-protocol"
      "packages/rules-runtime"
      "packages/sync-server"
      "packages/svgeditor"
      "packages/studio"
      "packages/table"
      "projects/western-cards"
      "svgedit"
      "svgedit/packages/svgcanvas"
    ];

    sourceParentDirs = [
      ""
      "packages"
      "projects"
      "projects/western-cards"
      "projects/western-cards/setup"
      "svgedit"
      "svgedit/packages"
    ];

    mkSource = {
      name,
      dirs ? [],
      files ? [],
      parentDirs ? sourceParentDirs,
    }:
      builtins.path {
        path = repoRootPath;
        inherit name;
        filter = path: type: let
          rel = lib.removePrefix "${repoRoot}/" (toString path);
          parts = lib.splitString "/" rel;
          isSourcePath =
            builtins.any
            (dir: rel == dir || lib.hasPrefix "${dir}/" rel)
            dirs;
          isSourceParent = builtins.elem rel parentDirs;
          isSourceFile = builtins.elem rel files;
        in
          (isSourceFile || isSourceParent || isSourcePath)
          && !(builtins.any (part: builtins.elem part [
            ".git"
            ".svelte-kit"
            "build"
            "node_modules"
          ])
          parts);
      };

    dependencySource = mkSource {
      name = "digitable-dependency-source";
      parentDirs =
        sourceParentDirs
        ++ workspacePackageDirs
        ++ [
          "svgedit/packages/react-test"
        ];
      files = [
        "bun.lock"
        "package.json"
        "svgedit/bun.lock"
        "svgedit/packages/react-test/package.json"
      ] ++ map (dir: "${dir}/package.json") workspacePackageDirs;
    };

    rulesFiles = [
      "projects/western-cards/package.json"
      "projects/western-cards/game.ts"
      "projects/western-cards/setup/setup.generated.ts"
    ];

    runtimeWorkspaceSource = mkSource {
      name = "digitable-runtime-workspace-source";
      dirs = [
        "packages/auth"
        "packages/db"
        "packages/project"
        "packages/rules-protocol"
        "packages/rules-runtime"
        "packages/svgeditor"
        "packages/table"
      ];
      files = rulesFiles ++ [
        "package.json"
        "svgedit/package.json"
      ];
    };

    svgcanvasSource = mkSource {
      name = "digitable-svgcanvas-source";
      dirs = [
        "svgedit/packages/svgcanvas"
      ];
      files = [
        "svgedit/package.json"
      ];
    };

    gameServerSource = mkSource {
      name = "digitable-game-server-source";
      dirs = [
        "packages/db"
        "packages/game-server"
        "packages/rules-protocol"
        "packages/rules-runtime"
        "packages/table"
      ];
      files = rulesFiles ++ [
        "package.json"
        "tsconfig.json"
      ];
    };

    syncServerSource = mkSource {
      name = "digitable-sync-server-source";
      dirs = [
        "packages/project"
        "packages/svgeditor"
        "packages/sync-server"
      ];
      files = [
        "package.json"
        "tsconfig.json"
      ];
    };

    appSource = mkSource {
      name = "digitable-app-source";
      parentDirs = sourceParentDirs ++ ["packages/sync-server"];
      dirs = [
        "packages/app"
        "packages/auth"
        "packages/db"
        "packages/game-server"
        "packages/project"
        "packages/rules-protocol"
        "packages/rules-runtime"
        "packages/svgeditor"
        "packages/table"
      ];
      files = rulesFiles ++ [
        "bun.lock"
        "package.json"
        "tsconfig.json"
        "packages/sync-server/tsconfig.json"
        "svgedit/package.json"
      ];
    };

    studioWebSource = mkSource {
      name = "digitable-studio-web-source";
      dirs = [
        "packages/auth"
        "packages/db"
        "packages/studio"
      ];
      files = [
        "bun.lock"
        "package.json"
      ];
    };

    dependencySourceFingerprint =
      builtins.substring 0 12
      (builtins.hashString "sha256" (
        builtins.unsafeDiscardStringContext (toString dependencySource)
      ));

    bunDependencies = pkgs.stdenv.mkDerivation {
      pname = "digitable-bun-dependencies";
      version = "0.0.1-${dependencySourceFingerprint}";
      src = dependencySource;

      nativeBuildInputs = [
        bunPackage
        pkgs.nodejs
        pkgs.python3
      ];

      dontConfigure = true;
      dontBuild = true;
      dontFixup = true;
      outputHashAlgo = "sha256";
      outputHashMode = "recursive";
      outputHash = "sha256-UfN/QStDReyGI1Y3x6XUlmcurzb04hReCdJqlIuR2es=";

      installPhase = ''
        runHook preInstall

        export HOME="$TMPDIR"
        export XDG_CACHE_HOME="$TMPDIR/.cache"

        bun install --frozen-lockfile --ignore-scripts
        (cd svgedit && bun install --frozen-lockfile --ignore-scripts)
        # Jest installs two npm aliases for react-is. Bun races their shared
        # fallback link; keep the version used to hash this closure.
        ln -sfn ../react-is@19.3.1/node_modules/react-is node_modules/.bun/node_modules/react-is
        rm -f node_modules/studio node_modules/boardgame-server
        rm -f node_modules/@svg-table/app node_modules/@svg-table/auth node_modules/@svg-table/db
        rm -f node_modules/@svg-table/svgeditor node_modules/@svg-table/sync-server
        rm -f node_modules/@svgedit/svgcanvas
        find node_modules -xtype l -delete

        mkdir -p "$out"
        cp -a node_modules "$out/node_modules"
        for packageDir in ${lib.escapeShellArgs workspacePackageDirs}; do
          if [ -d "$packageDir/node_modules" ]; then
            mkdir -p "$out/$packageDir"
            cp -a "$packageDir/node_modules" "$out/$packageDir/node_modules"
          fi
        done

        runHook postInstall
      '';
    };

    runtimeBunDependencies = pkgs.stdenv.mkDerivation {
      pname = "digitable-runtime-bun-dependencies";
      version = "0.0.1-${dependencySourceFingerprint}";
      src = dependencySource;

      nativeBuildInputs = [
        bunPackage
        pkgs.nodejs
        pkgs.python3
      ];

      dontConfigure = true;
      dontBuild = true;
      dontFixup = true;
      outputHashAlgo = "sha256";
      outputHashMode = "recursive";
      outputHash = "sha256-Yd0+cvRD5mS2H2tyTIzVzpvsaDgt9CXGnkfykmA2L88=";

      installPhase = ''
        runHook preInstall

        export HOME="$TMPDIR"
        export XDG_CACHE_HOME="$TMPDIR/.cache"

        bun install --production --frozen-lockfile --ignore-scripts
        rm -f node_modules/studio node_modules/boardgame-server
        rm -f node_modules/@svg-table/app node_modules/@svg-table/auth node_modules/@svg-table/db
        rm -f node_modules/@svg-table/svgeditor node_modules/@svg-table/sync-server
        rm -f node_modules/@svgedit/svgcanvas
        find node_modules -xtype l -delete

        mkdir -p "$out"
        cp -a node_modules "$out/node_modules"
        for packageDir in ${lib.escapeShellArgs workspacePackageDirs}; do
          if [ -d "$packageDir/node_modules" ]; then
            mkdir -p "$out/$packageDir"
            cp -a "$packageDir/node_modules" "$out/$packageDir/node_modules"
          fi
        done

        runHook postInstall
      '';
    };

    setupNodeModules = {
      packageNodeModuleDirs ? [],
      linkRootWorkspaces ? true,
    }: ''
      cp -a ${bunDependencies}/node_modules ./node_modules
      chmod -R u+w ./node_modules
      for packageDir in ${lib.escapeShellArgs packageNodeModuleDirs}; do
        if [ -d "${bunDependencies}/$packageDir/node_modules" ]; then
          mkdir -p "$packageDir"
          cp -a "${bunDependencies}/$packageDir/node_modules" "$packageDir/node_modules"
          chmod -R u+w "$packageDir/node_modules"
        fi
      done
      ${lib.optionalString linkRootWorkspaces ''
        rm -f node_modules/studio node_modules/boardgame-server
        rm -f node_modules/@svg-table/app node_modules/@svg-table/auth node_modules/@svg-table/db
        rm -f node_modules/@svg-table/svgeditor node_modules/@svg-table/sync-server
        rm -f node_modules/@svgedit/svgcanvas
        ln -s ../packages/studio node_modules/studio
        ln -s ../packages/game-server node_modules/boardgame-server
        mkdir -p node_modules/@svg-table
        ln -s ../../packages/app node_modules/@svg-table/app
        ln -s ../../packages/auth node_modules/@svg-table/auth
        ln -s ../../packages/db node_modules/@svg-table/db
        ln -s ../../packages/svgeditor node_modules/@svg-table/svgeditor
        ln -s ../../packages/sync-server node_modules/@svg-table/sync-server
        mkdir -p node_modules/@svgedit
        ln -s ../../svgedit/packages/svgcanvas node_modules/@svgedit/svgcanvas
      ''}
      patchShebangs node_modules
      for packageDir in ${lib.escapeShellArgs packageNodeModuleDirs}; do
        if [ -d "$packageDir/node_modules" ]; then
          patchShebangs "$packageDir/node_modules"
        fi
      done
    '';

    svgcanvasPackage = pkgs.stdenv.mkDerivation {
      pname = "digitable-svgcanvas";
      version = "0.0.1";
      src = svgcanvasSource;

      nativeBuildInputs = [
        pkgs.nodejs
      ];

      dontConfigure = true;

      buildPhase = ''
        runHook preBuild

        export HOME="$TMPDIR"
        export XDG_CACHE_HOME="$TMPDIR/.cache"
        export CI=1

        ${setupNodeModules {
        packageNodeModuleDirs = [
          "svgedit"
          "svgedit/packages/svgcanvas"
        ];
        linkRootWorkspaces = false;
      }}

        (cd svgedit/packages/svgcanvas && ../../node_modules/.bin/vite build)

        runHook postBuild
      '';

      installPhase = ''
        runHook preInstall

        mkdir -p $out/svgedit/packages/svgcanvas
        cp svgedit/packages/svgcanvas/package.json $out/svgedit/packages/svgcanvas/package.json
        cp svgedit/packages/svgcanvas/svgcanvas.d.ts $out/svgedit/packages/svgcanvas/svgcanvas.d.ts
        cp -r svgedit/packages/svgcanvas/dist $out/svgedit/packages/svgcanvas/dist

        runHook postInstall
      '';
    };

    enginePackage = pkgs.stdenv.mkDerivation {
      pname = "digitable-boardgame-io";
      version = "0.50.2";
      src = mkSource {
        name = "digitable-engine-source";
        dirs = ["boardgame.io"];
        files = ["package.json"];
      };
      nativeBuildInputs = [bunPackage pkgs.nodejs];
      dontConfigure = true;
      buildPhase = ''
        export HOME="$TMPDIR"
        ${setupNodeModules {
          packageNodeModuleDirs = ["boardgame.io"];
          linkRootWorkspaces = false;
        }}
        (cd boardgame.io && bun run build)
      '';
      installPhase = ''
        mkdir -p "$out/boardgame.io"
        cp -r boardgame.io/{package.json,dist} "$out/boardgame.io/"
      '';
    };

    rulesWorkspaceDirs = ["boardgame.io" "packages/rules-protocol" "packages/rules-runtime" "packages/table" "projects/western-cards"];

    gameServerPackage = pkgs.stdenv.mkDerivation {
      pname = "digitable-game-server";
      version = "0.0.1";
      src = gameServerSource;

      nativeBuildInputs = [
        pkgs.nodejs
      ];

      dontConfigure = true;

      buildPhase = ''
        runHook preBuild

        export HOME="$TMPDIR"
        export XDG_CACHE_HOME="$TMPDIR/.cache"
        export CI=1

        cp -r ${enginePackage}/boardgame.io .
        chmod u+w boardgame.io
        ${setupNodeModules {
        packageNodeModuleDirs = rulesWorkspaceDirs ++ [
          "packages/db"
          "packages/game-server"
        ];
      }}

        (cd packages/game-server && ./node_modules/.bin/rimraf build && ./node_modules/.bin/tsc)

        runHook postBuild
      '';

      installPhase = ''
        runHook preInstall

        mkdir -p $out/packages/game-server
        cp packages/game-server/package.json $out/packages/game-server/package.json
        cp packages/game-server/tsconfig.json $out/packages/game-server/tsconfig.json
        cp -r packages/game-server/src $out/packages/game-server/src
        cp -r packages/game-server/build $out/packages/game-server/build

        runHook postInstall
      '';
    };

    syncServerPackage = pkgs.stdenv.mkDerivation {
      pname = "digitable-sync-server";
      version = "0.0.1";
      src = syncServerSource;

      nativeBuildInputs = [
        pkgs.nodejs
      ];

      dontConfigure = true;

      buildPhase = ''
        runHook preBuild

        export HOME="$TMPDIR"
        export XDG_CACHE_HOME="$TMPDIR/.cache"
        export CI=1

        ${setupNodeModules {
        packageNodeModuleDirs = [
          "packages/project"
          "packages/svgeditor"
          "packages/sync-server"
        ];
      }}

        (cd packages/sync-server && ./node_modules/.bin/tsc)

        runHook postBuild
      '';

      installPhase = ''
        runHook preInstall

        mkdir -p $out/packages/sync-server
        cp packages/sync-server/package.json $out/packages/sync-server/package.json
        cp packages/sync-server/tsconfig.json $out/packages/sync-server/tsconfig.json
        cp -r packages/sync-server/src $out/packages/sync-server/src
        cp -r packages/sync-server/build $out/packages/sync-server/build

        runHook postInstall
      '';
    };

    appPackage = pkgs.stdenv.mkDerivation {
      pname = "digitable-app";
      version = "0.0.1";
      src = appSource;

      nativeBuildInputs = [
        pkgs.nodejs
      ];

      dontConfigure = true;

      buildPhase = ''
        runHook preBuild

        export HOME="$TMPDIR"
        export XDG_CACHE_HOME="$TMPDIR/.cache"
        export CI=1
        export BETTER_AUTH_URL="http://localhost"
        export BETTER_AUTH_SECRET="nix-build-only"

        mkdir -p svgedit/packages
        rm -rf svgedit/packages/svgcanvas
        cp -r ${svgcanvasPackage}/svgedit/packages/svgcanvas svgedit/packages/svgcanvas

        cp -r ${enginePackage}/boardgame.io .
        chmod u+w boardgame.io
        ${setupNodeModules {
        packageNodeModuleDirs = rulesWorkspaceDirs ++ [
          "packages/app"
          "packages/auth"
          "packages/db"
          "packages/game-server"
          "packages/project"
          "packages/svgeditor"
        ];
      }}

        (cd packages/game-server && ./node_modules/.bin/rimraf build && ./node_modules/.bin/tsc)
        # Code Flow bundles TypeScript and the engine declarations alongside Pixi.
        (cd packages/app && NODE_OPTIONS=--max-old-space-size=8192 ./node_modules/.bin/vite build)

        runHook postBuild
      '';

      installPhase = ''
        runHook preInstall

        mkdir -p $out/packages/app
        cp packages/app/package.json $out/packages/app/package.json
        cp -r packages/app/build $out/packages/app/build

        runHook postInstall
      '';
    };

    studioWebPackage = pkgs.stdenv.mkDerivation {
      pname = "digitable-studio-web";
      version = "0.0.1";
      src = studioWebSource;

      nativeBuildInputs = [
        pkgs.nodejs
      ];

      dontConfigure = true;

      buildPhase = ''
        runHook preBuild

        export HOME="$TMPDIR"
        export XDG_CACHE_HOME="$TMPDIR/.cache"
        export CI=1
        export BETTER_AUTH_URL="http://localhost"
        export BETTER_AUTH_SECRET="nix-build-only"

        ${setupNodeModules {
        packageNodeModuleDirs = [
          "packages/auth"
          "packages/db"
          "packages/studio"
        ];
      }}

        (cd packages/studio && ./node_modules/.bin/vite build)

        runHook postBuild
      '';

      installPhase = ''
        runHook preInstall

        mkdir -p $out/packages/studio
        mkdir -p $out/packages/app
        mkdir -p $out/packages/game-server

        cp packages/studio/package.json $out/packages/studio/package.json
        cp -r packages/studio/build $out/packages/studio/build

        runHook postInstall
      '';
    };

    studioPackage = pkgs.stdenv.mkDerivation {
      pname = "studio";
      version = "0.0.1";
      src = runtimeWorkspaceSource;

      nativeBuildInputs = [
        bunPackage
        pkgs.nodejs
      ];

      dontConfigure = true;
      dontBuild = true;
      dontFixup = true;

      installPhase = ''
        runHook preInstall

        mkdir -p $out/packages/studio
        mkdir -p $out/packages/app
        mkdir -p $out/packages/game-server
        mkdir -p $out/packages/sync-server

        cp ${studioWebPackage}/packages/studio/package.json $out/packages/studio/package.json
        cp -r ${studioWebPackage}/packages/studio/build $out/packages/studio/build
        cp ${appPackage}/packages/app/package.json $out/packages/app/package.json
        cp -r ${appPackage}/packages/app/build $out/packages/app/build
        cp -r packages/auth $out/packages/auth
        cp -r packages/db $out/packages/db
        cp -r packages/project $out/packages/project
        cp -r packages/rules-protocol $out/packages/rules-protocol
        cp -r packages/rules-runtime $out/packages/rules-runtime
        cp -r packages/table $out/packages/table
        cp -r projects $out/projects
        cp -r ${enginePackage}/boardgame.io $out/boardgame.io
        chmod u+w $out/boardgame.io
        cp ${gameServerPackage}/packages/game-server/package.json $out/packages/game-server/package.json
        cp ${gameServerPackage}/packages/game-server/tsconfig.json $out/packages/game-server/tsconfig.json
        cp -r ${gameServerPackage}/packages/game-server/src $out/packages/game-server/src
        cp -r ${gameServerPackage}/packages/game-server/build $out/packages/game-server/build
        cp ${syncServerPackage}/packages/sync-server/package.json $out/packages/sync-server/package.json
        cp ${syncServerPackage}/packages/sync-server/tsconfig.json $out/packages/sync-server/tsconfig.json
        cp -r ${syncServerPackage}/packages/sync-server/src $out/packages/sync-server/src
        cp -r ${syncServerPackage}/packages/sync-server/build $out/packages/sync-server/build
        cp -r packages/svgeditor $out/packages/svgeditor
        mkdir -p $out/svgedit/packages
        cp svgedit/package.json $out/svgedit/package.json
        cp -r ${svgcanvasPackage}/svgedit/packages/svgcanvas $out/svgedit/packages/svgcanvas
        chmod -R u+w $out/svgedit/packages/svgcanvas

        cp -as ${runtimeBunDependencies}/node_modules $out/node_modules
        find $out/node_modules -type d -exec chmod u+w {} +
        rm -f $out/node_modules/studio $out/node_modules/boardgame-server
        rm -f $out/node_modules/@svg-table/app $out/node_modules/@svg-table/auth $out/node_modules/@svg-table/db
        rm -f $out/node_modules/@svg-table/svgeditor $out/node_modules/@svg-table/sync-server
        rm -f $out/node_modules/@svgedit/svgcanvas
        ln -s ../packages/studio $out/node_modules/studio
        ln -s ../packages/game-server $out/node_modules/boardgame-server
        mkdir -p $out/node_modules/@svg-table
        ln -s ../../packages/app $out/node_modules/@svg-table/app
        ln -s ../../packages/auth $out/node_modules/@svg-table/auth
        ln -s ../../packages/db $out/node_modules/@svg-table/db
        ln -s ../../packages/svgeditor $out/node_modules/@svg-table/svgeditor
        ln -s ../../packages/sync-server $out/node_modules/@svg-table/sync-server
        mkdir -p $out/node_modules/@svgedit
        ln -s ../../svgedit/packages/svgcanvas $out/node_modules/@svgedit/svgcanvas

        for packageDir in ${lib.escapeShellArgs workspacePackageDirs}; do
          if [ -d "${runtimeBunDependencies}/$packageDir/node_modules" ]; then
            mkdir -p "$out/$packageDir"
            # Keep Bun's relative links pointing at the packaged workspaces.
            cp -a "${runtimeBunDependencies}/$packageDir/node_modules" "$out/$packageDir/node_modules"
            find "$out/$packageDir/node_modules" -type d -exec chmod u+w {} +
          fi
        done
        rm -f $out/svgedit/node_modules/@svgedit/react-test

        brokenSymlink="$(find "$out" -xtype l -print -quit)"
        if [ -n "$brokenSymlink" ]; then
          echo "ERROR: broken symlink in studio package: $brokenSymlink"
          exit 1
        fi
        runHook postInstall
      '';
    };

    mkStudioSystem = {
      studioDomain,
      enableAppSecrets ? true,
      extraModules ? [],
    }:
      lib.nixosSystem {
        inherit system;
        specialArgs = {
          inherit
            adminPublicKeys
            appPort
            bunPackage
            enableAppSecrets
            gameServerPort
            gameServerPublicPort
            studioDomain
            studioPackage
            studioPort
            syncServerPort
            ;
        };
        modules =
          [
            ./modules/locale.nix
            ./hosts/studio.nix
            sops-nix.nixosModules.sops
          ]
          ++ extraModules;
      };

    studioDiskoModules = [
      disko.nixosModules.disko
      ./disko/hetzner.nix
    ];

    studioInstall = mkStudioSystem {
      studioDomain = studioInstallDomain;
      extraModules = studioDiskoModules;
    };

    studioVm = mkStudioSystem {
      enableAppSecrets = false;
      studioDomain = "localhost";
      extraModules = [
        ./hosts/studio-vm.nix
      ];
    };

    studioProd = mkStudioSystem {
      studioDomain = studioProdDomain;
      extraModules = studioDiskoModules;
    };

    # Keep trusted reference code and the game-server harness out of the
    # deployed package. Use the same built engine, workspaces and dependency
    # graph as the services being exercised.
    rulesReference = pkgs.runCommand "rules-reference" {
      nativeBuildInputs = [bunPackage pkgs.nodejs pkgs.deno];
    } ''
      mkdir -p "$out"/{fixtures,e2e/fixtures,packages/game-server/test}
      cd "$out"
      ln -s ${studioPackage}/{node_modules,boardgame.io} .
      ln -s ${studioPackage}/packages/{rules-runtime,rules-protocol,table} packages/
      # tsx applies the legacy decorator settings only to files physically
      # under this tsconfig. A symlinked src resolves outside the project.
      cp -r ${studioPackage}/packages/game-server/{src,tsconfig.json,package.json} packages/game-server/
      ln -s ${studioPackage}/packages/game-server/node_modules packages/game-server/
      cp ${../../packages/game-server/test/broker.ts} packages/game-server/test/broker.ts
      cp ${../../e2e/rules-runtime.ts} e2e/rules-runtime.ts
      cp ${../../e2e/fixtures/rules.ts} e2e/fixtures/rules.ts
      cp ${../../e2e/fixtures/crazy-eights-runtime.ts} e2e/fixtures/crazy-eights-runtime.ts
      cp ${../../e2e/fixtures/western-runtime.ts} e2e/fixtures/western-runtime.ts
      cp -r ${studioPackage}/projects .
      chmod -R u+w projects
      mkdir -p projects/{crazy-eights/{components/playing,setup},western-cards/components/western}
      cp ${../../projects/crazy-eights/game.ts} projects/crazy-eights/game.ts
      cp ${../../projects/crazy-eights/setup/setup.generated.ts} projects/crazy-eights/setup/setup.generated.ts
      cp ${../../projects/crazy-eights/components/playing/data.csv} projects/crazy-eights/components/playing/data.csv
      cp ${../../projects/western-cards/components/western/data.csv} projects/western-cards/components/western/data.csv
      export HOME="$TMPDIR" RULES_FIXTURES="$out/fixtures" DENO_NO_UPDATE_CHECK=1
      bun run e2e/rules-runtime.ts ${pkgs.deno}/bin/deno
      cd packages/game-server
      node ./node_modules/.bin/tsx test/broker.ts reference "$RULES_FIXTURES"
    '';
  in {
    packages.${system} = {
      default = studioPackage;
      studio = studioPackage;
      rules-broker = (import ../rules {inherit pkgs;}).broker;
      rules-boundary = import ./tests/rules.nix {inherit pkgs;};
      rules-dev = import ./hosts/rules-dev.nix {inherit nixpkgs system;};
      rules-browser = (studioVm.extendModules {modules = [./tests/browser.nix];}).config.system.build.vm;
      rules-sandbox = import ./tests/rules.nix {
        inherit pkgs;
        studio = {
          reference = rulesReference;
          sops = sops-nix.nixosModules.sops;
          args = {
            inherit adminPublicKeys appPort bunPackage gameServerPort gameServerPublicPort studioPackage studioPort syncServerPort;
            enableAppSecrets = false;
            studioDomain = "localhost";
          };
        };
      };
    };

    nixosConfigurations = {
      "studio-install" = studioInstall;
      "studio-vm" = studioVm;
      "studio-prod" = studioProd;
    };

    deploy.nodes.studio = {
      hostname = "digitable.ink";
      sshUser = "root";

      profiles.system = {
        user = "root";
        path = deploy-rs.lib.${system}.activate.nixos studioProd;
      };
    };

    checks =
      builtins.mapAttrs
      (_: deployLib: deployLib.deployChecks self.deploy)
      deploy-rs.lib;
  };
}
