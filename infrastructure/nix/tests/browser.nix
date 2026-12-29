# Browser-accessible variant of the Studio VM. Only Caddy's two listeners
# reach the host. Storage, credentials and matches are local to this boot.
{
  lib,
  pkgs,
  gameServerPublicPort,
  ...
}: let
  origin = "http://localhost:18081";
  forward = port: guest: {
    from = "host";
    host = {
      address = "127.0.0.1";
      inherit port;
    };
    guest.port = guest;
  };
  web = {
    ORIGIN = lib.mkForce origin;
    WEB_ORIGIN = lib.mkForce origin;
    BETTER_AUTH_URL = lib.mkForce "${origin}/app";
    PUBLIC_GAME_SERVER_URL = lib.mkForce "http://localhost:12567";
  };
in {
  services.digitable-rules.enable = true;
  virtualisation.vmVariant.virtualisation = {
    memorySize = lib.mkForce 6144;
    cores = lib.mkForce 4;
    graphics = false;
    diskImage = null;
    useNixStoreImage = true;
    restrictNetwork = true;
    forwardPorts = lib.mkForce [(forward 18081 80) (forward 12567 gameServerPublicPort)];
  };
  systemd.services = {
    # Include bounded status codes and timings in the test failure log.
    rules-broker.serviceConfig.StandardError = "journal+console";
    rules-storage = {
      wantedBy = ["multi-user.target"];
      path = [pkgs.getent];
      environment.HOME = "/var/lib/rules-storage";
      serviceConfig = {
        DynamicUser = true;
        StateDirectory = "rules-storage";
        StandardError = "journal+console";
        ExecStart = "${pkgs.minio}/bin/minio server --address 127.0.0.1:9000 --console-address 127.0.0.1:9001 /var/lib/rules-storage/data";
      };
    };
    app.environment =
      web
      // {
        S3_ENDPOINT = "http://127.0.0.1:9000";
        S3_BUCKET = "playtests";
        S3_ACCESS_KEY_ID = "minioadmin";
        S3_SECRET_ACCESS_KEY = "minioadmin";
        PUBLIC_TRACEWAY_CONNECTION = lib.mkForce "";
      };
    game-server.environment = web;
    sync-server.environment.AUTOMERGE_SYNC_ORIGIN = lib.mkForce origin;
    studio.environment =
      web
      // {
        BETTER_AUTH_URL = lib.mkForce origin;
        PUBLIC_TRACEWAY_CONNECTION = lib.mkForce "";
      };
  };
}
