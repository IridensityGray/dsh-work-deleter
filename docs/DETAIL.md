# Workspace deleter and restorer

A sidebar panel that removes a development workspace as one unit and can bring
it back from a complete backup.

## What "delete a workspace" means

A DSH workspace lives in three places:

- the **working directory** recorded in `workspace.json`;
- the **session directory** under `<DSH_HOME>/sessions/<projectKey(path)>/`;
- the **registration** in `workspace.json` (entry, order, default workspace,
  archived and pinned flags).

The panel removes all three, in this order: **full backup → drop the
registration → delete from disk**. If the backup fails, the operation stops
before touching anything.

## Delete

1. Open the sidebar footer button to the right of "Migrate" and choose
   **Delete** at the top of the panel.
2. Tick one or more workspaces (select-all is supported) and review the working
   directories, session directories and registrations that will be removed.
3. Type the confirmation word: the workspace title for a single workspace, or
   `删除` (the localized word shown in the panel) for several.
4. Workspaces refused by a safety guard or referenced by an active scheduled
   task are listed and skipped; the rest continue.

Each workspace is backed up separately before it is deleted, so a failure in a
batch does not invalidate earlier items.

## Backup layout

```
<DSH_HOME>/storages/work-deleter/backup-<stamp>[-N]/
  workdir/            complete directory tree
  sessions/<id>/      session logs
  workspace.json      registration snapshot at deletion time
  manifest.json       original path, session directories, file list
```

## Restore

1. Choose **Restore** at the top of the panel and pick a backup.
2. Optionally change the destination path; the session directory is re-filed
   under the new path.
3. Leave "Allow overwrite" off to write only missing files; turn it on to
   replace files that already exist.
4. Restore only writes, never deletes. Existing session logs and an existing
   registration for the same path are left alone.

The destination parent directory must exist, and the destination must be inside
the user profile or an already registered workspace root.

## Safety guards

Deleting refuses:

- a path that is not absolute or contains `..`;
- a drive root, the user profile (or an ancestor), the DSH data directory, or
  the plugin backup directory;
- a directory that contains another registered workspace;
- a workspace whose sessions are referenced by an active scheduled task;
- the plugin's own code directory, the DSH installation/config directory, and
  the Host process working directory or its ancestors.

Restoring refuses to write into the plugin's own code directory and requires a
real backup id inside the backup area, so a crafted path cannot escape it.

## Limitations

- **Restart DSH after deleting or restoring** so the sidebar reflects the new
  registration. The running Host keeps its in-memory workspace cache.
- Deleting a large working directory copies it into the backup first, so free
  disk space should exceed the directory size.
- The panel is developed and tested on Windows; other platforms are untested.

## Install

```sh
dsh plugin --profile <profile> add @iridensity_gray/dsh-work-deleter
```

Restart DSH after installing; the sidebar button appears once the Client half
is loaded.
