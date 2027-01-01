{
  config,
  pkgs,
  ...
}: let
  postgres = "${pkgs.util-linux}/bin/runuser -u postgres -- ${config.services.postgresql.package}/bin";
  sync = "/var/lib/automerge-sync";
  # Restic silently excludes everything inside its own cache directory.
  snapshot = "/var/cache/digitable-snapshot";
in {
  environment.systemPackages = [pkgs.sqlite];
  sops.secrets.restic-password = {};
  sops.secrets.backup-key-id = {};
  sops.secrets.backup-application-key = {};
  sops.templates."backup.env".content = ''
    AWS_ACCESS_KEY_ID=${config.sops.placeholder.backup-key-id}
    AWS_SECRET_ACCESS_KEY=${config.sops.placeholder.backup-application-key}
    AWS_DEFAULT_REGION=eu-central-003
  '';
  services.restic.backups.digitable = {
    repository = "s3:https://s3.eu-central-003.backblazeb2.com/digitable-backups";
    passwordFile = config.sops.secrets.restic-password.path;
    environmentFile = config.sops.templates."backup.env".path;
    initialize = true;
    timerConfig = {
      OnCalendar = "03:00";
      Persistent = true;
    };
    paths = [snapshot];
    backupPrepareCommand = ''
      #!${pkgs.runtimeShell}
      set -eu
      test "$AWS_ACCESS_KEY_ID" != SET_BEFORE_INSTALL || { echo "Configure backup credentials in SOPS"; exit 1; }
      umask 077
      rm -rf ${snapshot}
      mkdir ${snapshot}
      ${postgres}/pg_dump -Fc -Z0 digitable > ${snapshot}/digitable.dump
      ${pkgs.sqlite}/bin/sqlite3 -readonly ${sync}/repo.sqlite ".timeout 10000" ".backup ${snapshot}/repo.sqlite"
      test "$(stat -c %s ${sync}/server.key)" = 32
      cp ${sync}/server.key ${snapshot}/server.key
    '';
    backupCleanupCommand = "rm -rf ${snapshot}";
    pruneOpts = ["--keep-last 3"];
    runCheck = true;
  };
  systemd.services.restic-backups-digitable = {
    after = ["postgresql.service" "sync-server.service"];
    onFailure = ["backup-failed.service"];
  };
  systemd.services.backup-failed.script = ''
    ${pkgs.util-linux}/bin/wall "Digitable backup failed. Check journalctl -u restic-backups-digitable"
  '';
}
