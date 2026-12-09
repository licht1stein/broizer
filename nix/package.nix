# broizer as a Nix package: the npm package as published (no build step), with
# its optional dependency playwright-core so the agent can drive a browser.
# On Linux the binary defaults BROIZER_CHROME to nixpkgs Chromium (there is no
# Google Chrome for Linux arm64, and a NixOS guest has none); a BROIZER_CHROME
# set by the caller still wins. macOS: nixpkgs has no Chromium, so broizer finds
# the system Chrome as it does when installed with npm.
{ lib, stdenv, buildNpmPackage, nodejs_22, makeWrapper, chromium }:
let
  pkgJson = lib.importJSON ../package.json;
  withChromium = stdenv.hostPlatform.isLinux && lib.meta.availableOn stdenv.hostPlatform chromium;
in
buildNpmPackage {
  pname = "broizer";
  inherit (pkgJson) version;

  # Only what the package needs, so editing docs or tests does not rebuild it.
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../package.json
      ../package-lock.json
      ../README.md
      ../LICENSE
      ../NOTICE
      ../src
      ../client
      ../extension
      ../pi
      ../plugin
      ../.claude-plugin
    ];
  };

  nodejs = nodejs_22;
  # Update when package-lock.json changes: set lib.fakeHash, nix build, copy "got".
  npmDepsHash = "sha256-Yr6vY8nzBkVQtvdXbFwUU6PitIHSwlDXVTyKZKLcyDk=";
  dontNpmBuild = true;

  nativeBuildInputs = [ makeWrapper ];
  postInstall = lib.optionalString withChromium ''
    wrapProgram $out/bin/broizer --set-default BROIZER_CHROME ${lib.getExe chromium}
  '';

  # The NixOS module installs this same Chromium system-wide.
  passthru.chromium = if withChromium then chromium else null;

  meta = {
    description = pkgJson.description;
    homepage = "https://github.com/licht1stein/broizer";
    license = lib.licenses.asl20;
    mainProgram = "broizer";
    platforms = lib.platforms.linux ++ lib.platforms.darwin;
  };
}
