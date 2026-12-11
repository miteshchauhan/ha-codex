# Codex Manager

Codex Manager runs the official OpenAI Codex CLI and its managed remote-control daemon on Home Assistant OS. The administrator dashboard brings together ChatGPT device sign-in, remote pairing, health, updates, projects, and an interactive Codex terminal.

This is an unofficial community project. It is unaffiliated with OpenAI and Home Assistant. The project source is available under the MIT License.

## Install

1. Open **Settings → Apps → App store** in Home Assistant OS. On versions that use the earlier labels, open **Settings → Add-ons → Add-on Store**.
2. Open the store’s three-dot menu, choose **Repositories**, and add `https://github.com/miteshchauhan/ha-codex`.
3. Open **Codex Manager**, select **Install**, then **Start**. Enable **Start on boot** and **Watchdog** on the app’s Info tab if needed.
4. Open **Web UI**, choose **Sign in with ChatGPT**, and complete device authorization. Enable device-code authorization in ChatGPT security settings if your account requires it.
5. Wait for **Remote control** to show **Connected**. Select **Pair a device** and enter the one-time code in the Codex remote setup of a supported ChatGPT client.

The image supports AMD64 and ARM64. Use a current Home Assistant OS and Supervisor with administrator ingress identity headers. Remote access depends on your ChatGPT account, workspace policy, and the remote features available in your client.

See [Add-on documentation](codex_manager/DOCS.md) for settings, backups, troubleshooting, and upstream command references. See [Security](SECURITY.md) to report a vulnerability.
