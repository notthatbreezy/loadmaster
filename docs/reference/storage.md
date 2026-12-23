# Storage and configuration

The plugin installation holds shipped runtime assets. Mutable data lives
outside it and survives marketplace updates and uninstall.

## Data locations

`COPILOT_HOME` defaults to `~/.copilot`.

| Data | Location |
|---|---|
| Editable global YAML catalog | `$COPILOT_HOME/loadmaster/workflows/` |
| Archived stock revisions | `$COPILOT_HOME/loadmaster/workflows/revisions/<name>/` |
| Seed manifest | `$COPILOT_HOME/loadmaster/` |
| Optional action plugins, approvals, and saved state | `$COPILOT_HOME/loadmaster/actions/` |
| Fallback session traces and portfolios | `$COPILOT_HOME/loadmaster/artifacts/sessions/` |
| Session workspace traces | `<session workspace>/files/loadmaster/runs/` |
| Shipped seeds/playbooks | Plugin `workflow-seeds/` and `playbooks/` |

Customized YAML is not overwritten by stock updates. Unmodified stock updates
archive the previous revision. Remembered removed seeds remain removed.
To deliberately restore a seed, restore its YAML from the shipped
`workflow-seeds/` directory. Preserve the seed manifest with data backups.

If your edited workflow lacks a new input, compare its `metadata.version`
and YAML with the shipped copy. Keep your edits and ask Copilot to propose
the changes you want with an updated version. Review the differences before
choosing **Approve & Save**.

Before uninstalling, complete or stop active runs in their owning sessions.
Update with `copilot plugin update loadmaster@loadmaster`, then restart Copilot
or reload extensions. To uninstall, run `copilot plugin uninstall loadmaster@loadmaster`.
Deleting saved data is a separate explicit decision. Keep traces, prompts,
reports, portfolio URLs, and live data directories out of releases and Git.

## Optional configuration

| Setting | Purpose |
|---|---|
| `COPILOT_HOME` | Selects Copilot's home; normal users need no override |
| `LOADMASTER_ALLOWED_GH_HOSTS` | Comma-separated exact-host replacement for the default PR host policy |

The default host policy permits `github.com` and valid `<tenant>.ghe.com`
hosts. An override must list every permitted hostname; it does not implicitly
include subdomains or restore defaults when empty/invalid.
For example, a deliberately restricted environment could use
`github.com,ghe.example.test`. Configure the owning host's environment and
authenticate `gh` for each allowed host. Do not change this policy for ordinary
GitHub Enterprise Cloud use.

## Local storage limits

Initialization uses a process-level lock for one Copilot home, with an
exclusively bound loopback socket and a 30-second wait. It does not steal a
live lock or send workflow data through the socket. Concurrent use of one
Copilot home across machines is unsupported.

For implementation details, see [`catalog.ts`](../../src/storage/catalog.ts)
and [`trace-store.ts`](../../src/storage/trace-store.ts).
