import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { TASK_JOURNAL_FILE, TaskJournal } from "./task-journal.js";

function dir(): string {
  return mkdtempSync(join(tmpdir(), "knox-task-journal-"));
}

describe("task journal", () => {
  it("hands the next process the tasks this one never finished", () => {
    const stateDir = dir();
    const first = TaskJournal.forStateDir(stateDir);
    expect(first.takeOrphans()).toEqual({ taskIds: [], exitReason: null });
    first.add("t1");
    first.add("t2");
    first.add("t1");
    first.remove("t2");
    first.add("t3");
    expect(first.size).toBe(2);

    // The process dies here. The next boot takes what it left, once.
    const next = TaskJournal.forStateDir(stateDir);
    expect(next.takeOrphans()).toEqual({ taskIds: ["t1", "t3"], exitReason: null });
    expect(TaskJournal.forStateDir(stateDir).takeOrphans().taskIds).toEqual([]);
  });

  it("carries why the previous process went down, when it knew", () => {
    const stateDir = dir();
    const first = TaskJournal.forStateDir(stateDir);
    first.add("t1");
    first.noteExit("The agent's runtime ran out of memory.");
    expect(TaskJournal.forStateDir(stateDir).takeOrphans()).toEqual({
      taskIds: ["t1"],
      exitReason: "The agent's runtime ran out of memory.",
    });
  });

  it("writes task ids only, readable by the agent uid alone", () => {
    const stateDir = dir();
    const journal = TaskJournal.forStateDir(stateDir);
    journal.add("t1");
    const path = join(stateDir, TASK_JOURNAL_FILE);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ v: 1, task_ids: ["t1"] });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("shrugs off a damaged file", () => {
    const stateDir = dir();
    writeFileSync(join(stateDir, TASK_JOURNAL_FILE), "{not json");
    expect(TaskJournal.forStateDir(stateDir).takeOrphans()).toEqual({ taskIds: [], exitReason: null });
    writeFileSync(join(stateDir, TASK_JOURNAL_FILE), JSON.stringify({ v: 1, task_ids: ["ok", 7, "", null] }));
    expect(TaskJournal.forStateDir(stateDir).takeOrphans().taskIds).toEqual(["ok"]);
  });

  it("never throws when the volume can't be written", () => {
    const journal = new TaskJournal(join(dir(), "gone", "journal.json"));
    expect(() => journal.add("t1")).not.toThrow();
    expect(journal.takeOrphans().taskIds).toEqual([]);
  });
});
