{
  config,
  lib,
  pkgs,
  ...
}: let
  cfg = config.services.digitable-rules;
  rules = import ../../rules {inherit pkgs;};
  program = "${rules.broker}/bin/rules";
  slots = {
    publish0 = "publish";
    play0 = "play";
    play1 = "play";
  };
  socket = name: group: service: {
    wantedBy = ["sockets.target"];
    listenStreams = ["/run/digitable-rules/${name}.sock"];
    socketConfig = {
      DirectoryMode = "0755";
      SocketMode = "0660";
      SocketGroup = group;
      Service = "${service}.service";
      Backlog = 8;
      RemoveOnStop = true;
      TriggerLimitIntervalSec = 0;
    };
  };
  limits = cpu: high: max: tasks: {
    CPUQuota = "${toString cpu}%";
    MemoryHigh = "${toString high}M";
    MemoryMax = "${toString max}M";
    MemorySwapMax = 0;
    TasksMax = tasks;
    CPUAccounting = true;
    MemoryAccounting = true;
    TasksAccounting = true;
    IOAccounting = true;
  };
  hardened = {
    PrivateNetwork = true;
    NoNewPrivileges = true;
    PrivateDevices = true;
    ProtectSystem = "strict";
    ProtectHome = true;
    RestrictSUIDSGID = true;
    LockPersonality = true;
    LimitNOFILE = 512;
    LimitCORE = 0;
    KillMode = "control-group";
    TimeoutStopSec = 1;
    InaccessiblePaths = [
      "-/run/postgresql"
      "-/run/secrets"
      "-/run/secrets.d"
      "-/run/credentials"
      "-/var/lib"
      "-/run/systemd/private"
      "-/run/dbus"
      "-/run/nix"
      "-/nix/var/nix/daemon-socket"
    ];
  };
  launch = name: role: let
    pub = role == "publish";
  in {
    description = "Rootless rules launch slot ${name}";
    startLimitIntervalSec = 0;
    serviceConfig =
      hardened
      // (
        if pub
        then limits 100 960 1088 144
        # Keep each systrap sentry and its threads on one CPU. Spinning
        # across cores otherwise consumes much of the 25% play quota.
        else
          (limits 25 256 288 80)
          // {
            CPUAffinity =
              if name == "play0"
              then "0"
              else "1";
          }
      )
      // {
        User = "rules-${name}";
        Slice = "rules-${role}.slice";
        ExecStart = "${program} launch ${role} ${pkgs.gvisor}/bin/runsc ${rules.configs}";
        Delegate = "cpu memory pids";
        DelegateSubgroup = "supervisor";
        TemporaryFileSystem = "/tmp:mode=1777,nosuid,nodev,size=${
          if pub
          then "64M"
          else "12M"
        },nr_inodes=1024";
        RuntimeMaxSec =
          if pub
          then 36
          else 11;
        OOMPolicy = "kill";
      };
  };
  slotAttrs = f: lib.mapAttrs' (name: role: lib.nameValuePair "rules-${name}" (f name role)) slots;
  internal = {
    after = ["rules-token.service"];
    requires = ["rules-token.service"];
    serviceConfig.LoadCredential = "rules-token:/var/lib/digitable-private/token";
    environment.RULES_ENABLED = "1";
  };
  digests = {
    RULES_RUNNER_DIGEST = rules.runnerDigest;
    RULES_BUILDER_DIGEST = rules.builderDigest;
  };
in {
  options.services.digitable-rules.enable = lib.mkEnableOption "isolated hosted rules";
  config = lib.mkIf cfg.enable {
    users.groups =
      {
        rules-publish = {};
        rules-play = {};
        rules-broker = {};
      }
      // slotAttrs (_: _: {});
    users.users =
      {
        rules-broker = {
          isSystemUser = true;
          group = "rules-broker";
        };
      }
      // slotAttrs (name: _: {
        isSystemUser = true;
        group = "rules-${name}";
      });

    systemd.slices = {
      rules.sliceConfig =
        limits 200 1664 1792 336
        // {
          IOWeight = 10;
          IOReadBandwidthMax = "/ 100M";
          IOWriteBandwidthMax = "/ 10M";
        };
      rules-publish.sliceConfig = limits 100 960 1088 144;
      rules-play.sliceConfig = limits 50 512 576 160;
    };
    systemd.sockets =
      {
        rules-publish = socket "publish" "rules-publish" "rules-broker";
        rules-play = socket "play" "rules-play" "rules-broker";
      }
      // slotAttrs (name: _: socket name "rules-broker" "rules-${name}");
    systemd.services =
      {
        rules-token = {
          description = "Initialize the private rules endpoint and idempotency credential";
          serviceConfig = {
            Type = "oneshot";
            RemainAfterExit = true;
            StateDirectory = "digitable-private";
            StateDirectoryMode = "0700";
            UMask = "0077";
          };
          script = ''
            cd /var/lib/digitable-private
            if [ ! -e token ]; then
              ${pkgs.openssl}/bin/openssl rand -hex 32 > token.new
              mv token.new token
            fi
            grep -qxE '[0-9a-f]{64}' token
          '';
        };
        app = lib.mkMerge [
          internal
          {
            serviceConfig.SupplementaryGroups = ["rules-publish"];
            environment = digests;
          }
        ];
        game-server = lib.mkMerge [
          internal
          {
            serviceConfig.SupplementaryGroups = ["rules-play"];
            environment = digests;
          }
        ];
        sync-server = internal;
        rules-broker = {
          description = "Digitable rules broker";
          wantedBy = ["multi-user.target"];
          requires = ["rules-publish.socket" "rules-play.socket"];
          after = ["rules-publish.socket" "rules-play.socket"] ++ map (n: "rules-${n}.socket") (builtins.attrNames slots);
          serviceConfig =
            hardened
            // limits 50 112 128 32
            // {
              User = "rules-broker";
              Slice = "rules.slice";
              ExecStart = "${program} broker ${rules.runnerDigest}";
              Sockets = ["rules-publish.socket" "rules-play.socket"];
              Restart = "on-failure";
              RestartSec = 1;
              PrivateTmp = true;
              ProtectControlGroups = true;
              ProtectKernelTunables = true;
              RestrictAddressFamilies = ["AF_UNIX"];
              RestrictNamespaces = true;
              CapabilityBoundingSet = "";
            };
        };
      }
      // slotAttrs launch;
  };
}
