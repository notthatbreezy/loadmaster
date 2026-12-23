# Custom TypeScript actions

Loadmaster accepts independently installed executable action plugins through the public **`loadmaster/action-plugin/v1`** contract. Workflows remain declarative YAML. Approved code executes with the same local privileges as Loadmaster: filesystem, subprocesses, network and inherited environment access. **This is not a sandbox.** Review code and protect the Loadmaster home with your account's filesystem permissions.

The six bundled workflows run without any action plugins. The optional first-party Git example is shipped for explicit local installation; it is never automatically installed, trusted or seeded.

## Local installation and trust

`<home>` means `~/.copilot` or the explicitly selected `COPILOT_HOME`. Mutable files live under `<home>/loadmaster/actions/`, separate from marketplace files, workflow catalogs and workspaces. `<installation>` is the installed Loadmaster directory containing `extension.mjs`. On Windows, use PowerShell paths and quote paths containing spaces. The local administration commands require Node.js 22+; action execution uses the host's Node runtime and needs no npm.

Prepare a plugin directory with `manifest.json`, self-contained `action.mjs`, and optional `config.json`. These are UTF-8 files. Review all three, then run:

```powershell
node "<installation>\action-admin.mjs" inspect "<plugin-directory>"
node "<installation>\action-admin.mjs" install "<plugin-directory>"
node "<installation>\action-admin.mjs" inspect "<home>\loadmaster\actions\installed\<id>"
node "<installation>\action-admin.mjs" trust "<id>" "<exact-inspected-sha256>"
```

Installation copies files and clears existing approval. It executes no plugin code. Inspect the installed copy before trusting its exact digest. Reload extensions after approval, then call `loadmaster_guide` to discover the registered action names, schemas, outcomes and identities. These administration operations are local operator commands; Loadmaster exposes no tool or workflow stage for trust elevation.

**Default A: hash-pinned approval.** The SHA-256 digest covers a length-delimited JSON array of the exact manifest, executable and local configuration text. Editing any of these files, including whitespace, requires fresh approval. Updating the marketplace does not replace local action plugins. To update an action, install the new directory, inspect the resulting installed files, approve their new digest and reload. `revoke <id>` removes approval while preserving files and state; `remove <id>` also removes that installed plugin's three-file directory, preserving state. Revoke remains available when installed files are missing or damaged.

**Optional B: trusted user directory.** For developers who deliberately want edits to become eligible on reload:

```powershell
node "<installation>\action-admin.mjs" directory enable
```

Place each plugin in `<home>/loadmaster/actions/trusted/<id>/`. All valid plugins there become eligible without individual hash approval. `directory disable` disables this mode. Keep this directory user-only; never point it at a workspace, marketplace tree or shared location. Directory mode is off by default, has one fixed location, and cannot be enabled by YAML. To move an ID between modes, revoke its hash installation first; duplicate action names are rejected.

Both modes pin the exact action identity **at proposal review and launch**, including actions in transitive submachines. A directory-mode edit affects new runs after reload; it does not replace code in an existing run. A missing, changed or revoked required artifact stops launch/resume, including replay of journaled visits, with a clear error. Review and start a new run after an intentional update. Historical traces retain their original identity. Catalog inspection, validation and guide discovery read metadata without importing executable modules.

## Developer contract

Copy `action-api/contract.ts` from the installation as your compile-time API. The source repository's authoritative copy is `src/actions/contract.ts`. It imports no runtime package. A manifest declares API version, plugin ID, semantic version, description and unique action definitions. Every action declares input/output JSON Schemas and a closed outcome list containing `failure`. Built-in action names are reserved. Schemas are standalone; `$ref` and `$id` are rejected.

Export a named `actions` object from the executable module. Each handler receives a validated JSON object and an `ActionContext`: stable `runId`/`visitKey`, cancellation signal, approved user-local configuration, a session/plugin data directory, and scoped persisted state. The host does not expose its SDK session, full workflow bindings or internal execution context.

```typescript
import type { ActionHandlers } from "./contract.js";

export const actions: ActionHandlers = {
  "example.normalize": async (input, context) => {
    context.signal.throwIfAborted();
    return { outcome: "ok", output: { value: input.value ?? null } };
  },
};
```

Give this handler a matching manifest with outcomes `ok` and `failure`. Errors may be thrown; the interpreter journals an explicit failure and follows the workflow's failure transition. Handlers must return finite, acyclic JSON: no `undefined`, functions, classes, sparse arrays, accessors or non-finite numbers. The declared output schema is checked before success is journaled. Cancellation propagates instead of being converted into success.

Author TypeScript, then bundle it with your existing approved developer tooling. In this source checkout, after `npm ci --no-audit --no-fund` using your approved feed, the local esbuild binary can produce a plugin:

```powershell
.\node_modules\.bin\esbuild.cmd "<source>\action.ts" --bundle --platform=node --format=esm --target=node22 --outfile="<plugin-directory>\action.mjs"
```

Include all helpers and npm libraries in the bundle; keep only `node:` built-in imports external. Copy the manifest and local configuration beside it, then use the install/inspect/trust flow above. The shipped example build checks that its output has only Node built-in imports. At execution, Loadmaster imports the exact hashed bytes through a `data:` ESM URL, so relative helper and bare npm imports cannot resolve. No dependencies are installed at action runtime.

A trusted executable can deliberately use absolute imports, read arbitrary files, invoke subprocesses or evaluate code. Hash approval covers the supplied bundle/configuration; it cannot prove everything trusted code may do or pin the contents of external files, credentials, Git configuration or remote services it chooses to access. Same-account modification of trust/state files, hostile filesystem races, malicious approved code and noncooperative handlers remain outside this trust boundary. Revocation prevents future admissions, not effects already in flight. Plugins must cooperate with cancellation and provide idempotency for effects interrupted before journal completion.

## Persisted state and replay

`context.state.read(scope)` returns `{revision, value}`. `write(scope, expectedRevision, value)` atomically compares the revision and writes a JSON snapshot; conflicting owners get an explicit error. Values are keyed by owning **session + plugin ID + scope**, outside run traces and installation files. A new run in the same session can read the same scope. Different sessions and scopes are isolated; plugin upgrades retain the namespace.

Each state mutation also carries a run/visit/operation receipt. Replaying an interrupted mutation recovers its original result without overwriting a newer cursor; different replay content is rejected. Ordinary journaled action visits are not executed again. A process crash before a step is journaled may rerun that step; receipts protect state writes, while plugins remain responsible for other effects. Local atomic file publication and kernel-owned loopback locks serialize compare-and-swap operations. One-machine local storage is required; concurrent shared-home use across machines is unsupported. An occupied lock port fails explicitly.

`commitAfterTask` requires an engine-recorded, schema-valid `session_task` outcome after the specified action visit in the same submachine path and run. Delivery alone provides no completion evidence. `ownerActive` treats paused and halted runs as active until completion or explicit cancellation. Mutation receipts and cached objects persist with state and consume disk; stop all related runs before deliberately removing a specific session/plugin state directory. There is no automatic retention policy.

For a complete end-user example, see [Git branch review watch](../how-to/git-branch-watch.md).
