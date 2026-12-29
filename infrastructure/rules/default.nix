{pkgs}: let
  jobs = import ../../packages/rules-jobs/default.nix {inherit pkgs;};
  probe =
    pkgs.pkgsStatic.runCommand "rules-probe" {
      nativeBuildInputs = [pkgs.pkgsStatic.stdenv.cc];
    } ''
      mkdir -p "$out/bin"
      $CC -static -O2 ${./probe/main.c} -o "$out/bin/job"
    '';
  image = name: job: let
    closure = pkgs.closureInfo {rootPaths = [job];};
    # Copy only this entrypoint's runtime closure. No host store bind, even
    # read-only, and no symlink back to the host filesystem.
    root = pkgs.runCommand "rules-${name}-root" {} ''
      mkdir -p "$out"/{nix/store,dev,proc,sys,tmp}
      while read -r p; do
        cp -a "$p" "$out/nix/store/"
      done < ${closure}/store-paths
      ${pkgs.lib.optionalString (name == "run") ''touch "$out/game.js"''}
    '';
    bind = source: destination: mode: {
      inherit source destination;
      type = "bind";
      options = ["bind" mode "nodev" "nosuid" "noexec"];
    };
    spec = {
      ociVersion = "1.0.2";
      root = {
        path = "${root}";
        readonly = true;
      };
      process = {
        cwd = "/";
        args = ["${job}/bin/job"];
        env = [];
        user = {
          uid = 65534;
          gid = 65534;
        };
        capabilities = {};
        noNewPrivileges = true;
        rlimits = [
          {
            type = "RLIMIT_NOFILE";
            hard = 128;
            soft = 128;
          }
          {
            type = "RLIMIT_CORE";
            hard = 0;
            soft = 0;
          }
          {
            type = "RLIMIT_NPROC";
            hard = 64;
            soft = 64;
          }
        ];
      };
      linux.namespaces = map (type: {inherit type;}) ["pid" "ipc" "uts" "mount" "network"];
      mounts =
        [
          {
            destination = "/proc";
            type = "proc";
            source = "proc";
            options = ["ro" "nosuid" "nodev" "noexec"];
          }
          (bind "/tmp/scratch" "/tmp" (
            if name == "build" || name == "run"
            then "rw"
            else "ro"
          ))
        ]
        ++ pkgs.lib.optional (name == "run") (bind "/tmp/game.js" "/game.js" "ro");
    };
  in
    pkgs.writeTextDir "${name}/config.json" (builtins.toJSON spec);
  digest = drv: builtins.hashString "sha256" (builtins.unsafeDiscardStringContext (toString drv));
in {
  configs = pkgs.symlinkJoin {
    name = "rules-configs";
    paths = pkgs.lib.mapAttrsToList image (jobs // {inherit probe;});
  };
  runnerDigest = digest jobs.run;
  builderDigest = digest jobs.build;
  broker = pkgs.buildGoModule {
    pname = "rules-broker";
    version = "1";
    src = ./.;
    vendorHash = null;
    env.GOEXPERIMENT = "jsonv2";
    ldflags = ["-s" "-w"];
  };
}
