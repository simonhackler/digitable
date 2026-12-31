{
  config,
  adminPublicKeys,
  pkgs,
  lib,
  modulesPath,
  appPort,
  bunPackage,
  enableAppSecrets ? true,
  gameServerPort,
  gameServerPublicPort,
  studioDomain,
  studioPackage,
  studioPort,
  syncServerPort,
  ...
}: let
  databaseName = "app";
  databaseUser = "app";
  databaseUrl = "postgresql:///${databaseName}?host=/run/postgresql&user=${databaseUser}";
  isDirectHost =
    studioDomain
    == "localhost"
    || builtins.match "^[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+$" studioDomain != null;
  studioOrigin = "${
    if isDirectHost
    then "http"
    else "https"
  }://${studioDomain}";
  caddySiteAddress =
    if isDirectHost
    then ":80"
    else studioDomain;
  gameServerOrigin =
    if isDirectHost
    then "http://${studioDomain}:${toString gameServerPublicPort}"
    else "https://${studioDomain}:${toString gameServerPublicPort}";
  tracewayUrl = "https://traceway.digitable.ink";
  tracewayProjectToken = "d42d96c40edb48faa6a156375f48cc05";
  tracewayAppVersion = "0.0.1";
  authEnvironment =
    {
      DATABASE_URL = databaseUrl;
      BETTER_AUTH_URL = studioOrigin;
      WEB_ORIGIN = studioOrigin;
      SECOND_WEB_ORIGIN = "";
      AUTH_COOKIE_DOMAIN = "";
    }
    // lib.optionalAttrs (!enableAppSecrets) {
      BETTER_AUTH_SECRET = "vm-local-better-auth-secret-change-before-production";
    };
  appSecretServiceConfig = lib.optionalAttrs enableAppSecrets {
    EnvironmentFile = config.sops.templates."app.env".path;
  };
  studioSecretServiceConfig = lib.optionalAttrs enableAppSecrets {
    EnvironmentFile = config.sops.templates."studio.env".path;
  };
  rulesExec = command:
    if config.services.digitable-rules.enable
    then "${pkgs.writeShellScript "with-rules-token" ''
      set -eu
      read -r RULES_INTERNAL_TOKEN < "$CREDENTIALS_DIRECTORY/rules-token"
      export RULES_INTERNAL_TOKEN
      exec ${command}
    ''}"
    else command;
  internalEnvironment = {
    RULES_ENABLED = lib.mkDefault "0";
  };
  mkNodeService = {
    description,
    port,
    workingDirectory,
    extraEnvironment ? {},
    extraServiceConfig ? {},
  }: {
    inherit description;
    wantedBy = ["multi-user.target"];
    after = ["network-online.target" "db-migrate.service"];
    wants = ["network-online.target"];
    requires = ["db-migrate.service"];
    path = [pkgs.nodejs];

    environment =
      {
        HOST = "127.0.0.1";
        PORT = toString port;
        ORIGIN = studioOrigin;
        NODE_ENV = "production";
        BETTER_AUTH_SECRET = "%m";
        DATABASE_URL = databaseUrl;
        PUBLIC_GAME_SERVER_URL = gameServerOrigin;
        WEB_ORIGIN = studioOrigin;
        SECOND_WEB_ORIGIN = "${studioOrigin}/app";
      }
      // extraEnvironment;

    serviceConfig =
      {
        Type = "simple";
        WorkingDirectory = workingDirectory;
        ExecStart = "${pkgs.nodejs}/bin/node build";
        Restart = "on-failure";
        DynamicUser = true;
      }
      // extraServiceConfig;
  };
in {
  imports = [
    (modulesPath + "/profiles/qemu-guest.nix")
    ../modules/rules.nix
  ];

  sops = lib.mkIf enableAppSecrets {
    defaultSopsFile = ../secrets/secrets.yaml;
    defaultSopsFormat = "yaml";

    secrets.replicate-api-token = {};
    secrets.s3-access-key-id = {};
    secrets.s3-secret-access-key = {};
    secrets.kit-api-key = {};
    secrets.google-client-id = {};
    secrets.google-client-secret = {};
    secrets.discord-client-id = {};
    secrets.discord-client-secret = {};

    templates."app.env".content = ''
      REPLICATE_API_TOKEN=${config.sops.placeholder.replicate-api-token}
      S3_ACCESS_KEY_ID=${config.sops.placeholder.s3-access-key-id}
      S3_SECRET_ACCESS_KEY=${config.sops.placeholder.s3-secret-access-key}
    '';

    templates."studio.env".content = ''
      KIT_API_KEY=${config.sops.placeholder.kit-api-key}
      GOOGLE_CLIENT_ID=${config.sops.placeholder.google-client-id}
      GOOGLE_CLIENT_SECRET=${config.sops.placeholder.google-client-secret}
      DISCORD_CLIENT_ID=${config.sops.placeholder.discord-client-id}
      DISCORD_CLIENT_SECRET=${config.sops.placeholder.discord-client-secret}
    '';
  };

  networking.hostName = "studio";
  networking.useDHCP = lib.mkDefault true;
  system.stateVersion = "25.11";

  nix.settings.experimental-features = ["nix-command" "flakes"];

  boot.loader.systemd-boot.enable = true;
  boot.loader.efi.canTouchEfiVariables = true;

  services.openssh = {
    enable = true;
    settings = {
      PasswordAuthentication = false;
      KbdInteractiveAuthentication = false;
      PermitRootLogin = "prohibit-password";
    };
  };

  users.users.root.openssh.authorizedKeys.keys = adminPublicKeys;

  services.postgresql = {
    enable = true;
    ensureDatabases = [databaseName];
    ensureUsers = [
      {
        name = databaseUser;
        ensureDBOwnership = true;
      }
    ];

    authentication = lib.mkOverride 10 ''
      local all postgres peer map=admin
      local ${databaseName} ${databaseUser} peer map=studio
      local all all reject
    '';
    identMap = ''
      admin postgres postgres
      admin root postgres
      studio db-migrate ${databaseUser}
      studio studio ${databaseUser}
      studio app ${databaseUser}
      studio sync-server ${databaseUser}
      studio game-server ${databaseUser}
    '';
  };

  services.caddy = {
    enable = true;
    globalConfig = lib.optionalString isDirectHost ''
      auto_https off
    '';
    virtualHosts =
      {
        ${caddySiteAddress}.extraConfig = ''
          encode zstd gzip

          @publication path /app/api/playtests/rules /app/api/playtests/rules/
          request_body @publication {
            max_size 4096
          }
          @artwork path /app/api/playtests/rules/artwork /app/api/playtests/rules/artwork/
          request_body @artwork {
            max_size 9437184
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
            @internal path /app/api/internal /app/api/internal/*
            respond @internal 404
            @compressedRules {
              path /app/api/playtests/rules /app/api/playtests/rules/*
              header Content-Encoding *
            }
            respond @compressedRules 415
            reverse_proxy 127.0.0.1:${toString appPort}
          }

          handle {
            reverse_proxy 127.0.0.1:${toString studioPort}
          }
        '';
      }
      // lib.optionalAttrs isDirectHost {
        ":${toString gameServerPublicPort}".extraConfig = ''
          reverse_proxy 127.0.0.1:${toString gameServerPort}
        '';
      }
      // lib.optionalAttrs (!isDirectHost) {
        "${studioDomain}:${toString gameServerPublicPort}".extraConfig = ''
          encode zstd gzip
          reverse_proxy 127.0.0.1:${toString gameServerPort}
        '';

        "www.${studioDomain}".extraConfig = ''
          redir https://${studioDomain}{uri} permanent
        '';
      };
  };

  systemd.services.db-migrate = {
    description = "Digitable database migrations";
    path = [pkgs.nodejs];
    wantedBy = ["multi-user.target"];
    after = ["postgresql.target"];
    requires = ["postgresql.target"];
    before = ["studio.service" "app.service"];

    environment = {
      DATABASE_URL = databaseUrl;
      NODE_ENV = "production";
    };

    serviceConfig = {
      Type = "oneshot";
      DynamicUser = true;
      User = "db-migrate";
      WorkingDirectory = "${studioPackage}/packages/db";
      ExecStart = "${bunPackage}/bin/bun run db:migrate";
      RemainAfterExit = true;
    };
  };

  systemd.services.studio = mkNodeService {
    description = "Digitable Studio";
    port = studioPort;
    workingDirectory = "${studioPackage}/packages/studio";
    extraEnvironment = {
      BETTER_AUTH_URL = studioOrigin;
      OTEL_SERVICE_NAME = "digitable-studio";
      OTEL_SERVICE_VERSION = tracewayAppVersion;
      PUBLIC_APP_VERSION = tracewayAppVersion;
      PUBLIC_DOCS_URL = "https://docs.digitable.ink";
      PUBLIC_TRACEWAY_CONNECTION = "${tracewayProjectToken}@${tracewayUrl}/api/report";
      TRACEWAY_PROJECT_TOKEN = tracewayProjectToken;
      TRACEWAY_URL = tracewayUrl;
    };
    extraServiceConfig = studioSecretServiceConfig;
  };

  systemd.services.app = mkNodeService {
    description = "Digitable App";
    port = appPort;
    workingDirectory = "${studioPackage}/packages/app";
    extraServiceConfig =
      appSecretServiceConfig
      // {
        ExecStart = rulesExec "${pkgs.nodejs}/bin/node build";
      };
    extraEnvironment =
      internalEnvironment
      // {
        RULES_SYNC_URL = "http://127.0.0.1:${toString syncServerPort}";
        BETTER_AUTH_URL = "${studioOrigin}/app";
        OTEL_SERVICE_NAME = "digitable-app";
        OTEL_SERVICE_VERSION = tracewayAppVersion;
        PUBLIC_APP_VERSION = tracewayAppVersion;
        PUBLIC_TRACEWAY_CONNECTION = "${tracewayProjectToken}@${tracewayUrl}/api/report";
        TRACEWAY_PROJECT_TOKEN = tracewayProjectToken;
        TRACEWAY_URL = tracewayUrl;
        BODY_SIZE_LIMIT = "256M";
      }
      // lib.optionalAttrs enableAppSecrets {
        S3_BUCKET = "digitable";
        S3_ENDPOINT = "https://s3.eu-central-003.backblazeb2.com";
        S3_FORCE_PATH_STYLE = "true";
        S3_REGION = "eu-central-003";
      };
  };

  systemd.services.game-server = mkNodeService {
    description = "Digitable Game Server";
    port = gameServerPort;
    workingDirectory = "${studioPackage}/packages/game-server";
    extraEnvironment =
      internalEnvironment
      // {
        RULES_APP_URL = "http://127.0.0.1:${toString appPort}";
        BETTER_AUTH_URL = "${studioOrigin}/app";
      };
    extraServiceConfig = {
      ExecStart = rulesExec "${studioPackage}/packages/game-server/node_modules/.bin/tsx src/index.ts";
    };
  };

  systemd.services.sync-server = mkNodeService {
    description = "Digitable Automerge Sync Server";
    port = syncServerPort;
    workingDirectory = "${studioPackage}/packages/sync-server";
    extraEnvironment =
      internalEnvironment
      // {
        AUTOMERGE_DATA_DIR = "/var/lib/automerge-sync";
        AUTOMERGE_SYNC_ORIGIN = studioOrigin;
      };
    extraServiceConfig = {
      ExecStart = rulesExec "${studioPackage}/packages/sync-server/node_modules/.bin/tsx src/index.ts";
      StateDirectory = "automerge-sync";
    };
  };

  networking.firewall.allowedTCPPorts = [22 80 443 gameServerPublicPort];
}
