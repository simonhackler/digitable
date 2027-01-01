{
  config,
  inputs,
  lib,
  pkgs,
  ...
}: let
  app = import ./package.nix {
    inherit pkgs;
    bun = inputs.bun-nixpkgs.legacyPackages.x86_64-linux.bun;
  };
  domain = "digitable.ink";
  origin = "https://${domain}";
  node = "${pkgs.nodejs}/bin/node";
  database = user: "postgresql:///digitable?host=/run/postgresql&user=${user}";
  secret = config.sops.placeholder;
  version = builtins.substring 0 12 (baseNameOf app.outPath);
  traceway = "https://traceway.digitable.ink";
  # Public browser ingestion token, also used by server instrumentation.
  token = "d42d96c40edb48faa6a156375f48cc05";
  web = {
    ORIGIN = origin;
    WEB_ORIGIN = origin;
    BETTER_AUTH_URL = origin;
    PUBLIC_APP_VERSION = version;
    PUBLIC_TRACEWAY_CONNECTION = "${token}@${traceway}/api/report";
    TRACEWAY_PROJECT_TOKEN = token;
    TRACEWAY_URL = traceway;
  };
  service = name: port: command: environment: {
    wantedBy = ["multi-user.target"];
    requires = ["db-migrate.service"];
    after = ["db-migrate.service"];
    environment =
      {
        HOST = "127.0.0.1";
        PORT = toString port;
        NODE_ENV = "production";
        DATABASE_URL = database name;
      }
      // environment;
    serviceConfig =
      {
        DynamicUser = true;
        WorkingDirectory = "${app}/packages/${name}";
        ExecStart = "${node} ${command}";
        Restart = "on-failure";
        RestartSec = 3;
      }
      // lib.optionalAttrs (config.sops.templates ? "${name}.env") {
        EnvironmentFile = config.sops.templates."${name}.env".path;
      }
      // lib.optionalAttrs (name == "sync-server") {
        StateDirectory = "automerge-sync";
        StateDirectoryMode = "0700";
      };
  };
in {
  sops = {
    secrets = lib.genAttrs [
      "better-auth-secret"
      "replicate-api-token"
      "s3-access-key-id"
      "s3-secret-access-key"
      "kit-api-key"
      "kit-form-id"
      "google-client-id"
      "google-client-secret"
      "discord-client-id"
      "discord-client-secret"
    ] (_: {});
    templates."studio.env" = {
      restartUnits = ["studio.service"];
      content = ''
        BETTER_AUTH_SECRET=${secret.better-auth-secret}
        KIT_API_KEY=${secret.kit-api-key}
        KIT_FORM_ID=${secret.kit-form-id}
        GOOGLE_CLIENT_ID=${secret.google-client-id}
        GOOGLE_CLIENT_SECRET=${secret.google-client-secret}
        DISCORD_CLIENT_ID=${secret.discord-client-id}
        DISCORD_CLIENT_SECRET=${secret.discord-client-secret}
      '';
    };
    templates."app.env" = {
      restartUnits = ["app.service"];
      content = ''
        BETTER_AUTH_SECRET=${secret.better-auth-secret}
        REPLICATE_API_TOKEN=${secret.replicate-api-token}
        S3_ACCESS_KEY_ID=${secret.s3-access-key-id}
        S3_SECRET_ACCESS_KEY=${secret.s3-secret-access-key}
      '';
    };
  };

  services.postgresql = {
    enable = true;
    settings.listen_addresses = lib.mkForce "";
    ensureDatabases = ["digitable"];
    ensureUsers = [
      {
        name = "digitable";
        ensureDBOwnership = true;
      }
      {name = "studio";}
      {name = "app";}
      {name = "game-server";}
      {name = "sync-server";}
    ];
  };
  systemd.services.db-migrate = {
    requires = ["postgresql-setup.service"];
    after = ["postgresql-setup.service"];
    environment.DATABASE_URL = database "digitable";
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      DynamicUser = true;
      User = "digitable";
      WorkingDirectory = "${app}/packages/db";
    };
    script = ''
      ${node} node_modules/drizzle-kit/bin.cjs migrate --config ./drizzle.config.ts
      (cd ../game-server && ${node} --import tsx ../db/src/sync-policies.ts)
      ${config.services.postgresql.package}/bin/psql -X -v ON_ERROR_STOP=1 digitable <<'SQL'
        GRANT SELECT, INSERT, UPDATE, DELETE ON "user", session, account, verification TO app, studio;
        GRANT SELECT ON policy_version TO app, studio;
        GRANT SELECT, INSERT ON user_policy_acceptance TO app, studio;
        GRANT SELECT, INSERT, UPDATE, DELETE ON project, project_member, project_invitation,
          private_room, private_room_member, game_ticket TO app;
        GRANT SELECT, UPDATE (used_at) ON game_ticket TO "game-server";
        GRANT SELECT ON private_room_member TO "game-server";
        GRANT SELECT (id, invite_code, rules) ON private_room TO "game-server";
        GRANT SELECT (id, name) ON "user" TO "game-server";
        GRANT SELECT (id, user_id, expires_at) ON session TO "sync-server";
        GRANT SELECT ON project, project_member TO "sync-server";
      SQL
    '';
  };
  systemd.services.expire-game-tickets = {
    startAt = "02:30";
    requires = ["db-migrate.service"];
    after = ["db-migrate.service"];
    serviceConfig = {
      Type = "oneshot";
      DynamicUser = true;
      User = "digitable";
      ExecStart = ''${config.services.postgresql.package}/bin/psql -X -d digitable -c "DELETE FROM game_ticket WHERE expires_at < now()"'';
    };
  };
  systemd.services.studio = service "studio" 3000 "build" (web
    // {
      OTEL_SERVICE_NAME = "digitable-studio";
      PUBLIC_DOCS_URL = "https://docs.digitable.ink";
    });
  systemd.services.app = service "app" 3001 "build" (web
    // {
      OTEL_SERVICE_NAME = "digitable-app";
      PUBLIC_GAME_SERVER_URL = "${origin}/game";
      PLAYTEST_PROJECT_MAX_BYTES = toString (128 * 1024 * 1024);
      # Uploads are base64 encoded in a JSON envelope.
      BODY_SIZE_LIMIT = "192M";
      S3_BUCKET = "digitable";
      S3_ENDPOINT = "https://s3.eu-central-003.backblazeb2.com";
      S3_FORCE_PATH_STYLE = "true";
      S3_REGION = "eu-central-003";
    });
  systemd.services.game-server = service "game-server" 3002 "--import tsx src/index.ts" {};
  systemd.services.sync-server = service "sync-server" 3003 "build/src/index.js" {
    AUTOMERGE_DATA_DIR = "/var/lib/automerge-sync";
    AUTOMERGE_SYNC_ORIGIN = origin;
  };

  services.caddy = {
    enable = true;
    virtualHosts."www.${domain}".extraConfig = "redir ${origin}{uri} permanent";
    virtualHosts.${domain}.extraConfig = ''
      encode zstd gzip
      handle /app/sync {
        forward_auth 127.0.0.1:3001 {
          uri /app/api/sync-auth
          copy_headers X-Sync-Session
          header_up Connection ""
          header_up Upgrade ""
        }
        reverse_proxy 127.0.0.1:3003
      }
      @app path /app /app/*
      handle @app {
        reverse_proxy 127.0.0.1:3001
      }
      handle_path /game/* {
        reverse_proxy 127.0.0.1:3002 {
          header_up -Cookie
        }
      }
      handle {
        reverse_proxy 127.0.0.1:3000
      }
    '';
  };
}
