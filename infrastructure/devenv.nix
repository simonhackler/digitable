{
  inputs,
  pkgs,
  ...
}: {
  outputs.test = import ./test.nix {inherit pkgs inputs;};
  machines.studio = {
    system = "x86_64-linux";
    target.host = "root@digitable.ink";
    hardware.facter = null;
    install.copyHostKeys = true;
    install.extraFiles."/var/lib/sops-nix/key" = {
      source = "studio.age";
      mode = "0600";
    };
    nixos.imports = [
      inputs.sops-nix.nixosModules.sops
      ./machine.nix
      ./services.nix
      ./backups.nix
    ];
    deploy.healthCheck = ''
      set -eu
      for unit in postgresql db-migrate studio app game-server sync-server caddy; do
        /run/current-system/sw/bin/systemctl is-active --quiet "$unit"
      done
      # Sync binds only after PostgreSQL has accepted LISTEN project_access.
      ${pkgs.curl}/bin/curl -sS --max-time 5 --retry 8 --retry-connrefused --retry-delay 2 \
        http://127.0.0.1:3003/ >/dev/null
      for url in https://digitable.ink/ https://digitable.ink/app https://digitable.ink/game/__healthcheck; do
        ${pkgs.curl}/bin/curl -fsS --resolve digitable.ink:443:127.0.0.1 \
          --max-time 5 --retry 8 --retry-delay 2 --retry-all-errors "$url" >/dev/null
      done
    '';
  };
}
