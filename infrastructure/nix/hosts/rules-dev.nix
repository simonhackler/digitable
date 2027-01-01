# Only the broker and its launchers run in the VM. QEMU forwards connections
# from worktree-private Unix sockets; no TCP listener is opened on the host.
{
  nixpkgs,
  system,
}: let
  # Unix hostfwd requires the newer QEMU in the development toolchain.
  lock = builtins.fromJSON (builtins.readFile ../../../devenv.lock);
  host = import (builtins.fetchTree lock.nodes.nixpkgs-src.locked) {inherit system;};
  guest = nixpkgs.lib.nixosSystem {
    inherit system;
    modules = [
      ../modules/rules.nix
      ({
        lib,
        modulesPath,
        pkgs,
        ...
      }: let
        # Preserve half-close: the broker reads EOF before returning a result.
        relay = port: role: {
          wantedBy = ["multi-user.target"];
          serviceConfig = {
            DynamicUser = true;
            ExecStart = "${pkgs.socat}/bin/socat -t 36 TCP4-LISTEN:${toString port},reuseaddr,fork,max-children=8 UNIX-CONNECT:/run/digitable-rules/${role}.sock";
            Restart = "on-failure";
          };
        };
      in {
        system.stateVersion = "25.11";
        nix.enable = false;
        networking.hostName = "rules";
        networking.firewall.allowedTCPPorts = [8101 8102];
        services.digitable-rules.enable = true;
        systemd.services = {
          app = relay 8101 "publish";
          game-server = relay 8102 "play";
          sync-server.enable = false;
          rules-broker.serviceConfig.StandardError = "journal+console";
        };
        virtualisation.vmVariant = {config, ...}: {
          virtualisation = {
            cores = 4;
            memorySize = 6144;
            graphics = false;
            diskImage = null;
            sharedDirectories = lib.mkForce {};
            restrictNetwork = true;
            qemu.package = host.qemu_kvm;
            # Cache the read-only guest store between starts. The default VM
            # launcher would copy several GiB on every `devenv up`.
            mountHostNixStore = false;
            fileSystems."/nix/store" = {
              device = "/dev/vda";
              fsType = "squashfs";
              neededForBoot = true;
            };
            qemu.drives = [
              {
                file = toString (pkgs.callPackage (modulesPath + "/../lib/make-squashfs.nix") {
                  storeContents = [config.system.build.toplevel];
                  comp = "zstd -Xcompression-level 1";
                });
                driveExtraOpts = {
                  format = "raw";
                  readonly = "on";
                };
              }
            ];
          };
        };
      })
    ];
  };
  env = guest.config.systemd.services.app.environment;
in
  guest.pkgs.runCommand "rules-dev" {} ''
    mkdir -p "$out"
    ln -s ${guest.config.system.build.vm}/bin/run-rules-vm "$out/run"
    cat > "$out/env" <<'EOF'
    export RULES_RUNNER_DIGEST=${env.RULES_RUNNER_DIGEST}
    export RULES_BUILDER_DIGEST=${env.RULES_BUILDER_DIGEST}
    EOF
  ''
