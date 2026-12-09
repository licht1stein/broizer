# broizer with Nix

The flake gives three things.

## Development shell

`direnv allow` (or `nix develop`) gives Node 22, Chromium on Linux, and tailcat. See the README's Development section.

## Package

```bash
nix profile install github:licht1stein/broizer
```

`packages.default` is broizer with Playwright included. On Linux the `broizer` binary defaults `BROIZER_CHROME` to the Chromium from nixpkgs, unless you set it yourself. When broizer runs from the Nix store, `broizer init` writes the plain command `broizer` into `.mcp.json` and the hooks (store paths change on upgrade); `--bare` forces that anywhere.

## NixOS module

```nix
{
  inputs.broizer.url = "github:licht1stein/broizer";
  # in a NixOS configuration:
  imports = [ broizer.nixosModules.default ];
  services.broizer.enable = true;
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `services.broizer.enable` | `false` | Install broizer and Chromium system-wide. |
| `services.broizer.package` | this flake's package | The broizer package to install. |
| `services.broizer.user` | `"dev"` | Whose state `broizer-bake-stop` removes when it is run as root. |

The module starts **no daemon at boot**. The agent's MCP shim starts it on the first tool call. Under a systemd user manager the daemon gets its own transient unit (`broizer-daemon-<hash>.service`), so it outlives the command that started it. That matters where every forwarded command runs in a unit of its own that is killed as a whole when the command ends: without it the daemon, its browser and the wake marks die with each agent session.

## VM images and snapshots

If several machines are cloned from one VM image or RAM snapshot, daemon state in it is shared by all of them: the install key and the comments (files in the state directory) and, if the daemon is running when a RAM snapshot is taken, the browser too. Verified with two clones of one image: with state left in the image both had the same install key; without, each made its own.

Nothing creates that state unless the image build itself runs broizer (the module starts no daemon), so most builds need no extra step. If yours runs broizer, end the build with

```bash
broizer stop --purge      # or, as root: broizer-bake-stop
```

`--purge` stops the daemon and deletes its state directory; it asks nothing and is safe to run twice.

**Run it in the image build only.** Do not put it in a hook that the VM tool also runs in live machines (for example a "stop the stack" step that is repeated when a running guest is switched to another commit): there it stops the agent's browser and deletes the comments people left. This was seen in testing.

### Memory

Measured on x86-64 (NixOS microVM, 2 vCPUs, no swap, a static page): the daemon plus headless Chromium add 380 to 490 MB to the guest.

| Guest memory | Result |
| --- | --- |
| 768 MB | The first `goto` never returns (no OOM kill; the guest thrashes). |
| 1024 MB | Works. First `goto` 14 s, 260 MB left. |
| 1536 MB | Works. First `goto` 8 s, 700 MB left. |
| 4096 MB | First `goto` 7.5 s. |

Give the guest 1.5 GB plus what your app needs; 2 GB is a reasonable default for a small app.

### The agent outside the VM

When the agent runs on the host and its commands are forwarded into the guest:

- Forward the `broizer` command itself (the agent starts `broizer mcp` directly, without a shell). Hooks run through `sh -c`, which such bridges usually forward anyway.
- Let `CLAUDE_CODE_ENTRYPOINT` through to forwarded commands. Without it the wake hook waits in a headless run (seen: it hung until killed); with it, it exits 0 at once.
- `BROIZER_*` variables set by the agent for its children need the same rule. Variables set in the shell that starts the agent must also be let into the agent's sandbox.
- If the app runs as another user than the daemon, list its origins in `.broizer.json` (`broizer init --bare --origin http://localhost:8080`): the daemon cannot read another user's working directory, and comments go to the inbox instead of the project. One of `localhost` / `127.0.0.1` is enough. An app running as the same user needs no config.
- Screenshot and upload paths must be inside the shared checkout (or the bridge's shared temp directory). `/tmp` and the host home exist on one side only.
- Suspending the guest ends the forwarded commands: the MCP shim and a waiting wake hook exit (255). The daemon, its browser and the comments survive suspend and resume, but the agent may have to be restarted, and a comment made right after resume can be swallowed by the hook process left behind in the guest (it still shows in `list_pending` and in the prompt hook).
