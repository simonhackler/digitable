{
  pkgs,
  studio ? null,
}: let
  rules = import ../../rules {inherit pkgs;};
  hostile = pkgs.writeText "hostile.py" (builtins.readFile ./hostile.py);
  fixture =
    pkgs.runCommand "rules-inputs" {
      nativeBuildInputs = [pkgs.libwebp];
    } ''
      mkdir -p "$out/setup"
      cp ${../../../projects/crazy-eights/game.ts} "$out/game.ts"
      cp ${../../../projects/crazy-eights/setup/setup.generated.ts} "$out/setup/setup.generated.ts"
      printf 'P6\n1 1\n255\n\377\0\0' > pixel.ppm
      cwebp pixel.ppm -o "$out/pixel.webp"
    '';
  dummy = {
    wantedBy = ["multi-user.target"];
    serviceConfig = {
      DynamicUser = true;
      ExecStart = "${pkgs.coreutils}/bin/sleep infinity";
    };
  };
in
  pkgs.testers.runNixOSTest {
    name =
      if studio == null
      then "rules-boundary"
      else "rules-sandbox";
    node.specialArgs =
      if studio == null
      then {}
      else studio.args;
    nodes.server = {lib, ...}: {
      imports =
        if studio == null
        then [../modules/rules.nix]
        else [../hosts/studio.nix studio.sops];
      services.digitable-rules.enable = true;
      # The test driver names its Python variable after the guest hostname.
      networking.hostName = lib.mkForce "server";
      virtualisation = {
        memorySize = 6144;
        cores = 4;
        # A networked 9p host store does not reflect local binary page faults.
        useNixStoreImage = true;
        additionalPaths = [fixture hostile] ++ lib.optional (studio != null) studio.reference;
      };
      # Use the hardware-assisted clock for cold-start measurements.
      boot.kernelParams = lib.mkAfter ["clocksource=kvm-clock"];
      # The test driver normally panics even on a *local* memory.max event.
      # Exercise the production kernel's cgroup OOM kill and subsequent reuse.
      boot.kernel.sysctl."vm.panic_on_oom" = lib.mkForce 0;
      environment.systemPackages = [pkgs.nodejs pkgs.python3];
      systemd.services = lib.optionalAttrs (studio == null) {
        app = dummy;
        game-server = dummy;
        sync-server = dummy;
      };
    };
    testScript = ''
      server.start()
      server.wait_for_unit("multi-user.target")
      for service in ["app", "game-server", "sync-server"]:
          server.wait_for_unit(service + ".service")
      server.wait_until_succeeds("journalctl -u rules-broker | grep 'isolation ready'", timeout=45)
      app = "runuser -u app -g rules-publish -- "
      game = "runuser -u game-server -g rules-play -- "
      def hostile(mode: str) -> str:
          return "python3 ${hostile} " + mode + " ${rules.runnerDigest}"
      def services() -> None:
          for unit in ["rules-token", "app", "game-server", "sync-server"]:
              server.succeed("systemctl is-active " + unit)
          if ${
        if studio == null
        then "False"
        else "True"
      }:
              server.succeed("psql -U postgres -d app -c 'select count(*) from session'")
              server.succeed("curl -fsS http://localhost/app/api/auth/get-session")
              server.succeed("test $(curl -s -o /dev/null -w '%{http_code}' -XPOST http://127.0.0.1:3003/internal/rules/export) = 403")
      ${pkgs.lib.optionalString (studio != null) ''
        for port in [80, 3001, 3002, 3003]:
            server.wait_for_open_port(port, timeout=90)
        # Load the production SSR module (including TypeScript) without an
        # authenticated session or starting an actual publication.
        server.succeed("test $(curl -s -o /dev/null -w '%{http_code}' -XPOST -H 'Content-Type: application/json' http://localhost/app/api/playtests/rules) = 401")
        server.succeed("test $(curl -s -o /dev/null -w '%{http_code}' http://localhost/app/api/internal/rules/art/test) = 404")
        server.succeed("test $(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Encoding:gzip' -XPOST http://localhost/app/api/playtests/rules) = 415")
        server.succeed("test $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3001/app/api/internal/rules/art/test) = 401")
        for user in ["app", "studio", "game-server", "sync-server", "db-migrate"]:
            server.succeed("runuser -u " + user + " -- psql -U app -d app -c 'select 1'")
        for user in ["rules-broker", "rules-publish0", "rules-play0", "rules-play1"]:
            for role in ["app", "postgres"]:
                server.fail("runuser -u " + user + " -- psql -U " + role + " -d app -c 'select 1'")
      ''}
      services()
      with subtest("peer identity, denial probes and independent launch slots"):
          server.succeed("touch /tmp/rules-canary")
          server.succeed("runuser -u app -g rules-play -- " + hostile("wrong-peer"))
          server.succeed(game + hostile("play"))
          server.succeed(app + hostile("hang") + " >/dev/null 2>&1 &")
          server.wait_until_succeeds("systemctl is-active rules-publish0", timeout=5)
          # Force exhaustion of the actual private mount backing /tmp. Check
          # it exists first so a missing path cannot masquerade as a limit.
          pid = server.succeed("systemctl show -p MainPID --value rules-publish0").strip()
          scratch = "/proc/" + pid + "/root/tmp/scratch"
          server.wait_until_succeeds("test -d " + scratch, timeout=3)
          server.succeed("test $(stat -f -c %c " + scratch + ") -le 1024")
          server.fail("fallocate -l 65M " + scratch + "/too-big")
          server.succeed(game + hostile("available"))
          services()
          server.succeed("systemctl kill -s KILL rules-broker")
          server.wait_until_fails("systemctl is-active rules-publish0", timeout=4)
          server.fail("test -e " + scratch)
          server.wait_for_unit("rules-broker.service")
          server.wait_until_succeeds(game + hostile("available"), timeout=30)
          server.fail("journalctl -u 'rules-*' | grep canary-private-error")
      with subtest("offline build and isolated image conversion"):
          server.succeed(app + hostile("publish") + " ${fixture}")
      ${pkgs.lib.optionalString (studio != null) ''
        with subtest("preflight, projection, simultaneous moves and seeded cold execution"):
            server.succeed("mkdir /tmp/fixtures; cp ${studio.reference}/fixtures/*.json /tmp/fixtures; chown app /tmp/fixtures")
            for identity, mode in [(app, "publish"), (game, "play")]:
                print(server.succeed("cd ${studio.reference}/packages/game-server && " + identity +
                    "env RULES_RUNNER_DIGEST=${rules.runnerDigest} ./node_modules/.bin/tsx test/broker.ts " +
                    mode + " /tmp/fixtures ../.."))
            print(server.succeed("journalctl -u 'rules-*' | grep peak_bytes | tail"))
      ''}
      with subtest("fail closed with runsc disabled"):
          for name in ["play0", "play1"]:
              directory = "/run/systemd/system/rules-" + name + ".service.d"
              server.succeed("mkdir -p " + directory)
              server.succeed("printf '[Service]\\nInaccessiblePaths=${pkgs.gvisor}\\n' > " + directory + "/test.conf")
          server.succeed("systemctl daemon-reload")
          server.succeed(game + hostile("unavailable"))
          services()
    '';
  }
