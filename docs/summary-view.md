# The Summary view: saving work without git

Design for the sidebar on a project's Work page. Mockups:
the "Loop sidebar: simple save/undo view" design canvas.

## Why

The sidebar used to show only git: staged and unstaged files, a commit
message, the branch, Sync. People who don't use git get nothing from a list
of file paths, and need to know three things instead: what changed, how to keep
it, and how to get rid of it. The agent made the changes, so it can say what
they are.

## Two views, one switch

A switch at the top of the sidebar, **Summary | Files & Git**, remembered per
browser (`localStorage`, `loop.sidebarMode`). **Summary is the default.**

- **Files & Git** is the sidebar as it was (Changes, Files, Search), with one
  difference: its commit message box is the shared **Description** (below).
- **Summary** has no files. It shows the state of the work, the Description,
  **Save** and **Undo changes**, and the **Saved versions** with a **Sync**
  button.

## The Description

One text per project row (so per workstream), describing all uncommitted
work: a title line, a blank line, then one `- ` line per change, in plain
words. The first line is what a saved version is called.

- **The agent writes it.** At the end of each turn that leaves uncommitted
  work, the agent sends a description of *all* of it (not just that turn) with
  `node /claudeconfig/loop-api.js summary` (text on stdin). Loop ignores one
  sent while the working tree is clean.
- **The user can edit it**, in either view: it's the same field. Once they
  do, the agent's later descriptions are ignored (`edited` is set), so their
  words are never overwritten.
- **Any commit clears it** and resets `edited`: Save, Commit in Files & Git
  (partial ones included: the user staged some files and knows what they're
  doing; the agent writes a new description after its next turn), or a commit
  made in the terminal. Undo and going back to a version clear it too. Loop
  also clears it whenever the working tree turns out to be clean.

Kept on the project row as `changeSummary: { text, edited, at }`, so it
survives reloads and Loop restarts, and every open page sees the same text
(SSE `summary` event).

## Summary view states

| State | When | Shows |
|---|---|---|
| Unsaved changes | uncommitted changes | amber dot, "Unsaved changes"; under it "<n> files changed since <last save>" (the count opens Files & Git; shown before the agent has described anything); the Description; **Save**, **Undo changes** |
| No changes | clean working tree | green dot, "All changes saved"; an empty state: "No changes since your last save" |
| Merge conflict | any file unmerged (`git status`: `U`, `AA`, `DD`) | red dot, "Merge conflict"; "Your changes clash with changes from GitHub. Switch to the Files & Git view, or ask the agent to fix the merge conflict." with **Ask the agent to fix it** and **Open Files & Git**; Sync disabled |

Below them in every state: **Saved versions** (the branch's latest commits,
newest first, the latest marked; **Show all**) and the **Sync** button, with
the same ↑ahead ↓behind counts as in Files & Git but no branch name.

- **Save** stages everything (`git add -A`) and commits with the Description.
  It doesn't push: Sync does.
- **Undo changes** asks first, then throws away everything since the last
  save: `git reset --hard HEAD` and `git clean -fd` (ignored files stay).
- **Go back to this version** (on an older version; only with no unsaved
  changes) makes the working tree match that version, as unsaved changes:
  `git restore --source=<sha> --staged --worktree :/`. Nothing is lost; Save
  makes it the latest version, Undo cancels it. Its Description is
  "Go back to “<subject>”".
- **Ask the agent to fix it** pastes a prompt into the agent's terminal
  without sending it (as the Logs page's "send to agent" does), naming the
  conflicted files.

## Sync: merge, and leave conflicts

Sync used to rebase onto the upstream and abort on a conflict, which left
nothing to resolve and only "Sync failed". It now merges (`git merge --no-edit
@{u}`, with the Git identity Loop commits with). On a conflict the merge stays
in progress with conflict markers, which shows the conflict state above; the
agent or the user resolves it, and Save (or Commit) finishes it. While a merge
is in progress, Sync refuses. This applies to Files & Git as well.

## The agent side

- `loop-api.js summary` → `POST /sandbox-api/v1/summary { text }` (at most
  4000 characters).
- An instruction in `AGENT_INSTRUCTIONS`: send the description at the end of
  every turn that leaves uncommitted work, and leave committing to the user
  (Loop's Save) unless they ask for a commit.

## API

| Method | Path | |
|---|---|---|
| `GET` | `/api/projects/:id/summary` | `{ text, edited, at }` |
| `PUT` | `/api/projects/:id/summary` | `{ text }`: the user's edit (sets `edited`; empty text clears it) |
| `POST` | `/api/projects/:id/commit` | now also `{ all: true }`: stage everything first (Save) |
| `POST` | `/api/projects/:id/discard` | Undo changes |
| `GET` | `/api/projects/:id/history?limit=` | `{ versions: [{ sha, subject, time }], total }` |
| `POST` | `/api/projects/:id/restore` | `{ sha }`: go back to a version |

Change entries (`GET …/changes`, SSE `changes`) carry `conflict: true` for
unmerged files.
