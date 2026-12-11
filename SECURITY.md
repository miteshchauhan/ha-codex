# Security

Report suspected vulnerabilities through GitHub’s private vulnerability reporting if it is available on this repository. Use a minimal reproduction with synthetic data. Keep credentials, projects, backups, terminal transcripts, and session files out of public reports.

## Access and data

- Home Assistant Supervisor enforces administrator-only ingress. The add-on accepts dashboard requests only from the Supervisor and requires its authenticated user header. Mutating requests and terminal I/O require an administrator-bound request token.
- The service, CLI, and terminal run under a dedicated unprivileged user. The container has no published ports, privileged-mode access, Docker socket, Home Assistant API access, or Supervisor credentials in child processes.
- Managed Codex and its terminal share the same account and environment. Administrators and authenticated remote Codex users should be trusted with files that this account can access, including projects and its private Codex home.
- Codex upstream sandbox and approval settings govern what Codex can execute. Codex Manager leaves those settings to Codex and the administrator.
- Home Assistant mounts shared storage read-only. The service account can traverse the mount only when `shared_storage` is enabled.
- Private state is stored in the add-on’s private volume. Cold backups of that volume can contain account credentials, project files, and conversation history. Limit backup access and use Home Assistant’s backup protection.
- The diagnostic export contains structured application events. Verification and pairing codes are displayed only for the interactive setup flow. Raw upstream and terminal output remain outside application logs.
