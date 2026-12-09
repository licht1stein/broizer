{
  description = "broizer: comments on any web page, pushed to coding agents over MCP";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      # `nix build` / `nix profile install github:licht1stein/broizer`.
      packages = forAll (pkgs: rec {
        broizer = pkgs.callPackage ./nix/package.nix { };
        default = broizer;
      });

      # services.broizer: package and Chromium system-wide, no daemon at boot,
      # `broizer-bake-stop` for image bakes (docs/nix.md).
      nixosModules.default = import ./nix/module.nix self;

      # Linux: build the package, and evaluate the module in a minimal NixOS
      # system (eval only: the check writes the system's .drv path, no VM).
      checks = nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" ] (system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          guest = nixpkgs.lib.nixosSystem {
            modules = [
              self.nixosModules.default
              {
                nixpkgs.hostPlatform = system;
                services.broizer.enable = true;
                boot.loader.grub.enable = false;
                fileSystems."/" = { device = "none"; fsType = "tmpfs"; };
                system.stateVersion = "26.05";
              }
            ];
          };
          names = map (p: p.name) guest.config.environment.systemPackages;
        in
        {
          package = self.packages.${system}.default;
          module = assert builtins.elem "broizer-bake-stop" names;
            pkgs.writeText "broizer-module-eval" (builtins.unsafeDiscardStringContext guest.config.system.build.toplevel.drvPath);
        });

      devShells = forAll (pkgs:
        let
          # Linux: a pinned Chromium from nixpkgs drives the browser tests, the
          # smoke test and the benchmark (there is no Google Chrome for Linux
          # arm64). macOS: nixpkgs has no Chromium there; broizer finds the
          # system Chrome, or `broizer install --browser` downloads one.
          chromium = pkgs.lib.optional pkgs.stdenv.hostPlatform.isLinux pkgs.chromium;
        in
        {
          default = pkgs.mkShell {
            packages = [ pkgs.nodejs_22 ] ++ chromium
              # tailcat: the tunnel behind `broizer share` (docs/design.md).
              ++ pkgs.lib.optional (pkgs.lib.meta.availableOn pkgs.stdenv.hostPlatform pkgs.tailcat) pkgs.tailcat;
            shellHook = ''
              ${pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
                export BROIZER_CHROME="''${BROIZER_CHROME:-${pkgs.chromium}/bin/chromium}"
                export CHROME="''${CHROME:-$BROIZER_CHROME}"   # test/smoke reads CHROME
              ''}
            '';
          };
        });
    };
}
