{
  pkgs,
  config,
  lib,
  ...
}: let
  dbName = "svg_table";
  dbUser = "svg_table";
  dbPass = "svg_table";
  dbPort = 54329;
  sitePort = config.processes.proxy.ports.http.value;
  appPort = config.processes.app.ports.http.value;
  docsPort = config.processes.docs.ports.http.value;
  studioPort = config.processes.studio.ports.http.value;
  serverPort = config.processes.game-server.ports.http.value;
  syncServerPort = config.processes.sync-server.ports.http.value;
  postgresPort = config.processes.postgres.ports.main.value;
  databaseUrl = "postgres://${dbUser}:${dbPass}@127.0.0.1:${toString postgresPort}/${dbName}";
  garageS3Port = config.processes.garage.ports.s3.value;
  rulesEnabled =
    pkgs.stdenv.hostPlatform.system == "x86_64-linux"
    && builtins.pathExists /dev/kvm
    && builtins.getEnv "DEV_RULES" != "false";
  rulesProfile = lib.optionalString rulesEnabled ''
    . "$DEVENV_STATE/rules-vm/env"
  '';
  rulesEnv = rulesProfile + lib.optionalString rulesEnabled ''
    export RULES_INTERNAL_TOKEN="$(cat "$DEVENV_STATE/.env.rules")"
  '';
  worktreePath = config.devenv.root;
  worktreeId = builtins.substring 0 8 (builtins.hashString "sha256" worktreePath);
  gitDir =
    if builtins.pathExists "${worktreePath}/.git/HEAD"
    then "${worktreePath}/.git"
    else let
      path = lib.removeSuffix "\n" (lib.removePrefix "gitdir: " (builtins.readFile "${worktreePath}/.git"));
    in
      if lib.hasPrefix "/" path then path else "${worktreePath}/${path}";
  head = lib.removeSuffix "\n" (builtins.readFile "${gitDir}/HEAD");
  branch =
    if lib.hasPrefix "ref: refs/heads/" head
    then lib.removePrefix "ref: refs/heads/" head
    else "detached-${worktreeId}";
  branchSlug = let
    slug = lib.concatMapStrings (char: if builtins.match "[a-z0-9-]" char != null then char else "-") (lib.stringToCharacters (lib.toLower branch));
  in
    if lib.hasPrefix "-" slug then "branch${slug}" else slug;
  branchLabel =
    if branchSlug == branch && builtins.stringLength branchSlug <= 63
    then branchSlug
    else "${builtins.substring 0 50 branchSlug}-${builtins.substring 0 8 (builtins.hashString "sha256" branch)}";
  siteHost = "${branchLabel}.digitable.localhost";
  docsHost = "docs.${siteHost}";
  studioOrigin = "http://${siteHost}" + lib.optionalString (!config.process.proxy.enable) ":${toString sitePort}";
  docsOrigin = "http://${docsHost}";
  googleClientId = builtins.getEnv "GOOGLE_CLIENT_ID";
  googleClientSecret = builtins.getEnv "GOOGLE_CLIENT_SECRET";
  discordClientId = builtins.getEnv "DISCORD_CLIENT_ID";
  discordClientSecret = builtins.getEnv "DISCORD_CLIENT_SECRET";
  # The bundled Playwright Chromium 153 crashes when IndexedDB restores directory
  # handles. Use the newer stable Chromium from the same pinned nixpkgs instead.
  playwrightChromium = lib.getExe pkgs.chromium;
  caddyfile = pkgs.writeText "digitable-devenv.Caddyfile" ''
    {
      admin off
    }

    http://${siteHost}:${toString sitePort}, http://127.0.0.1:${toString sitePort}, http://localhost:${toString sitePort} {
      encode zstd gzip

      handle /app/api/internal/* {
        respond 404
      }

      handle /app/sync {
        forward_auth 127.0.0.1:${toString appPort} {
          uri /app/api/sync-auth
          copy_headers X-Sync-Session
          header_up Connection ""
          header_up Upgrade ""
        }
        reverse_proxy 127.0.0.1:${toString syncServerPort}
      }

      handle /app* {
        reverse_proxy 127.0.0.1:${toString appPort}
      }

      handle {
        reverse_proxy 127.0.0.1:${toString studioPort}
      }
    }
  '';
  playwrightCliConfig = pkgs.writeTextDir ".playwright/cli.config.json" (builtins.toJSON {
    browser = {
      browserName = "chromium";
      launchOptions = {
        executablePath = "${playwrightChromium}";
      };
    };
  });
  playwrightCli = pkgs.writeShellScriptBin "playwright-cli" ''
    export PWTEST_CLI_GLOBAL_CONFIG="${playwrightCliConfig}"
    export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
    exec "${worktreePath}/node_modules/.bin/playwright-cli" "$@"
  '';
in {
  dotenv.disableHint = true;
  process.proxy.enable = true;

  git-hooks = {
    excludes = [
      "^projects/"
    ];

    hooks = {
      "00-oxfmt" = {
        enable = true;
        name = "Format with Oxfmt (staged files)";
        entry = "bun run format --no-error-on-unmatched-pattern";
        language = "system";
        files = "\\.([cm]?[jt]sx?|svelte|json[5c]?|css|scss|less|pcss|postcss|mdx?|ya?ml|html?|toml|graphql|gql|hbs|handlebars|vue|astro)$";
      };

      "10-oxlint" = {
        enable = true;
        name = "Oxlint (staged files)";
        entry = "bun run oxlint --deny-warnings --no-error-on-unmatched-pattern";
        language = "system";
        files = "\\.[cm]?[jt]sx?$";
      };

      "11-svelte-eslint" = {
        enable = true;
        name = "Svelte ESLint (staged files)";
        entry = "bun run eslint --max-warnings 0";
        language = "system";
        files = "\\.svelte(\\.[jt]s)?$";
      };

      "20-bun-check" = {
        enable = true;
        name = "Svelte + Rust TypeScript Check (project-wide)";
        entry = "bun run check";
        language = "system";
        files = "\\.(js|ts|jsx|tsx|svelte)$";
        pass_filenames = false;
      };

      "99-bun-test" = {
        enable = true;
        name = "Playwright E2E Tests";
        entry = "bun run playwright test --reporter=list";
        language = "system";
        files = "\\.(js|ts|jsx|tsx|svelte)$";
        pass_filenames = false;
      };
    };
  };

  packages = with pkgs; [
    playwrightCli
    bun
    caddy
    postgresql_16
    playwright-driver.browsers
  ];

  scripts.multiplayer = {
    description = "Open two Chromium players, optionally at a local playtest invite";
    exec = ''
      invite=""
      if [[ $# -eq 1 && $1 =~ ^"$WEB_ORIGIN/app/playtests/"([a-f0-9-]+)/?([?#].*)?$ ]]; then
        invite="&playtest=''${BASH_REMATCH[1]}"
      elif [[ $# -ne 0 ]]; then
        echo "Usage: multiplayer [$WEB_ORIGIN/app/playtests/<id>]" >&2
        exit 1
      fi

      for player in 1 2; do
        ${playwrightChromium} --user-data-dir="$DEVENV_STATE/multiplayer/player-$player" \
          --no-first-run --no-default-browser-check --new-window \
          "$WEB_ORIGIN/app?player=$player$invite" &
      done
      wait
    '';
  };

  env = {
    RULES_ENABLED = if rulesEnabled then "1" else "0";
    RULES_SOCKET_DIR = "${config.env.DEVENV_RUNTIME}/rules";
    PORT = toString sitePort;
    DATABASE_URL = databaseUrl;
    POSTGRES_DB = dbName;
    POSTGRES_USER = dbUser;
    POSTGRES_PASSWORD = dbPass;
    POSTGRES_PORT = toString postgresPort;

    BETTER_AUTH_URL = studioOrigin;
    BETTER_AUTH_SECRET = "devenv-local-auth-secret-change-before-production";
    BETTER_AUTH_COOKIE_PREFIX = "digitable-${worktreeId}";
    # Google OAuth local redirect URI: ${studioOrigin}/api/auth/callback/google
    GOOGLE_CLIENT_ID = googleClientId;
    GOOGLE_CLIENT_SECRET = googleClientSecret;
    # Discord OAuth local redirect URI: ${studioOrigin}/api/auth/callback/discord
    DISCORD_CLIENT_ID = discordClientId;
    DISCORD_CLIENT_SECRET = discordClientSecret;
    WEB_ORIGIN = studioOrigin;
    SECOND_WEB_ORIGIN = "";
    PUBLIC_DOCS_URL = docsOrigin;
    AUTH_COOKIE_DOMAIN = "";
    REPLICATE_API_TOKEN = "tmp";

    S3_ENDPOINT = "http://127.0.0.1:${toString garageS3Port}";
    S3_REGION = "us-east-1";
    S3_BUCKET = "digitable-playtests";
    S3_FORCE_PATH_STYLE = "true";

    PLAYWRIGHT_BASE_URL = studioOrigin;
    PLAYWRIGHT_BROWSERS_PATH = "${pkgs.playwright-driver.browsers}";
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1";
    PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS = "true";
    PLAYWRIGHT_LAUNCH_OPTIONS_EXECUTABLE_PATH = "${playwrightChromium}";
  };

  services.postgres = {
    enable = true;
    package = pkgs.postgresql_16;
    listen_addresses = "127.0.0.1";
    port = dbPort;

    initialDatabases = [
      {
        name = dbName;
        user = dbUser;
        pass = dbPass;
      }
    ];
  };

  services.garage = {
    enable = true;
    buckets = ["digitable-playtests"];
    afterStart = ''
      if ! garage key info playtests >/dev/null 2>&1; then
        garage key create playtests >/dev/null
      fi
      garage bucket allow --read --write digitable-playtests --key playtests

      key_info="$(garage key info --show-secret playtests)"
      access_key="$(printf '%s\n' "$key_info" | sed -n 's/^Key ID:[[:space:]]*//p')"
      secret_key="$(printf '%s\n' "$key_info" | sed -n 's/^Secret key:[[:space:]]*//p')"
      test -n "$access_key" && test -n "$secret_key"

      umask 077
      printf 'export S3_ACCESS_KEY_ID=%s\nexport S3_SECRET_ACCESS_KEY=%s\n' \
        "$access_key" "$secret_key" > "${config.env.DEVENV_STATE}/garage/playtests.env"
    '';
  };

  processes.postgres.ready = lib.mkForce null;

  tasks."dev:urls" = {
    exec = ''
      printf 'Frontend: %s/app\nStudio:   %s\nDocs:     %s\n' \
        '${studioOrigin}' '${studioOrigin}' '${docsOrigin}'
    '';
    showOutput = true;
    before = ["devenv:enterShell"];
  };

  tasks."engine:build" = {
    exec = "bun run build:engine";
    showOutput = true;
    before = ["devenv:processes:app" "devenv:processes:game-server"];
  };

  tasks."svgcanvas:build" = {
    exec = ''
      cd svgedit
      bun install --frozen-lockfile
      bun x vite build packages/svgcanvas
    '';
    showOutput = true;
    before = ["devenv:processes:app"];
  };

  tasks."db:migrate" = {
    exec = ''
      until ${pkgs.postgresql_16}/bin/pg_isready \
        --host=127.0.0.1 \
        --port=${toString postgresPort} \
        --dbname=${dbName} \
        --username=${dbUser} >/dev/null 2>&1; do
        sleep 1
      done

      bun run --filter=@svg-table/db db:migrate
    '';
    showOutput = true;
    after = ["devenv:processes:postgres@started"];
    before = [
      "devenv:processes:studio"
      "devenv:processes:app"
      "devenv:processes:game-server"
      "devenv:processes:proxy"
    ];
  };

  tasks."db:seed" = {
    exec = "bun run --filter=@svg-table/auth db:seed";
    showOutput = true;
    after = ["db:migrate"];
    before = [
      "devenv:processes:studio"
      "devenv:processes:app"
      "devenv:processes:game-server"
      "devenv:processes:proxy"
    ];
  };

  # Pre-commit hooks remain installed, but `devenv test` runs these checks as
  # individual tasks so their output is not nested inside the hook runner.
  tasks."devenv:git-hooks:run" = {
    exec = lib.mkForce "true";
    before = lib.mkForce [];
  };

  tasks."test:format" = {
    exec = "bun run format";
    before = [ "test:lint" ];
  };

  tasks."test:lint" = {
    exec = "bun run lint:ci";
    before = [ "test:check" ];
  };

  tasks."test:check" = {
    exec = "bun run check";
    showOutput = true;
    before = [ "test:timeline" ];
  };

  tasks."test:timeline" = {
    exec = "bun run --cwd packages/game-server mocha -r tsx test/timeline_test.ts test/submissions_test.ts --exit";
    showOutput = true;
    before = [ "test:rules-runtime" ];
  };

  tasks."test:rules-runtime" = {
    exec = ''
      set -eu
      export RULES_FIXTURES="''${RULES_FIXTURES:-${config.env.DEVENV_STATE}/rules-fixtures}"
      mkdir -p "$RULES_FIXTURES"
      bun run e2e/rules-runtime.ts ${lib.getExe pkgs.deno}
      bun run --cwd packages/game-server tsx test/broker.ts reference "$RULES_FIXTURES"
      bun test packages/rules-protocol/test
      bun run --filter=@svg-table/sync-server test
    '';
    showOutput = true;
    before = [ "test:rules-recovery" ];
  };

  tasks."test:rules-recovery" = {
    exec = ''bun run --cwd packages/game-server tsx test/recovery.ts "''${RULES_FIXTURES:-${config.env.DEVENV_STATE}/rules-fixtures}"'';
    showOutput = true;
    before = [ "test:e2e" ];
  };

  tasks."test:e2e" = {
    exec = "bun run playwright test --reporter=list";
    showOutput = true;
    before = [ "devenv:enterTest" ];
  };

  processes = {
    rules = lib.mkIf rulesEnabled {
      exec = ''
        if ! [ -r /dev/kvm ] || ! [ -w /dev/kvm ]; then
          echo 'KVM access required for hosted rules. Use DEV_RULES=false devenv up to skip.' >&2
          exit 1
        fi
        umask 077
        mkdir -p "$RULES_SOCKET_DIR"
        rm -f "$RULES_SOCKET_DIR"/{publish,play}.sock
        if ! [ -s "$DEVENV_STATE/.env.rules" ]; then
          ${pkgs.openssl}/bin/openssl rand -hex 32 > "$DEVENV_STATE/.env.rules"
        fi
        nix build --out-link "$DEVENV_STATE/rules-vm" \
          "git+file://$DEVENV_ROOT?dir=infrastructure/nix&submodules=1#rules-dev"
        export QEMU_NET_OPTS="hostfwd=unix:$RULES_SOCKET_DIR/publish.sock-:8101,hostfwd=unix:$RULES_SOCKET_DIR/play.sock-:8102"
        export TMPDIR="$RULES_SOCKET_DIR" USE_TMPDIR=1
        exec "$DEVENV_STATE/rules-vm/run" -enable-kvm
      '';
      # Wait for the broker's isolation probes and both guest relays. A
      # request ID alone is a framed, deliberately invalid request.
      ready = {
        exec = ''
          for role in publish play; do
            printf '\x00\x00\x00\x30{"requestId":"00000000000000000000000000000000"}' |
              ${pkgs.socat}/bin/socat - UNIX-CONNECT:"$RULES_SOCKET_DIR/$role.sock" |
              grep -aq '"status":"invalid"' || exit 1
          done
        '';
        period = 2;
        timeout = 900;
      };
      before = ["devenv:processes:sync-server" "devenv:processes:game-server"];
    };

    studio = {
      ports.http.allocate = 5174;
      exec = "bun run --filter=studio dev -- --host 127.0.0.1 --port ${toString studioPort} --strictPort";
      # Vite's dev client and SvelteKit's server must use the same bootstrap key.
      env.NODE_ENV = "development";
      env.ORIGIN = studioOrigin;
      env.PUBLIC_DOCS_URL = docsOrigin;
    };

    app = {
      ports.http.allocate = 5173;
      exec = ''
        ${rulesEnv}
        . "${config.env.DEVENV_STATE}/garage/playtests.env"
        exec bun run --filter=@svg-table/app dev -- --host 127.0.0.1 --port ${toString appPort} --strictPort
      '';
      after = ["devenv:garage:configure" "devenv:processes:sync-server@started"];
      env.PORT = toString appPort;
      env.DEV_PROJECTS_ROOT = "${worktreePath}/projects";
      env.PUBLIC_DEV_PROJECTS = "true";
      env.NODE_ENV = "development";
      env.ORIGIN = studioOrigin;
      env.PUBLIC_GAME_SERVER_URL = "ws://localhost:${toString serverPort}";
      env.RULES_SYNC_URL = "http://127.0.0.1:${toString syncServerPort}";
    };

    docs = {
      ports.http.allocate = 4321;
      proxy.hostname = docsHost;
      # Already supervised by devenv; prevent Astro from detaching in agent sessions.
      env.ASTRO_DEV_BACKGROUND = "1";
      exec = "bun run --filter=@digitable/docs dev -- --host 127.0.0.1 --port ${toString docsPort} --strictPort";
    };

    game-server = {
      ports.http.allocate = 2567;
      exec = ''
        ${rulesProfile}
        exec bun run --filter=boardgame-server start
      '';
      env.PORT = toString serverPort;
    };

    sync-server = {
      after = ["db:migrate"];
      ports.http.allocate = 3030;
      exec = ''
        ${rulesEnv}
        mkdir -p .devenv/state/automerge-sync
        exec bun run --filter=@svg-table/sync-server start
      '';
      env.PORT = toString syncServerPort;
      env.AUTOMERGE_DATA_DIR = "${worktreePath}/.devenv/state/automerge-sync";
      env.AUTOMERGE_SYNC_ORIGIN = studioOrigin;
    };

    proxy = {
      ports.http.allocate = 5180;
      proxy.hostname = siteHost;
      exec = "exec ${pkgs.caddy}/bin/caddy run --config ${caddyfile} --adapter caddyfile";
      # Either frontend needs the branch URL, without pulling in the other frontend.
      before = ["devenv:processes:studio" "devenv:processes:app"];
    };
  };
}
