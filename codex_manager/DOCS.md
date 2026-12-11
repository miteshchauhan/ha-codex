# Codex Manager

Open the dashboard using **Open Web UI** on the add-on page, or show **Codex Manager** in the sidebar. Use a Supervisor release that forwards the authenticated ingress user ID and administrator group. The add-on maintains one shared Codex account for the installation. Sign in only with the account intended for this Home Assistant instance.

## Remote control

1. Choose **Sign in with ChatGPT**, scan the QR code or open the verification link, and enter the displayed device code. ChatGPT workspace policy can govern device authorization.
2. With **Remote control on startup** enabled, Codex Manager starts the managed daemon after sign-in and waits for the remote service to connect. The health indicator tracks the local daemon. The connection badge tracks upstream remote-control status.
3. Choose **Pair a device** and enter the short-lived code in the Codex remote setup of a supported ChatGPT client. If the code expires, request another.
4. **Stop** disables remote control and stops the managed daemon. **Restart daemon** stops and starts it. Both can interrupt active remote work. **Sign out** closes dashboard terminals, stops remote control, and asks the CLI to remove its credentials.

OpenAI documents the CLI’s manual pairing command for managed clients and SSH workflows. The public ChatGPT remote-connections guide covers desktop hosts. Linux-to-client pairing requires a client and account that accept a manual code. [Codex CLI commands](https://learn.chatgpt.com/docs/developer-commands#codex-remote-control) · [Remote connections guide](https://learn.chatgpt.com/docs/remote-connections)

The uptime shown is how long the dashboard has continuously observed the current running version. Fast same-version restarts between probes may be invisible. Home Assistant’s **Watchdog** restarts the container when its dashboard health endpoint stops responding. Daemon recovery runs inside the container, with backoff up to 15 minutes when repeated starts fail.

## Configuration

Save changes in the add-on’s **Configuration** tab and restart the add-on.

| Option | Default | Behavior |
| --- | --- | --- |
| `auto_cli_updates` | `true` | Check the npm registry at startup and approximately every six hours, and install newer compatible CLI releases. |
| `auto_daemon_recovery` | `true` | Retry failed starts and recover after the managed daemon exits. Manual start remains available. |
| `health_check_interval` | `30` | Seconds between background checks. Valid range is 10–300. |
| `remote_control_startup` | `true` | Start remote control once ChatGPT authentication is detected. Changes made with Start and Stop apply until the add-on next boots. |
| `workspace_directory` | `projects` | Directory name under the selected workspace root. Use letters, digits, dots, dashes, or underscores, beginning with a letter or digit. Changing the name switches workspaces. |
| `log_verbosity` | `info` | Choose `error`, `info`, or `debug` for manager events. |
| `shared_storage` | `false` | Let Codex read Home Assistant’s share directory at `/run/codex-shared/share`. The manager’s unprivileged account gains or loses traversal access after restart. Supervisor creates the read-only mount in both modes. |
| `version_pin` | empty | Select an exact stable npm CLI version such as `0.177.1`. Clear it to resume tracking the latest compatible release. This option applies to the dashboard and terminal CLI. Upstream continues to manage daemon updates. |

## Updates and troubleshooting

The add-on bundles a known CLI release from the official npm package. Each npm candidate installs into separate storage with package scripts disabled. The manager checks its version, required command help and an isolated app-server handshake before activating it. Activation leaves the existing CLI active on validation failure. The official managed daemon retains its own updater. **Update daemon** requests a managed update through Codex’s lifecycle command and can interrupt sessions. The add-on’s version in Home Assistant tracks this project’s image and dashboard.

| Signal | What to check |
| --- | --- |
| Illegal instruction or `SIGILL` | Compare the dashboard’s architecture and CPU flags with the host’s capabilities. Review the VM’s CPU model and its exposed instruction flags if virtualized. Report the affected npm and managed versions to upstream. A CLI pin can help isolate a regression. |
| Kernel RNG not initialized, or randomness error | Check that Home Assistant OS and its kernel are current. On a VM, check whether the hypervisor provides a host-backed virtual RNG. Check the kernel RNG status again before retrying. |
| Low entropy count while RNG is ready | Use the nonblocking kernel RNG probe as the initialization check. The entropy counter by itself does not indicate a fault. |
| Authentication or pairing rejected | Check ChatGPT device authorization, workspace policy, client support, and outbound connectivity, then request a fresh code. |
| Daemon healthy, remote status unknown | The experimental status protocol may have changed. Check the CLI and managed daemon versions, and consult recent events. |
| Storage full | Stop the add-on before maintenance. Back it up, then remove unused projects or inactive CLI packages from the private data volume using trusted host maintenance tools. |

**Download logs** exports structured manager events. Upstream stdout, stderr, terminal output, conversation text, credentials, and verification codes are excluded. Native Codex may keep its own private logs and session files. Treat the private data and backups as sensitive.

## Bash shell

Set `shell_access: true` in Configuration and restart the app. In **Projects**, choose a project or **Workspace**, then click **Open shell**. Bash runs in that directory as the add-on's unprivileged Codex user. Anyone with administrator access to this dashboard can use the shell and read files accessible to that user, including its private Codex data.

## Projects in the Home Assistant editor

Set `expose_projects: true` and restart to use the editor-visible workspace. In an editor that mounts app configurations, open `/addon_configs/<Codex Manager app ID>/workspaces/projects`. Inside Codex Manager the same folder is `/config/workspaces/projects`. If you changed `workspace_directory`, use that name in place of `projects`.

Existing private projects remain in the previous workspace. To copy a project into the editor-visible workspace, open Codex Manager's terminal with **Workspace** selected and run `cp -R -n -- /data/private/workspaces/projects/my-project ./`, replacing `my-project` with your folder name. Turning off the setting returns to the private workspace.

A ZIP placed in a project is an ordinary project file. Codex's resume feature looks for its own compatible session data in private storage. A transcript can provide context for a new chat. Keep credentials out of the editor-visible workspace.

## Projects and backups

Use **Projects** to create and rename directories, inspect immediate entries, and delete empty projects. Open the terminal in a selected project or at the workspace root. The terminal starts Codex in a PTY and supports keyboard input and resizing. Terminal sessions expire after two minutes without dashboard traffic or at six hours. Remote clients access work through Codex’s own project and conversation interface.

Home Assistant cold backups stop the add-on while its private `/data` volume is captured. Authentication, settings, managed Codex state, conversations, and private projects persist there across ordinary container restarts and add-on updates. Protect backups that include this add-on and review saved ChatGPT sign-in after a restore. The optional shared directory follows Home Assistant’s separate share backup selection.

## Upstream interfaces

The integration targets Codex **0.177.1**. It uses device login and login status, the experimental `remote-control start|stop|pair --json` commands, daemon `version` and `update`, and `remoteControl/status/read` over the daemon’s local Unix WebSocket. It handles command or schema failures without displaying raw output. Upstream can change experimental commands independently of the dashboard.

- [Home Assistant add-on configuration](https://developers.home-assistant.io/docs/add-ons/configuration/) and [Supervisor ingress authorization](https://github.com/home-assistant/supervisor/blob/main/supervisor/api/ingress.py)
- [Codex authentication](https://developers.openai.com/codex/auth/) and [CLI reference](https://developers.openai.com/codex/cli/reference/)
- [Codex remote-control command definitions](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/cli/src/remote_control_cmd.rs), [daemon lifecycle](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/app-server-daemon/src/lib.rs), and [remote-control protocol](https://github.com/openai/codex/blob/rust-v0.177.1/codex-rs/app-server-protocol/src/protocol/v2/remote_control.rs)
