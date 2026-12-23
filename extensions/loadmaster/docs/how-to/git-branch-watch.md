# Git branch review watch

The optional first-party **Git Branch Review Watch** example silently polls a configured Git branch, then asks your owning Copilot session to review and explain every new commit range. Its persistent cursor advances only after a successful review acknowledgement. Quiet checks consume zero agent turns. The six standard Loadmaster workflows do not depend on this example.

## Install and approve locally

The installed Loadmaster directory contains `action-examples/git-branch/` with compiled `action.mjs`, `manifest.json` and `workflow.yaml`. Copy it into a local staging directory and add `config.json`:

```json
{
  "repositories": {
    "project": {
      "path": "<absolute-path-to-your-local-repository>",
      "remote": "origin"
    }
  }
}
```

On Windows use escaped backslashes in JSON paths. The repository and remote alias come from this user-local configuration; YAML accepts only the repository alias and an exact branch. Git must be installed and the configured remote usable without interactive credential prompts.

**Review the executable, manifest and configuration before approval.** Installed code has full local privileges; Loadmaster supplies no sandbox. This example is never automatically installed or trusted. With Node.js 22+, run these local operator commands, replacing `<installation>` and `<staging-directory>`:

```powershell
node "<installation>\action-admin.mjs" inspect "<staging-directory>"
node "<installation>\action-admin.mjs" install "<staging-directory>"
node "<installation>\action-admin.mjs" inspect "<home>\loadmaster\actions\installed\git-branch"
node "<installation>\action-admin.mjs" trust git-branch "<exact-inspected-sha256>"
```

`<home>` is `~/.copilot` or your selected `COPILOT_HOME`. Reload extensions, verify `git.branch.poll` and `git.branch.acknowledge` in `loadmaster_guide`, then submit `workflow.yaml` through Loadmaster's usual visual proposal/save flow. Its stable workflow ID is `git-branch-watch`. No npm is needed at action runtime.

Default trust pins the exact manifest, executable and local configuration. Editing any of them requires a new local approval. An optional deliberately enabled, fixed user-only trusted directory allows edits on reload; see [the action reference](../reference/custom-actions.md) for authoring, installation, update/revoke commands and both trust modes. YAML and agent stages cannot grant trust. Both modes pin each reviewed/launched run to its original content; changed or missing artifacts stop launch/resume explicitly.

## Start the watch

After local approval, use this end-user prompt:

> Use the installed Git Branch Review Watch workflow to watch repository alias `project`, branch `main`, every five minutes. Silently baseline the current tip. When it changes, review and explain the complete new commit range in this chat, acknowledge only a successful review, then keep watching. Use the existing owning session; create no agent or manual watcher.

The example validates the exact ref, looks it up with `git ls-remote`, and fetches that ref into its own bare object cache. It never edits, checks out, pulls or fetches into your working repository. Git runs via argument arrays with no shell interpolation. Hooks, fsmonitor and `ext` transports are disabled; inherited `GIT_*` redirections are removed. User-managed Git transports and credential helpers retain their usual privileges. Git diagnostics are reduced to the command and exit code so credential-bearing remote URLs cannot enter traces.

The fetched ref's tip is the observation. The first successful lookup silently stores that tip as the baseline. A later changed tip claims `{from, to}` and wakes one owning-session `session_task`; quiet and busy polls use native waits only. The task reviews every commit in `from..to` and the endpoint diff from the private cache. A non-ancestor tip is explicitly marked `rewrite`; review explains added/removed commits in `from...to`. Unavailable old/start objects fail clearly. Git polling itself uses no model.

Only a successful `reviewed` completion with a nonempty structured summary permits the acknowledgement action to store **that observed `to` SHA**. Rejection, failed lookup, delivery, cancellation and incomplete tasks never advance a non-baseline cursor. Commits arriving during review remain in the next complete range. A claimed range blocks competing active owners; atomic revision comparison resolves races. Explicitly cancel a halted/paused old owner before starting a replacement. A terminal failed/rejected/cancelled owner can be replaced without losing its unhandled range.

## Persistence, restart and reset

State lives under `<home>/loadmaster/actions/state/`, separate from marketplace files, workflow submissions and run traces. It survives polling, resume, reload and a separate start in the **same owning session**. The watch key includes canonical Git common directory, configured remote alias/URL, branch and `watchKey`. Remote URLs enter this identity only through SHA-256; they are never emitted. Different repositories, remotes, branches, sessions and keys have independent cursors.

Default `watchKey` is `default`. Optional `startSha` is a full reachable object ID used only when that scope has no state; existing state wins. To reset deliberately, stop the old run and choose a new `watchKey`; the next lookup silently baselines, or reviews from the supplied `startSha`. Deleting state is a separate manual, destructive operation.

Mutation receipts prevent interrupted acknowledgements from overwriting a newer cursor. Journaled action effects are not rerun on resume. An unjournaled interrupted action may rerun, including its read-only Git lookup/fetch. Local locks and atomic writes require a one-machine local data filesystem; concurrent shared-home use across machines is unsupported. Cached objects and receipts consume disk with no automatic retention policy. Stop related runs before manually cleaning a specific state directory.

Use the canvas's native Stop/Cancel or `loadmaster_control` for lifecycle control. No manual watcher process is created. The default interpreter budget is 10,000 state visits; reaching it halts clearly and requires an explicit resume/replacement decision. Live host session/RPC behavior remains subject to Loadmaster's experimental Dynamic Workflows prerequisites. The engine checks completion records; it cannot independently verify the quality or honesty of an agent's review.
