# Git branch review watch

**Git Branch Review Watch** asks the Copilot session that started the watch to explain new commits in chat. It checks the remote branch every five minutes by default. An unchanged branch costs zero agent turns. The watch remembers the last commit it successfully reviewed, even when you stop and restart it in the same session.

## Find the example

You'll need Node.js 22+ for the local administration commands and Git with noninteractive access to the remote. This optional example ships with Loadmaster. You decide whether to install and trust it.

In PowerShell, find the installed copy on the machine running Copilot:

```powershell
$copilotHome = if ($env:COPILOT_HOME) { $env:COPILOT_HOME } else { Join-Path $HOME '.copilot' }

# Marketplace: list installed copies. Use the directory for the active Loadmaster plugin.
Get-ChildItem (Join-Path $copilotHome 'installed-plugins') -Recurse -File -Filter action-admin.mjs |
  Where-Object { $_.Directory.Name -eq 'loadmaster' } | Select-Object -ExpandProperty DirectoryName
$installation = Read-Host 'Paste the active Loadmaster directory'
```

For a **ZIP installation**, set `$copilotHome` as above and skip the marketplace search. Use `$installation = Join-Path $copilotHome 'extensions\loadmaster'`. In either case, confirm that `extension.mjs` and `action-admin.mjs` sit together. Copy the example to a new private folder:

```powershell
$staging = Join-Path $HOME 'git-branch-example'
if (Test-Path $staging) { throw 'Choose a new staging folder.' }
Copy-Item (Join-Path $installation 'action-examples\git-branch') $staging -Recurse
$admin = Join-Path $installation 'action-admin.mjs'
```

## Configure and approve the watch

Create `config.json` in `$staging` beside `action.mjs`, `manifest.json` and `workflow.yaml`. Replace the path with the absolute path of a local repository you trust:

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

Escape backslashes in Windows JSON paths, for example `C:\\repos\\project`. The workflow uses `project` to select the repository and its configured `origin` remote. It cannot supply a path or URL. Relative local remotes resolve from that repository. URL and SCP-style remotes use Git's usual transport. SHA-1 and SHA-256 repositories require a Git version that supports their object format.

**Review the executable, manifest and configuration before approval.** Approved code runs with your full local privileges. Install the files, inspect the installed copy, and enter the SHA-256 digest you reviewed:

```powershell
node $admin inspect $staging
node $admin install $staging
node $admin inspect (Join-Path $copilotHome 'loadmaster\actions\installed\git-branch')
node $admin trust git-branch (Read-Host 'Reviewed SHA-256 digest')
```

Reload extensions and check that `loadmaster_guide` lists `git.branch.poll` and `git.branch.acknowledge`. Ask Copilot to propose `$staging\workflow.yaml` (give it the actual path). Review the `git-branch-watch` workflow in the Loadmaster canvas and choose **Approve & Save**.

Editing the manifest, executable or configuration requires fresh approval by default. See [Custom TypeScript actions](../reference/custom-actions.md) for updates, revocation and the optional trusted directory. In either mode, a changed or missing plugin stops an existing run from resuming with different code.

## Start the watch

In the session where you want to receive reviews, ask:

> Use the installed Git Branch Review Watch workflow to watch repository alias `project`, branch `main`, every five minutes. Silently baseline the current tip. When it changes, review and explain the complete new commit range in this chat, acknowledge only a successful review, then keep watching. Use the existing owning session; create no agent or manual watcher.

The first poll fetches the branch into a private bare Git repository and silently records its tip. Later polls check the exact branch with `git ls-remote`. An unchanged tip with a healthy cache and no pending work needs no fetch or ref update. When the branch changes, the watch uses the tip it actually fetched. It keeps at most two refs per watch for the previous and observed commits, so a force-push cannot discard the old endpoint during review.

The watch asks the session to review every commit in `from..to` and the endpoint diff. If the previous commit is no longer an ancestor, the review explains the rewrite and lists commits removed and added in `from...to`. If Git cannot find the previous commit, the watch stops with an error.

Only a `reviewed` completion with a nonempty summary lets the watch save **the observed `to` SHA**. Commits arriving during review remain for the next range. Delivering the request, a failed lookup, rejection or cancellation leaves the previous SHA in place. Loadmaster checks the completion record; it cannot verify review quality.

The watch never checks out, pulls or fetches into your working repository. It passes Git arguments without a shell, disables hooks, fsmonitor and `ext` transports, and omits Git's raw error output from traces. Your Git configuration, transports and credential helpers still run with their usual privileges.

## Persistence, restart and reset

Loadmaster stores the cursor and cache under `$copilotHome\loadmaster\actions\state`. Each session, Git common directory, remote alias and resolved address, branch and `watchKey` combination has its own cursor. The address contributes to a hash; the watch omits it from events and traces.

Default `watchKey` is `default`. Optional `startSha` is a full reachable object ID used only when that scope has no state; existing state wins. To reset deliberately, stop the old run and choose a new `watchKey`; the next lookup silently baselines, or reviews from the supplied `startSha`. Deleting state is a separate manual, destructive operation.

To cancel the watch, choose **Stop** > **Cancel run immediately** in the canvas or use `loadmaster_control` with `cancel`. A paused or halted run still owns its pending review; cancel it before starting a replacement. A failed, rejected or cancelled run releases its claim.

If the watch exceeds the default limit of 10,000 total state visits, the run fails and cannot resume. Start a new run in the same session with the same repository, remote, branch and `watchKey` to continue from the last successfully reviewed commit.

Keep this data on one local machine. Loadmaster records each cursor update so an interrupted acknowledgement cannot overwrite newer progress. Cached Git objects and update records use disk space and have no automatic cleanup. Stop all related runs before removing a session's plugin state; doing so also deletes its saved cursors.
