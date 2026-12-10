import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { log } from "../log.js";

/**
 * Which tasks this process holds, kept on the persistence volume so the NEXT
 * process can tell the platform which ones died with this one.
 *
 * A task lives only in this process's memory (task-runner.ts). When the
 * process dies without reporting — the container was OOM-killed, Node crashed,
 * a deploy SIGKILLed it — nothing is left to say the work is gone, and the
 * platform shows the task `running` until its reaper notices the missing
 * heartbeat. The gateway-crash path reports its own tasks before exiting; this
 * journal covers the deaths where nothing gets to run at all. At boot the shim
 * takes what the previous process left and has the console fail those tasks
 * (agent data op `tasks.fail_orphaned`), the way `failOrphanedTurns` closes a
 * chat reply a dead process left streaming.
 *
 * Only task ids are written, never a task's callback token: the volume is
 * readable by the exec tool's commands, and a token would let one of them
 * report a task's result. The console checks every id is this agent's own.
 *
 * Fail-soft: a journal that cannot be read or written costs only the fast
 * path. The platform's reaper still fails the task.
 */

export const TASK_JOURNAL_FILE = ".knox-active-tasks.json";

interface JournalFile {
  v: 1;
  task_ids: string[];
  /** Why the process that wrote it went down, when it knew (see noteExit). */
  exit_reason?: string;
}

export interface OrphanedTasks {
  taskIds: string[];
  /** The previous process's own account of its death, if it recorded one. */
  exitReason: string | null;
}

export class TaskJournal {
  private readonly ids = new Set<string>();
  private exitReason: string | null = null;

  constructor(private readonly path: string) {}

  static forStateDir(stateDir: string): TaskJournal {
    return new TaskJournal(join(stateDir, TASK_JOURNAL_FILE));
  }

  /**
   * What the previous process left behind, read once at boot before this
   * process accepts any task. The file is reset, so the same tasks are never
   * reported twice.
   */
  takeOrphans(): OrphanedTasks {
    let parsed: Partial<JournalFile> | null = null;
    try {
      parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<JournalFile>;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        log.warn("task journal unreadable; ignoring it", { err: String(err) });
      }
    }
    const taskIds = Array.isArray(parsed?.task_ids)
      ? [...new Set(parsed.task_ids.filter((id): id is string => typeof id === "string" && id.length > 0))]
      : [];
    const exitReason =
      typeof parsed?.exit_reason === "string" && parsed.exit_reason.trim() ? parsed.exit_reason.trim() : null;
    this.ids.clear();
    this.exitReason = null;
    this.write();
    return { taskIds, exitReason };
  }

  add(taskId: string): void {
    if (this.ids.has(taskId)) return;
    this.ids.add(taskId);
    this.write();
  }

  remove(taskId: string): void {
    if (!this.ids.delete(taskId)) return;
    this.write();
  }

  /** Record why this process is going down, for the next boot's report. */
  noteExit(reason: string): void {
    this.exitReason = reason;
    this.write();
  }

  get size(): number {
    return this.ids.size;
  }

  private write(): void {
    const body: JournalFile = {
      v: 1,
      task_ids: [...this.ids],
      ...(this.exitReason ? { exit_reason: this.exitReason } : {}),
    };
    // Write-then-rename, so a crash mid-write leaves the old file whole. The
    // directory is the state dir, which boot has already checked is writable
    // (no mkdir here: a recursive mkdir can spin forever on an odd mount).
    const tmp = `${this.path}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(body), { mode: 0o600 });
      renameSync(tmp, this.path);
    } catch (err) {
      log.warn("task journal write failed", { err: String(err) });
    }
  }
}
