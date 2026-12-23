# Custom TypeScript actions

Loadmaster accepts independently installed executable action plugins through the public **`loadmaster/action-plugin/v1`** contract. Workflows remain declarative YAML. Approved code executes with the same local privileges as Loadmaster: filesystem, subprocesses, network and inherited environment access. **This is not a sandbox.** Review code and protect the Loadmaster home with your account's filesystem permissions.

The six bundled workflows run without any action plugins. The optional first-party Git example is shipped for explicit local installation; it is never automatically installed, trusted or seeded.

## Local installation and trust

Run the following PowerShell commands on the machine running Copilot. You'll need Node.js 22+ to administer plugins. The host supplies the runtime for approved actions; no npm installation is needed to use them.

```powershell
$copilotHome = if ($env:COPILOT_HOME) { $env:COPILOT_HOME } else { Join-Path $HOME '.copilot' }
$actionHome = Join-Path $copilotHome 'loadmaster\actions'
```

For a **marketplace installation**, locate the active plugin's `extensions\loadmaster` directory. If several copies appear, check which Loadmaster extension is enabled in Copilot before selecting a path.

```powershell
Get-ChildItem (Join-Path $copilotHome 'installed-plugins') -Recurse -File -Filter action-admin.mjs |
  Where-Object { $_.Directory.Name -eq 'loadmaster' } | Select-Object -ExpandProperty DirectoryName
$installation = Read-Host 'Paste the active Loadmaster directory'
```

For a **ZIP installation**, use `$installation = Join-Path $copilotHome 'extensions\loadmaster'` instead. In either layout, look for `action-admin.mjs` alongside `extension.mjs`. Local plugins, approvals and state live in `$actionHome` and survive marketplace updates.

Prepare a directory with UTF-8 files `manifest.json`, self-contained `action.mjs` and optional `config.json`. Review their contents, then install the plugin. For the [normalizer below](#developer-contract), use `normalizer` as the ID.

```powershell
$admin = Join-Path $installation 'action-admin.mjs'
$plugin = Read-Host 'Plugin directory'
node $admin inspect $plugin
node $admin install $plugin
$id = Read-Host 'Plugin ID'
node $admin inspect (Join-Path $actionHome "installed\$id")
node $admin trust $id (Read-Host 'Reviewed SHA-256 digest')
```

Inspection and installation never execute plugin code. Installation clears any previous approval. Compare the installed digest with the one you reviewed before running `trust`. Reload extensions after approval, then call `loadmaster_guide` to see registered actions, schemas, outcomes and diagnostics. Loadmaster exposes no workflow stage or agent tool for granting trust.

### Approve each version (default)

The SHA-256 digest covers the exact manifest, executable and configuration text encoded as a JSON array. A missing configuration is equivalent to `{}`. Even whitespace changes require fresh approval. To update a plugin, repeat the installation, inspection, approval and reload steps.

Run `node $admin revoke $id` to withdraw approval while keeping files and state, even if the installation is damaged. `node $admin remove $id` also deletes the installed `manifest.json`, `action.mjs` and `config.json`. It leaves unrelated files and saved state alone. Reload extensions after either command.

### Trust a directory for development

If you want edits to take effect on reload without approving each version, enable the dedicated directory:

```powershell
node $admin directory enable
```

Place each plugin in `$actionHome\trusted\<id>`. **Anyone who can write here can supply executable code.** Restrict access to your account. The location is fixed and disabled by default. Use `node $admin directory disable` to turn it off. Reload extensions after changing the mode or contents.

Revoke a plugin's hash approval before moving it into the trusted directory. If an ID appears in both modes, Loadmaster disables both copies. If multiple plugins declare the same action, Loadmaster disables all conflicting plugins. Check `pluginDiagnostics` in `loadmaster_guide` to resolve conflicts. Built-in actions stay available.

Both modes pin the exact action identity **at proposal review and launch**, including actions in transitive submachines. A directory-mode edit affects new runs after reload; it does not replace code in an existing run. A missing, changed or revoked required artifact stops launch/resume, including replay of journaled visits, with a clear error. Review and start a new run after an intentional update. Historical traces retain their original identity. Catalog inspection, validation and guide discovery read metadata without importing executable modules.

## Developer contract

Copy `action-api/contract.ts` from the installation as your compile-time API. The source repository's authoritative copy is `src/actions/contract.ts`. It imports no runtime package. A manifest declares API version, plugin ID, semantic version, description and unique action definitions. Every action declares input/output JSON Schemas and a closed outcome list containing `failure`. Built-in action names are reserved. Schemas are standalone; `$ref` and `$id` are rejected.

For example, save this as `manifest.json` to declare an action that trims whitespace:

```json
{
  "apiVersion": "loadmaster/action-plugin/v1",
  "id": "normalizer",
  "version": "1.0.0",
  "description": "Normalize text for later workflow steps.",
  "actions": [{
    "name": "example.normalize",
    "description": "Trim surrounding whitespace.",
    "inputSchema": {
      "type": "object", "required": ["value"], "additionalProperties": false,
      "properties": { "value": { "type": "string" } }
    },
    "outputSchema": {
      "type": "object", "required": ["value"], "additionalProperties": false,
      "properties": { "value": { "type": "string" } }
    },
    "outcomes": ["ok", "failure"]
  }]
}
```

Save `action.ts` beside `contract.ts`. Export a named `actions` object with exactly the handlers in the manifest. Each handler receives a validated JSON object and an `ActionContext`: stable `runId`/`visitKey`, cancellation signal, approved local configuration, a session/plugin data directory and scoped persisted state. The host keeps its SDK session, workflow bindings and internal execution context private.

```typescript
import type { ActionHandlers } from "./contract.js";

export const actions: ActionHandlers = {
  "example.normalize": async (input, context) => {
    context.signal.throwIfAborted();
    if (typeof input.value !== "string") throw new Error("Expected text.");
    return { outcome: "ok", output: { value: input.value.trim() } };
  },
};
```

If a handler throws, the interpreter records the failure and follows the workflow's failure transition. Handlers must return finite, acyclic JSON: no `undefined`, functions, classes, sparse arrays, accessors or non-finite numbers. Loadmaster checks the declared outcome and output schema before recording success. Cancellation propagates to the caller.

Bundle the TypeScript as one ESM file. For example, with `esbuild` on your path, run this in the directory containing `action.ts` and `manifest.json`:

```powershell
esbuild action.ts --bundle --platform=node --format=esm --target=node22 --outfile=action.mjs
```

Bundle helpers and npm libraries, leaving only `node:` built-in imports external. Install and approve this directory using the commands above. Workflows can then use `action: example.normalize` with `with: {value: "  hello  "}` and transitions for `ok` and `failure`. Loadmaster imports the exact hashed bytes through a `data:` ESM URL, so relative helper and bare npm imports cannot resolve.

A trusted executable can deliberately use absolute imports, read arbitrary files, invoke subprocesses or evaluate code. Hash approval covers the supplied bundle/configuration; it cannot prove everything trusted code may do or pin the contents of external files, credentials, Git configuration or remote services it chooses to access. Same-account modification of trust/state files, hostile filesystem races, malicious approved code and noncooperative handlers remain outside this trust boundary. Revocation prevents future admissions, not effects already in flight. Plugins must cooperate with cancellation and provide idempotency for effects interrupted before journal completion.

## Persisted state and replay

`context.state.read(scope)` returns `{revision, value}`. `write(scope, expectedRevision, value)` atomically compares the revision and writes a JSON snapshot; conflicting owners get an explicit error. Values are keyed by owning **session + plugin ID + scope**, outside run traces and installation files. A new run in the same session can read the same scope. Different sessions and scopes are isolated; plugin upgrades retain the namespace.

Each state mutation also carries a run/visit/operation receipt. Replaying an interrupted mutation recovers its original result without overwriting a newer cursor; different replay content is rejected. Ordinary journaled action visits are not executed again. A process crash before a step is journaled may rerun that step; receipts protect state writes, while plugins remain responsible for other effects. Local atomic file publication and kernel-owned loopback locks serialize compare-and-swap operations. One-machine local storage is required; concurrent shared-home use across machines is unsupported. An occupied lock port fails explicitly.

`commitAfterTask` requires an engine-recorded, schema-valid `session_task` outcome after the specified action visit in the same submachine path and run. Delivery alone provides no completion evidence. `ownerActive` treats paused and halted runs as active until completion or explicit cancellation. Mutation receipts and cached objects persist with state and consume disk; stop all related runs before deliberately removing a specific session/plugin state directory. There is no automatic retention policy.

For a complete workflow, see [Git branch review watch](../how-to/git-branch-watch.md).
