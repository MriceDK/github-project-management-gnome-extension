# GhTray for GNOME

A GNOME Shell extension port of [GhTray](https://github.com/RuneHerreman/github-system-tray). It shows your team's GitHub work and the CI status of your repository in the top bar.

- **Top bar:** the faces of people with active work (the dot is their status), the number of active items, and a CI dot for the default branch.
- **Dropdown:** each person with their issue or PR and its checks, PRs waiting for your review, and CI/CD (default branch, your branch, recent workflow runs, deployment).
- **My work:** issues and pull requests assigned to you and PRs you opened, with their review state and checks (in this view, or everywhere on GitHub).
- **Milestones:** open milestones of the view's repositories, split into *Now* (overdue and the next one due) and *Upcoming*, each with a progress bar. Click one for its details: progress by state (done, in review, in progress, blocked, to do), open and recently closed issues and PRs, and the commits on its pull requests.
- **Project overview:** open PRs and issues, PRs merged in the last 7 days, PR review states (awaiting review, approved, changes requested, draft) and how many items sit in each board column.
- **Notifications:** when the default branch goes red (or green again), someone asks for your review, something is assigned to you, your PR is approved or gets changes requested, or its checks fail. **Do not disturb** in the dropdown mutes them, either until you turn it off or for 1 h / 4 h / until tomorrow morning.
- **Appearance** (Settings › Appearance): top-bar style (faces, icon + count, text, or just the CI dot), review badge, colour scheme (GitHub, pastel, colour-blind safe, muted), dropdown layout (tabs *Team · Mine · Project*, or one list), density, width, and which sections to show.

It uses the same data and rules as the Windows app: project board columns, open PRs, assigned issues, `blocked` labels, and recent committers. Every 15 s it does a cheap ETag/board-stamp check and refreshes only when something changed.

Requires GNOME Shell 48–51.

## Install (NixOS + Home Manager flake)

1. Add the input to `~/.config/home-manager/flake.nix`:

   ```nix
   inputs.ghtray = {
     url = "path:/home/mauricedk/Personal/gnome-project-management";
     inputs.nixpkgs.follows = "nixpkgs";
   };
   ```

   Pass it to the modules (`outputs = { nixpkgs, home-manager, ghtray, ... }:`) and add the module:

   ```nix
   modules = [ ./home.nix ghtray.homeManagerModules.default ];
   ```

2. Enable it in `home.nix`:

   ```nix
   programs.ghtray.enable = true;
   ```

   This installs and enables the extension and puts `gh` on your PATH.

3. `home-manager switch --flake ~/.config/home-manager`, then **log out and back in**. On Wayland, GNOME Shell only discovers new extensions at login.

4. Sign in to GitHub once:

   ```sh
   gh auth login -s read:project,read:org
   ```

5. Click the GhTray icon › **Settings…** and add a view: pick an account, an optional board and its active columns, and one or more repositories.

After you change the source, run `nix flake update ghtray` in the home-manager directory before switching. A `path:` input is copied when you lock it.

### Without the module

`nix build` gives `result/share/gnome-shell/extensions/ghtray@ghtray.local`. You can add `ghtray.packages.x86_64-linux.default` to `programs.gnome-shell.extensions`, or copy the folder to `~/.local/share/gnome-shell/extensions/` and run `gnome-extensions enable ghtray@ghtray.local`.

## Differences from the Windows app

| Windows | GNOME |
|---|---|
| Taskbar pill + tray icon | One top-bar button |
| `config.json` next to the exe | GSettings (`org.gnome.shell.extensions.ghtray`), edited in the preferences window |
| Per-owner `accounts` map | One account per view |
| Pin button, screenshot handling | Not needed: it's a normal Shell menu |
| Start with Windows | Enabled with the extension |

## Layout

```
extension/
  extension.js      enable/disable, notification source
  indicator.js      top-bar button, dropdown, refresh loop, notifications
  widgets.js        St helpers (faces, rows, pills)
  prefs.js          libadwaita preferences (views editor, general)
  lib/              no Shell imports, shared with prefs
    client.js       GitHub fetch + change detection (port of GitHubClient.cs)
    catalog.js      lookups for prefs (logins, boards, columns, repos)
    api.js          libsoup GraphQL/REST transport, gh tokens
    config.js       views, validation
    model.js        statuses, colours, formatting
    avatars.js      avatar cache (~/.cache/ghtray/avatars)
    repoFolder.js   origin remote + branch of a local clone
    proc.js         subprocess helper (gh/git paths baked in by Nix)
package.nix, flake.nix
```

Logs: `journalctl --user -f -o cat /run/current-system/sw/bin/gnome-shell | grep -i ghtray`
