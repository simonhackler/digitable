{
  pkgs,
  inputs,
}:
pkgs.testers.runNixOSTest {
  name = "digitable";
  nodes.studio = {
    config,
    lib,
    ...
  }: let
    # Exercise SOPS on a fresh machine without a deployment key or live services.
    values = builtins.mapAttrs (_: _: "test-only-credential-for-isolated-vm") config.sops.secrets;
    fixture = pkgs.runCommand "test-credentials" {nativeBuildInputs = [pkgs.age pkgs.sops];} ''
      mkdir "$out"
      age-keygen -pq=false -o "$out/key"
      sops encrypt --age "$(age-keygen -y "$out/key")" --input-type json --output-type yaml \
        ${pkgs.writeText "fixture.json" (builtins.toJSON values)} > "$out/secrets.yaml"
    '';
  in {
    imports = [inputs.sops-nix.nixosModules.sops ./services.nix ./backups.nix];
    _module.args.inputs = inputs;
    virtualisation.memorySize = 3072;
    virtualisation.cores = 2;
    environment.etc."test-key".source = "${fixture}/key";
    sops.age.keyFile = "/etc/test-key";
    sops.defaultSopsFile = "${fixture}/secrets.yaml";
    sops.validateSopsFiles = false;
    services.restic.backups.digitable.repository = lib.mkForce "/var/lib/backup";
    services.caddy.globalConfig = "local_certs";
    networking.hosts."127.0.0.1" = ["digitable.ink"];
    environment.systemPackages = [pkgs.curl pkgs.nodejs];
  };
  testScript = ''
    import json
    studio.start()
    studio.wait_for_unit("multi-user.target")
    studio.wait_for_unit("db-migrate.service")
    studio.wait_for_open_port(3003, timeout=60)
    for path in ["/", "/app", "/game/__healthcheck"]:
        studio.wait_until_succeeds(f"curl -kfsS https://digitable.ink{path} >/dev/null", timeout=60)
    for path, code in [("/game/monitor", "404"), ("/app/sync", "401")]:
        status = studio.succeed(f"curl -ksS https://digitable.ink{path} -o /dev/null -w '%{{http_code}}'")
        assert status == code, (path, status)
    # A Studio session must also authenticate at the App's sync gate.
    studio.succeed("""curl -kfsS -c /tmp/cookies -H 'Origin: https://digitable.ink' --json '{"name":"Test"}' https://digitable.ink/api/auth/sign-in/anonymous >/dev/null""")
    studio.succeed("curl -kfsS -b /tmp/cookies -D - https://digitable.ink/app/api/sync-auth | grep -i '^x-sync-session:'")
    # Use the shipped SDK for both matchmaking and the WebSocket upgrade.
    studio.succeed("""cd "$(systemctl show app -p WorkingDirectory --value)" &&
        NODE_TLS_REJECT_UNAUTHORIZED=0 timeout 20 node --input-type=module -e '
          import { Client } from "@colyseus/sdk";
          const room = await new Client("https://digitable.ink/game").joinOrCreate("lobby");
          await room.leave();
        '""")
    studio.succeed("systemctl start expire-game-tickets")
    for _ in range(4):
        studio.succeed("systemctl start restic-backups-digitable")
    assert len(json.loads(studio.succeed("restic-digitable snapshots --json"))) == 3
    studio.succeed("restic-digitable restore latest --target /tmp/recovery")
    data = "/tmp/recovery/var/cache/digitable-snapshot"
    studio.succeed(f"cmp {data}/server.key /var/lib/automerge-sync/server.key")
    assert studio.succeed(f"sqlite3 {data}/repo.sqlite 'PRAGMA integrity_check;'").strip() == "ok"
    studio.succeed("runuser -u postgres -- createdb recovery")
    studio.succeed(f"runuser -u postgres -- pg_restore --exit-on-error -d recovery < {data}/digitable.dump")
    assert studio.succeed("runuser -u postgres -- psql -At -d recovery -c 'SELECT count(*) FROM session'").strip() == "1"
  '';
}
