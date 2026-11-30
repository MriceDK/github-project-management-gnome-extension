{
  description = "GhTray for GNOME: your team's GitHub work and CI status in the top bar";

  inputs.nixpkgs.url = "github:nixos/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAll (pkgs: rec {
        ghtray = pkgs.callPackage ./package.nix { };
        default = ghtray;
      });

      overlays.default = final: _prev: {
        gnome-shell-extension-ghtray = final.callPackage ./package.nix { };
      };

      # Home Manager: imports = [ ghtray.homeManagerModules.default ]; programs.ghtray.enable = true;
      homeManagerModules.default =
        {
          config,
          lib,
          pkgs,
          ...
        }:
        let
          cfg = config.programs.ghtray;
        in
        {
          options.programs.ghtray = {
            enable = lib.mkEnableOption "the GhTray GNOME Shell extension";
            package = lib.mkOption {
              type = lib.types.package;
              default = self.packages.${pkgs.stdenv.hostPlatform.system}.default;
              description = "The GhTray extension package.";
            };
          };

          config = lib.mkIf cfg.enable {
            # Installs the extension, enables it, and puts gh on your PATH for `gh auth login`.
            programs.gnome-shell.enable = true;
            programs.gnome-shell.extensions = [ { package = cfg.package; } ];
            home.packages = [ pkgs.gh ];
          };
        };

      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.gh
            pkgs.glib
            pkgs.gjs
            pkgs.nodejs
          ];
        };
      });
    };
}
