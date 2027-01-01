# Eclipse on Nix

The `flake.nix` exposes three things:

- `packages.Eclipse` (also `packages.default`) — the installable app
- `overlays.default` — an overlay for nixpkgs
- `devShells.default` — a shell for hacking on Eclipse

## Install into your system config (Flakes)

Add the input:

```nix
{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    Eclipse.url = "github:valzevox/eclipse-pc";
  };

  outputs = { self, nixpkgs, Eclipse, ... }: {
    nixosConfigurations.myhost = nixpkgs.lib.nixosSystem {
      system = "x86_64-linux";
      modules = [
        ({ pkgs, ... }: {
          environment.systemPackages = [ Eclipse.packages.x86_64-linux.default ];
        })
      ];
    };
  };
}
```

For home-manager, inside your home config:

```nix
{
  inputs.Eclipse.url = "github:valzevox/eclipse-pc";

  outputs = { nixpkgs, home-manager, Eclipse, ... }: {
    homeConfigurations.you = home-manager.lib.homeManagerConfiguration {
      pkgs = nixpkgs.legacyPackages.x86_64-linux;
      modules = [
        ({ pkgs, ... }: {
          home.packages = [ Eclipse.packages.x86_64-linux.default ];
        })
      ];
    };
  };
}
```

## Install via an overlay

Useful when you want `pkgs.Eclipse` available everywhere rather than referencing `Eclipse.packages...` directly:

```nix
{
  inputs.Eclipse.url = "github:valzevox/eclipse-pc";

  outputs = { nixpkgs, Eclipse, ... }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs {
        inherit system;
        overlays = [ Eclipse.overlays.default ];
      };
    in {
      nixosConfigurations.myhost = pkgs.lib.nixosSystem {
        inherit system;
        modules = [{ environment.systemPackages = [ pkgs.Eclipse ]; }];
      };
    };
}
```

## One-off / user installs (no config change)

```bash
# install into your profile
nix profile install github:valzevox/eclipse-pc

# or just run it once
nix run github:valzevox/eclipse-pc

# from a local checkout
nix profile install .
nix run .
```

After installing, `Eclipse` is on your `PATH` and a `Eclipse` desktop entry + icon are registered.

## Development shell

```bash
git clone https://github.com/rootscripts/Eclipse
cd Eclipse
nix develop          # nodejs, python3, yt-dlp, ffmpeg
npm install
npm start
```

## Notes

- The package wraps the nixpkgs `electron` with the app directory and puts `yt-dlp` and `ffmpeg` on `PATH`, so Eclipse finds them instead of self-downloading.
- `npmDepsHash` in `flake.nix` must be updated whenever `package.json`/`package-lock.json` change. Rebuild with a wrong/placeholder hash and copy the reported `got:` value, or regenerate it with `nix-prefetch-npm-deps` / `prefetch-npm-deps`.
