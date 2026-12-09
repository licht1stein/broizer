# NixOS module: broizer and Chromium on PATH for every user, and nothing else.
#
# It deliberately starts no daemon at boot. The agent's MCP shim (`broizer mcp`)
# starts the daemon on demand. In a VM cloned from a shared image that matters:
# state left in the home (or a daemon alive when a RAM snapshot is taken) would
# give every clone the same install key, pins and browser (docs/design.md 3.4).
# An image build that ran broizer ends with `broizer-bake-stop` (or `broizer
# stop --purge` as the user). Only there: in a hook that also runs in live
# guests it deletes people's comments (docs/nix.md).
#
# Memory: daemon plus headless Chromium add 380 to 490 MB. A 768 MB guest hangs
# on the first goto, 1024 MB works, 1536 MB is comfortable (docs/nix.md).
self:
{ config, lib, pkgs, ... }:
let
  cfg = config.services.broizer;
  chromium = cfg.package.chromium or null;

  # Purges the state of cfg.user: as that user directly, or from root via
  # runuser (HOME becomes the user's; root's XDG dirs must not leak in).
  bakeStop = pkgs.writeShellApplication {
    name = "broizer-bake-stop";
    runtimeInputs = [ pkgs.util-linux pkgs.coreutils ];
    text = ''
      if [ "$(id -u)" = 0 ]; then
        exec runuser -u ${lib.escapeShellArg cfg.user} -- env -u XDG_RUNTIME_DIR -u XDG_STATE_HOME ${lib.getExe cfg.package} stop --purge
      fi
      exec ${lib.getExe cfg.package} stop --purge
    '';
  };
in
{
  options.services.broizer = {
    enable = lib.mkEnableOption "broizer (browser comments and browser control for coding agents; the daemon starts on demand)";
    package = lib.mkOption {
      type = lib.types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.default;
      defaultText = lib.literalExpression "broizer.packages.\${pkgs.stdenv.hostPlatform.system}.default";
      description = "The broizer package. On Linux it defaults BROIZER_CHROME to its Chromium.";
    };
    user = lib.mkOption {
      type = lib.types.str;
      default = "dev";
      example = "alice";
      description = ''
        The user whose daemon state `broizer-bake-stop` removes when it is run as
        root.
      '';
    };
  };

  config = lib.mkIf cfg.enable {
    environment.systemPackages = [ cfg.package bakeStop ] ++ lib.optional (chromium != null) chromium;
  };
}
