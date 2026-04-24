import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  analyzeStateDbMerge,
  installMergedState,
  mergeStateDatabases,
  type StateDbPaths,
} from "./merge-state-dbs.ts";

function createSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      scripts_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      default_model_selection_json TEXT
    );
    CREATE TABLE projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      branch TEXT,
      worktree_path TEXT,
      latest_turn_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      runtime_mode TEXT NOT NULL DEFAULT 'full-access',
      interaction_mode TEXT NOT NULL DEFAULT 'default',
      model_selection_json TEXT,
      archived_at TEXT,
      latest_user_message_at TEXT,
      pending_approval_count INTEGER NOT NULL DEFAULT 0,
      pending_user_input_count INTEGER NOT NULL DEFAULT 0,
      has_actionable_proposed_plan INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE projection_thread_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      is_streaming INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      attachments_json TEXT
    );
    CREATE TABLE projection_thread_activities (
      activity_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      tone TEXT NOT NULL,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      sequence INTEGER
    );
    CREATE TABLE projection_thread_proposed_plans (
      plan_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      plan_markdown TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      implemented_at TEXT,
      implementation_thread_id TEXT
    );
    CREATE TABLE projection_turns (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      pending_message_id TEXT,
      assistant_message_id TEXT,
      state TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT,
      checkpoint_turn_count INTEGER,
      checkpoint_ref TEXT,
      checkpoint_status TEXT,
      checkpoint_files_json TEXT NOT NULL,
      source_proposed_plan_thread_id TEXT,
      source_proposed_plan_id TEXT,
      UNIQUE (thread_id, turn_id),
      UNIQUE (thread_id, checkpoint_turn_count)
    );
    CREATE TABLE projection_pending_approvals (
      request_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      turn_id TEXT,
      status TEXT NOT NULL,
      decision TEXT,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );
    CREATE TABLE projection_thread_sessions (
      thread_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      provider_name TEXT,
      provider_session_id TEXT,
      provider_thread_id TEXT,
      active_turn_id TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL,
      runtime_mode TEXT NOT NULL DEFAULT 'full-access'
    );
    CREATE TABLE provider_session_runtime (
      thread_id TEXT PRIMARY KEY,
      provider_name TEXT NOT NULL,
      adapter_key TEXT NOT NULL,
      runtime_mode TEXT NOT NULL DEFAULT 'full-access',
      status TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      resume_cursor_json TEXT,
      runtime_payload_json TEXT
    );
  `);
}

function withDb(path: string, seed: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(path);
  try {
    createSchema(db);
    seed(db);
  } finally {
    db.close();
  }
}

function makePaths(baseDir: string): StateDbPaths {
  return {
    baseDir,
    devDbPath: join(baseDir, "dev", "state.sqlite"),
    userdataDbPath: join(baseDir, "userdata", "state.sqlite"),
    devAttachmentsDir: join(baseDir, "dev", "attachments"),
    userdataAttachmentsDir: join(baseDir, "userdata", "attachments"),
  };
}

const tempDirs: string[] = [];

function makeTempBaseDir(): string {
  const path = mkdtempSync(join(tmpdir(), "merge-state-dbs-"));
  tempDirs.push(path);
  mkdirSync(join(path, "dev", "attachments"), { recursive: true });
  mkdirSync(join(path, "userdata", "attachments"), { recursive: true });
  return path;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("merge-state-dbs", () => {
  it("remaps source projects onto existing userdata projects when workspace roots overlap", () => {
    const baseDir = makeTempBaseDir();
    const paths = makePaths(baseDir);

    withDb(paths.userdataDbPath, (db) => {
      db.exec(`
        INSERT INTO projection_projects VALUES (
          'project-user-shared',
          'Shared user project',
          '/repo/shared',
          '[]',
          '2026-04-24T10:00:00.000Z',
          '2026-04-24T10:00:00.000Z',
          NULL,
          NULL
        );
        INSERT INTO projection_projects VALUES (
          'project-user-unique',
          'Unique user project',
          '/repo/user-only',
          '[]',
          '2026-04-24T10:00:00.000Z',
          '2026-04-24T10:00:00.000Z',
          NULL,
          NULL
        );
        INSERT INTO projection_threads VALUES (
          'thread-user',
          'project-user-shared',
          'User thread',
          'main',
          NULL,
          NULL,
          '2026-04-24T10:00:00.000Z',
          '2026-04-24T10:00:00.000Z',
          NULL,
          'full-access',
          'default',
          NULL,
          NULL,
          NULL,
          0,
          0,
          0
        );
      `);
    });

    withDb(paths.devDbPath, (db) => {
      db.exec(`
        INSERT INTO projection_projects VALUES (
          'project-dev-shared',
          'Shared dev project',
          '/repo/shared',
          '[]',
          '2026-04-24T11:00:00.000Z',
          '2026-04-24T11:00:00.000Z',
          NULL,
          NULL
        );
        INSERT INTO projection_projects VALUES (
          'project-dev-unique',
          'Unique dev project',
          '/repo/dev-only',
          '[]',
          '2026-04-24T11:00:00.000Z',
          '2026-04-24T11:00:00.000Z',
          NULL,
          NULL
        );
        INSERT INTO projection_threads VALUES (
          'thread-dev',
          'project-dev-shared',
          'Dev thread',
          'feature/dev',
          '/tmp/dev-worktree',
          'turn-dev-1',
          '2026-04-24T11:00:00.000Z',
          '2026-04-24T11:00:00.000Z',
          NULL,
          'full-access',
          'default',
          NULL,
          NULL,
          NULL,
          0,
          0,
          0
        );
        INSERT INTO projection_thread_messages VALUES (
          'message-dev-1',
          'thread-dev',
          'turn-dev-1',
          'user',
          'hello',
          0,
          '2026-04-24T11:00:00.000Z',
          '2026-04-24T11:00:00.000Z',
          NULL
        );
        INSERT INTO projection_thread_activities VALUES (
          'activity-dev-1',
          'thread-dev',
          'turn-dev-1',
          'info',
          'user.input',
          'hello',
          '{}',
          '2026-04-24T11:00:00.000Z',
          1
        );
        INSERT INTO projection_thread_proposed_plans VALUES (
          'plan-dev-1',
          'thread-dev',
          'turn-dev-1',
          '# Plan',
          '2026-04-24T11:00:00.000Z',
          '2026-04-24T11:00:00.000Z',
          NULL,
          NULL
        );
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json,
          source_proposed_plan_thread_id,
          source_proposed_plan_id
        ) VALUES (
          'thread-dev',
          'turn-dev-1',
          NULL,
          NULL,
          'completed',
          '2026-04-24T11:00:00.000Z',
          NULL,
          '2026-04-24T11:00:05.000Z',
          NULL,
          NULL,
          NULL,
          '[]',
          NULL,
          NULL
        );
        INSERT INTO projection_thread_sessions VALUES (
          'thread-dev',
          'ready',
          'codex',
          'provider-session-dev',
          'provider-thread-dev',
          NULL,
          NULL,
          '2026-04-24T11:00:00.000Z',
          'full-access'
        );
        INSERT INTO provider_session_runtime VALUES (
          'thread-dev',
          'codex',
          'codex',
          'full-access',
          'running',
          '2026-04-24T11:00:00.000Z',
          NULL,
          '{}'
        );
      `);
    });

    const analysis = analyzeStateDbMerge(paths);
    expect(analysis.overlap.activeWorkspaceRootOverlap).toBe(1);
    expect(analysis.overlap.threadIdOverlap).toBe(0);

    const outputDbPath = join(baseDir, "merged", "state.sqlite");
    const result = mergeStateDatabases({
      paths,
      outputDbPath,
      overwriteOutput: false,
    });

    expect(result.integrityCheck).toBe("ok");
    expect(result.mergedCounts.projection_projects).toBe(3);
    expect(result.mergedCounts.projection_threads).toBe(2);
    expect(result.mergedCounts.projection_thread_messages).toBe(1);
    expect(result.mergedCounts.provider_session_runtime).toBe(1);

    const mergedDb = new DatabaseSync(outputDbPath);
    try {
      const mergedThread = mergedDb
        .prepare("SELECT project_id AS projectId FROM projection_threads WHERE thread_id = ?")
        .get("thread-dev") as { projectId: string };
      expect(mergedThread.projectId).toBe("project-user-shared");
    } finally {
      mergedDb.close();
    }
  });

  it("backs up live state, installs the merged DB into both locations, removes sidecars, and syncs attachments", () => {
    const baseDir = makeTempBaseDir();
    const paths = makePaths(baseDir);

    withDb(paths.userdataDbPath, (db) => {
      db.exec(`
        INSERT INTO projection_projects VALUES (
          'project-user',
          'User project',
          '/repo/user',
          '[]',
          '2026-04-24T10:00:00.000Z',
          '2026-04-24T10:00:00.000Z',
          NULL,
          NULL
        );
      `);
    });

    withDb(paths.devDbPath, (db) => {
      db.exec(`
        INSERT INTO projection_projects VALUES (
          'project-dev',
          'Dev project',
          '/repo/dev',
          '[]',
          '2026-04-24T11:00:00.000Z',
          '2026-04-24T11:00:00.000Z',
          NULL,
          NULL
        );
      `);
    });

    writeFileSync(join(paths.devAttachmentsDir, "dev.png"), "dev");
    writeFileSync(join(paths.userdataAttachmentsDir, "user.png"), "user");
    writeFileSync(`${paths.devDbPath}-wal`, "wal");
    writeFileSync(`${paths.devDbPath}-shm`, "shm");
    writeFileSync(`${paths.userdataDbPath}-wal`, "wal");
    writeFileSync(`${paths.userdataDbPath}-shm`, "shm");

    const mergedPath = join(baseDir, "merged.sqlite");
    mergeStateDatabases({
      paths,
      outputDbPath: mergedPath,
      overwriteOutput: false,
    });

    const backupDir = join(baseDir, "merge-backups", "ts");
    const installResult = installMergedState({
      paths,
      mergedDbPath: mergedPath,
      backupDir,
      syncAttachments: true,
    });

    expect(installResult.backupDir).toBe(backupDir);
    expect(installResult.syncedAttachmentFiles).toBe(2);

    expect(existsSync(join(backupDir, "dev", "state.sqlite"))).toBe(true);
    expect(existsSync(join(backupDir, "userdata", "state.sqlite"))).toBe(true);
    expect(existsSync(join(backupDir, "dev", "attachments", "dev.png"))).toBe(true);
    expect(existsSync(join(backupDir, "userdata", "attachments", "user.png"))).toBe(true);

    expect(readFileSync(paths.devDbPath)).toEqual(readFileSync(mergedPath));
    expect(readFileSync(paths.userdataDbPath)).toEqual(readFileSync(mergedPath));
    expect(existsSync(`${paths.devDbPath}-wal`)).toBe(false);
    expect(existsSync(`${paths.devDbPath}-shm`)).toBe(false);
    expect(existsSync(`${paths.userdataDbPath}-wal`)).toBe(false);
    expect(existsSync(`${paths.userdataDbPath}-shm`)).toBe(false);

    expect(existsSync(join(paths.devAttachmentsDir, "dev.png"))).toBe(true);
    expect(existsSync(join(paths.devAttachmentsDir, "user.png"))).toBe(true);
    expect(existsSync(join(paths.userdataAttachmentsDir, "dev.png"))).toBe(true);
    expect(existsSync(join(paths.userdataAttachmentsDir, "user.png"))).toBe(true);
  });
});
