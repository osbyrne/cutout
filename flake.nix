{
  description = "cutout development environment";

  inputs = {
    nixpkgs.url = "https://channels.nixos.org/nixos-unstable/nixexprs.tar.zst";
    git-hooks.url = "github:cachix/git-hooks.nix";
    git-hooks.inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs =
    {
      self,
      nixpkgs,
      git-hooks,
      ...
    }:
    let
      systems = [
        "aarch64-darwin"
        "x86_64-darwin"
        "aarch64-linux"
        "x86_64-linux"
      ];
      forAllSystems =
        f:
        nixpkgs.lib.genAttrs systems (
          system:
          f {
            inherit system;
            pkgs = nixpkgs.legacyPackages.${system};
          }
        );
    in
    {
      checks = forAllSystems (
        { system, pkgs }:
        {
          pre-commit-check = git-hooks.lib.${system}.run {
            src = self;
            hooks = {
              nixfmt.enable = true;
              oxfmt = {
                enable = true;
                package = pkgs.oxfmt;
              };
              oxlint = {
                enable = true;
                package = pkgs.oxlint;
              };
            };
          };
        }
      );

      devShells = forAllSystems (
        { system, pkgs }:
        let
          preCommit = self.checks.${system}.pre-commit-check;
        in
        {
          default = pkgs.mkShellNoCC {
            packages = [
              pkgs.bun
              pkgs.nodejs_24
              pkgs.oxlint
              pkgs.oxfmt
            ]
            ++ preCommit.enabledPackages;
            shellHook = preCommit.shellHook;
          };
        }
      );
    };
}
