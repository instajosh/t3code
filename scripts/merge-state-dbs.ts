#!/usr/bin/env node

import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import * as NodeOS from "node:os";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join, resolve } from "node:path";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Option } from "effect";
import { Command, Flag } from "effect/unstable/cli";

const TABLES = [
  "projection_projects",
  "projection_threads",
  "projection_thread_messages",
  "projection_thread_activities",
  "projection_thread_proposed_plans",
  "projection_turns",
  "projection_pending_approvals",
  "projection_thread_sessions",
  "provider_session_runtime",
] as const;

type StateTableName = (typeof TABLES)[number];

export interface StateDbPaths {
  readonly baseDir: string;
  readonly devDbPath: string;
  readonly userdataDbPath: string;
  readonly devAttachmentsDir: string;
  readonly userdataAttachmentsDir: string;
}

export interface StateDbCounts {
  readonly projection_projects: number;
  readonly projection_threads: number;
  readonly projection_thread_messages: number;
  readonly projection_thread_activities: number;
  readonly projection_thread_proposed_plans: number;
  readonly projection_turns: number;
  readonly projection_pending_approvals: number;
  readonly projection_thread_sessions: number;
  readonly provider_session_runtime: number;
}

export interface StateDbOverlapSummary {
  readonly threadIdOverlap: number;
  readonly projectIdOverlap: number;
  readonly activeWorkspaceRootOverlap: number;
  readonly messageIdOverlap: number;
  readonly activityIdOverlap: number;
  readonly planIdOverlap: number;
  readonly pendingApprovalIdOverlap: number;
  readonly turnOverlap: number;
  readonly providerRuntimeThreadOverlap: number;
}

export interface StateDbAnalysis {
  readonly paths: StateDbPaths;
  readonly devCounts: StateDbCounts;
  readonly userdataCounts: StateDbCounts;
  readonly overlap: StateDbOverlapSummary;
  readonly warnings: ReadonlyArray<string>;
}

export interface MergeExecutionOptions {
  readonly paths: StateDbPaths;
  readonly outputDbPath: string;
  readonly overwriteOutput: boolean;
}

export interface MergeExecutionResult {
  readonly analysis: StateDbAnalysis;
  readonly outputDbPath: string;
  readonly mergedCounts: StateDbCounts;
  readonly integrityCheck: string;
}

export interface InstallOptions {
  readonly paths: StateDbPaths;
  readonly mergedDbPath: string;
  readonly backupDir: string;
  readonly syncAttachments: boolean;
}

export interface InstallResult {
  readonly backupDir: string;
  readonly syncedAttachmentFiles: number;
}

function expandHomePath(input: string): string {
  if (input === "~") {
    return NodeOS.homedir();
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return join(NodeOS.homedir(), input.slice(2));
  }
  return input;
}

function resolvePath(input: string): string {
  return resolve(expandHomePath(input.trim()));
}

function resolveStateDbPaths(input?: {
  readonly baseDir?: string;
  readonly devDbPath?: string;
  readonly userdataDbPath?: string;
}): StateDbPaths {
  const baseDir = resolvePath(input?.baseDir?.trim() || join(NodeOS.homedir(), ".t3"));
  const devDbPath = resolvePath(input?.devDbPath?.trim() || join(baseDir, "dev", "state.sqlite"));
  const userdataDbPath = resolvePath(
    input?.userdataDbPath?.trim() || join(baseDir, "userdata", "state.sqlite"),
  );

  if (devDbPath === userdataDbPath) {
    throw new Error("Dev and userdata DB paths must be different.");
  }

  return {
    baseDir,
    devDbPath,
    userdataDbPath,
    devAttachmentsDir: join(dirname(devDbPath), "attachments"),
    userdataAttachmentsDir: join(dirname(userdataDbPath), "attachments"),
  };
}

function openDatabase(path: string): DatabaseSync {
  return new DatabaseSync(path);
}

function closeDatabase(db: DatabaseSync): void {
  db.close();
}

function getCount(db: DatabaseSync, table: StateTableName): number {
  const row = db.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count: number };
  return Number(row.count);
}

function readCounts(db: DatabaseSync): StateDbCounts {
  return {
    projection_projects: getCount(db, "projection_projects"),
    projection_threads: getCount(db, "projection_threads"),
    projection_thread_messages: getCount(db, "projection_thread_messages"),
    projection_thread_activities: getCount(db, "projection_thread_activities"),
    projection_thread_proposed_plans: getCount(db, "projection_thread_proposed_plans"),
    projection_turns: getCount(db, "projection_turns"),
    projection_pending_approvals: getCount(db, "projection_pending_approvals"),
    projection_thread_sessions: getCount(db, "projection_thread_sessions"),
    provider_session_runtime: getCount(db, "provider_session_runtime"),
  };
}

function querySingleNumber(db: DatabaseSync, sql: string): number {
  const row = db.prepare(sql).get() as Record<string, number>;
  const firstValue = Object.values(row)[0];
  return Number(firstValue ?? 0);
}

function escapeSqlitePath(path: string): string {
  return path.replaceAll("'", "''");
}

function buildWarnings(overlap: StateDbOverlapSummary): ReadonlyArray<string> {
  const warnings: string[] = [];
  if (overlap.activeWorkspaceRootOverlap > 0) {
    warnings.push(
      `Detected ${String(overlap.activeWorkspaceRootOverlap)} active workspace_root overlap(s); source project IDs will be remapped onto existing userdata projects.`,
    );
  }
  if (
    overlap.threadIdOverlap > 0 ||
    overlap.messageIdOverlap > 0 ||
    overlap.activityIdOverlap > 0 ||
    overlap.planIdOverlap > 0 ||
    overlap.pendingApprovalIdOverlap > 0 ||
    overlap.turnOverlap > 0 ||
    overlap.providerRuntimeThreadOverlap > 0
  ) {
    warnings.push(
      "Detected overlapping thread-scoped identifiers beyond workspace roots; inserts use NOT EXISTS guards, so review the dry-run summary before installing.",
    );
  }
  warnings.push(
    "This tool merges projection/session state only. It does not merge orchestration_events into a single canonical event log.",
  );
  return warnings;
}

export function analyzeStateDbMerge(paths: StateDbPaths): StateDbAnalysis {
  const devDb = openDatabase(paths.devDbPath);
  try {
    devDb.exec(`ATTACH DATABASE '${escapeSqlitePath(paths.userdataDbPath)}' AS userdata`);

    const overlap: StateDbOverlapSummary = {
      threadIdOverlap: querySingleNumber(
        devDb,
        "SELECT count(*) AS count FROM main.projection_threads AS dev JOIN userdata.projection_threads AS userdata ON dev.thread_id = userdata.thread_id",
      ),
      projectIdOverlap: querySingleNumber(
        devDb,
        "SELECT count(*) AS count FROM main.projection_projects AS dev JOIN userdata.projection_projects AS userdata ON dev.project_id = userdata.project_id",
      ),
      activeWorkspaceRootOverlap: querySingleNumber(
        devDb,
        "SELECT count(*) AS count FROM main.projection_projects AS dev JOIN userdata.projection_projects AS userdata ON dev.workspace_root = userdata.workspace_root WHERE dev.deleted_at IS NULL AND userdata.deleted_at IS NULL",
      ),
      messageIdOverlap: querySingleNumber(
        devDb,
        "SELECT count(*) AS count FROM main.projection_thread_messages AS dev JOIN userdata.projection_thread_messages AS userdata ON dev.message_id = userdata.message_id",
      ),
      activityIdOverlap: querySingleNumber(
        devDb,
        "SELECT count(*) AS count FROM main.projection_thread_activities AS dev JOIN userdata.projection_thread_activities AS userdata ON dev.activity_id = userdata.activity_id",
      ),
      planIdOverlap: querySingleNumber(
        devDb,
        "SELECT count(*) AS count FROM main.projection_thread_proposed_plans AS dev JOIN userdata.projection_thread_proposed_plans AS userdata ON dev.plan_id = userdata.plan_id",
      ),
      pendingApprovalIdOverlap: querySingleNumber(
        devDb,
        "SELECT count(*) AS count FROM main.projection_pending_approvals AS dev JOIN userdata.projection_pending_approvals AS userdata ON dev.request_id = userdata.request_id",
      ),
      turnOverlap: querySingleNumber(
        devDb,
        "SELECT count(*) AS count FROM main.projection_turns AS dev JOIN userdata.projection_turns AS userdata ON dev.thread_id = userdata.thread_id AND ifnull(dev.turn_id, '') = ifnull(userdata.turn_id, '') AND ifnull(dev.checkpoint_turn_count, -1) = ifnull(userdata.checkpoint_turn_count, -1)",
      ),
      providerRuntimeThreadOverlap: querySingleNumber(
        devDb,
        "SELECT count(*) AS count FROM main.provider_session_runtime AS dev JOIN userdata.provider_session_runtime AS userdata ON dev.thread_id = userdata.thread_id",
      ),
    };

    const analysis: StateDbAnalysis = {
      paths,
      devCounts: readCounts(devDb),
      userdataCounts: {
        projection_projects: querySingleNumber(
          devDb,
          "SELECT count(*) AS count FROM userdata.projection_projects",
        ),
        projection_threads: querySingleNumber(
          devDb,
          "SELECT count(*) AS count FROM userdata.projection_threads",
        ),
        projection_thread_messages: querySingleNumber(
          devDb,
          "SELECT count(*) AS count FROM userdata.projection_thread_messages",
        ),
        projection_thread_activities: querySingleNumber(
          devDb,
          "SELECT count(*) AS count FROM userdata.projection_thread_activities",
        ),
        projection_thread_proposed_plans: querySingleNumber(
          devDb,
          "SELECT count(*) AS count FROM userdata.projection_thread_proposed_plans",
        ),
        projection_turns: querySingleNumber(
          devDb,
          "SELECT count(*) AS count FROM userdata.projection_turns",
        ),
        projection_pending_approvals: querySingleNumber(
          devDb,
          "SELECT count(*) AS count FROM userdata.projection_pending_approvals",
        ),
        projection_thread_sessions: querySingleNumber(
          devDb,
          "SELECT count(*) AS count FROM userdata.projection_thread_sessions",
        ),
        provider_session_runtime: querySingleNumber(
          devDb,
          "SELECT count(*) AS count FROM userdata.provider_session_runtime",
        ),
      },
      overlap,
      warnings: buildWarnings(overlap),
    };
    return analysis;
  } finally {
    try {
      devDb.exec("DETACH DATABASE userdata");
    } catch {
      // ignore cleanup errors from partially opened attachments
    }
    closeDatabase(devDb);
  }
}

const MERGE_SQL = `
BEGIN IMMEDIATE;
ATTACH DATABASE '__DEV_DB_PATH__' AS src;

CREATE TEMP TABLE project_map (
  source_project_id TEXT PRIMARY KEY,
  target_project_id TEXT NOT NULL
);

INSERT INTO project_map (source_project_id, target_project_id)
SELECT
  s.project_id AS source_project_id,
  COALESCE(
    (
      SELECT t.project_id
      FROM main.projection_projects AS t
      WHERE t.workspace_root = s.workspace_root
        AND t.deleted_at IS NULL
        AND s.deleted_at IS NULL
      ORDER BY t.updated_at DESC, t.project_id ASC
      LIMIT 1
    ),
    s.project_id
  ) AS target_project_id
FROM src.projection_projects AS s;

INSERT INTO main.projection_projects (
  project_id,
  title,
  workspace_root,
  scripts_json,
  created_at,
  updated_at,
  deleted_at,
  default_model_selection_json
)
SELECT
  s.project_id,
  s.title,
  s.workspace_root,
  s.scripts_json,
  s.created_at,
  s.updated_at,
  s.deleted_at,
  s.default_model_selection_json
FROM src.projection_projects AS s
JOIN project_map AS pm
  ON pm.source_project_id = s.project_id
WHERE pm.target_project_id = s.project_id
  AND NOT EXISTS (
    SELECT 1
    FROM main.projection_projects AS existing
    WHERE existing.project_id = s.project_id
  );

INSERT INTO main.projection_threads (
  thread_id,
  project_id,
  title,
  branch,
  worktree_path,
  latest_turn_id,
  created_at,
  updated_at,
  deleted_at,
  runtime_mode,
  interaction_mode,
  model_selection_json,
  archived_at,
  latest_user_message_at,
  pending_approval_count,
  pending_user_input_count,
  has_actionable_proposed_plan
)
SELECT
  s.thread_id,
  pm.target_project_id,
  s.title,
  s.branch,
  s.worktree_path,
  s.latest_turn_id,
  s.created_at,
  s.updated_at,
  s.deleted_at,
  s.runtime_mode,
  s.interaction_mode,
  s.model_selection_json,
  s.archived_at,
  s.latest_user_message_at,
  s.pending_approval_count,
  s.pending_user_input_count,
  s.has_actionable_proposed_plan
FROM src.projection_threads AS s
JOIN project_map AS pm
  ON pm.source_project_id = s.project_id
WHERE NOT EXISTS (
  SELECT 1
  FROM main.projection_threads AS existing
  WHERE existing.thread_id = s.thread_id
);

INSERT INTO main.projection_thread_messages (
  message_id,
  thread_id,
  turn_id,
  role,
  text,
  is_streaming,
  created_at,
  updated_at,
  attachments_json
)
SELECT
  s.message_id,
  s.thread_id,
  s.turn_id,
  s.role,
  s.text,
  s.is_streaming,
  s.created_at,
  s.updated_at,
  s.attachments_json
FROM src.projection_thread_messages AS s
WHERE NOT EXISTS (
  SELECT 1
  FROM main.projection_thread_messages AS existing
  WHERE existing.message_id = s.message_id
);

INSERT INTO main.projection_thread_activities (
  activity_id,
  thread_id,
  turn_id,
  tone,
  kind,
  summary,
  payload_json,
  created_at,
  sequence
)
SELECT
  s.activity_id,
  s.thread_id,
  s.turn_id,
  s.tone,
  s.kind,
  s.summary,
  s.payload_json,
  s.created_at,
  s.sequence
FROM src.projection_thread_activities AS s
WHERE NOT EXISTS (
  SELECT 1
  FROM main.projection_thread_activities AS existing
  WHERE existing.activity_id = s.activity_id
);

INSERT INTO main.projection_thread_proposed_plans (
  plan_id,
  thread_id,
  turn_id,
  plan_markdown,
  created_at,
  updated_at,
  implemented_at,
  implementation_thread_id
)
SELECT
  s.plan_id,
  s.thread_id,
  s.turn_id,
  s.plan_markdown,
  s.created_at,
  s.updated_at,
  s.implemented_at,
  s.implementation_thread_id
FROM src.projection_thread_proposed_plans AS s
WHERE NOT EXISTS (
  SELECT 1
  FROM main.projection_thread_proposed_plans AS existing
  WHERE existing.plan_id = s.plan_id
);

INSERT INTO main.projection_turns (
  row_id,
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
)
SELECT
  NULL,
  s.thread_id,
  s.turn_id,
  s.pending_message_id,
  s.assistant_message_id,
  s.state,
  s.requested_at,
  s.started_at,
  s.completed_at,
  s.checkpoint_turn_count,
  s.checkpoint_ref,
  s.checkpoint_status,
  s.checkpoint_files_json,
  s.source_proposed_plan_thread_id,
  s.source_proposed_plan_id
FROM src.projection_turns AS s
WHERE NOT EXISTS (
  SELECT 1
  FROM main.projection_turns AS existing
  WHERE existing.thread_id = s.thread_id
    AND ifnull(existing.turn_id, '') = ifnull(s.turn_id, '')
    AND ifnull(existing.checkpoint_turn_count, -1) = ifnull(s.checkpoint_turn_count, -1)
);

INSERT INTO main.projection_pending_approvals (
  request_id,
  thread_id,
  turn_id,
  status,
  decision,
  created_at,
  resolved_at
)
SELECT
  s.request_id,
  s.thread_id,
  s.turn_id,
  s.status,
  s.decision,
  s.created_at,
  s.resolved_at
FROM src.projection_pending_approvals AS s
WHERE NOT EXISTS (
  SELECT 1
  FROM main.projection_pending_approvals AS existing
  WHERE existing.request_id = s.request_id
);

INSERT INTO main.projection_thread_sessions (
  thread_id,
  status,
  provider_name,
  provider_session_id,
  provider_thread_id,
  active_turn_id,
  last_error,
  updated_at,
  runtime_mode
)
SELECT
  s.thread_id,
  s.status,
  s.provider_name,
  s.provider_session_id,
  s.provider_thread_id,
  s.active_turn_id,
  s.last_error,
  s.updated_at,
  s.runtime_mode
FROM src.projection_thread_sessions AS s
WHERE NOT EXISTS (
  SELECT 1
  FROM main.projection_thread_sessions AS existing
  WHERE existing.thread_id = s.thread_id
);

INSERT INTO main.provider_session_runtime (
  thread_id,
  provider_name,
  adapter_key,
  runtime_mode,
  status,
  last_seen_at,
  resume_cursor_json,
  runtime_payload_json
)
SELECT
  s.thread_id,
  s.provider_name,
  s.adapter_key,
  s.runtime_mode,
  s.status,
  s.last_seen_at,
  s.resume_cursor_json,
  s.runtime_payload_json
FROM src.provider_session_runtime AS s
WHERE NOT EXISTS (
  SELECT 1
  FROM main.provider_session_runtime AS existing
  WHERE existing.thread_id = s.thread_id
);

COMMIT;
DETACH DATABASE src;
`;

export function mergeStateDatabases(input: MergeExecutionOptions): MergeExecutionResult {
  const analysis = analyzeStateDbMerge(input.paths);
  const outputDbPath = resolvePath(input.outputDbPath);

  if (existsSync(outputDbPath)) {
    if (!input.overwriteOutput) {
      throw new Error(`Refusing to overwrite existing output DB: ${outputDbPath}`);
    }
    rmSync(outputDbPath, { force: true });
  }

  mkdirSync(dirname(outputDbPath), { recursive: true });
  cpSync(input.paths.userdataDbPath, outputDbPath);

  const mergedDb = openDatabase(outputDbPath);
  try {
    const sql = MERGE_SQL.replace("__DEV_DB_PATH__", escapeSqlitePath(input.paths.devDbPath));
    mergedDb.exec(sql);

    const mergedCounts = readCounts(mergedDb);
    const integrityRow = mergedDb.prepare("PRAGMA integrity_check").get() as Record<
      string,
      string | undefined
    >;
    const integrityCheck = String(Object.values(integrityRow)[0] ?? "");

    if (integrityCheck !== "ok") {
      throw new Error(`Merged DB integrity check failed: ${integrityCheck}`);
    }

    return {
      analysis,
      outputDbPath,
      mergedCounts,
      integrityCheck,
    };
  } finally {
    closeDatabase(mergedDb);
  }
}

function copyMissingFilesRecursive(sourceDir: string, targetDir: string): number {
  if (!existsSync(sourceDir)) {
    return 0;
  }
  mkdirSync(targetDir, { recursive: true });

  let copied = 0;
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const sourcePath = join(sourceDir, entry.name);
    const targetPath = join(targetDir, entry.name);
    if (entry.isDirectory()) {
      copied += copyMissingFilesRecursive(sourcePath, targetPath);
      continue;
    }
    if (!entry.isFile()) {
      continue;
    }
    if (existsSync(targetPath)) {
      continue;
    }
    cpSync(sourcePath, targetPath, { preserveTimestamps: true });
    copied += 1;
  }
  return copied;
}

function removeSqliteSidecars(path: string): void {
  rmSync(`${path}-wal`, { force: true });
  rmSync(`${path}-shm`, { force: true });
}

function makeTimestampLabel(now = new Date()): string {
  return now.toISOString().replaceAll(":", "-");
}

export function installMergedState(input: InstallOptions): InstallResult {
  const backupDir = resolvePath(input.backupDir);
  const backupDevDir = join(backupDir, "dev");
  const backupUserdataDir = join(backupDir, "userdata");

  mkdirSync(backupDevDir, { recursive: true });
  mkdirSync(backupUserdataDir, { recursive: true });

  cpSync(input.paths.devDbPath, join(backupDevDir, basename(input.paths.devDbPath)), {
    preserveTimestamps: true,
  });
  cpSync(
    input.paths.userdataDbPath,
    join(backupUserdataDir, basename(input.paths.userdataDbPath)),
    {
      preserveTimestamps: true,
    },
  );

  if (existsSync(input.paths.devAttachmentsDir)) {
    cpSync(input.paths.devAttachmentsDir, join(backupDevDir, "attachments"), {
      recursive: true,
      force: true,
      preserveTimestamps: true,
    });
  }
  if (existsSync(input.paths.userdataAttachmentsDir)) {
    cpSync(input.paths.userdataAttachmentsDir, join(backupUserdataDir, "attachments"), {
      recursive: true,
      force: true,
      preserveTimestamps: true,
    });
  }

  cpSync(input.mergedDbPath, input.paths.devDbPath, { preserveTimestamps: true, force: true });
  cpSync(input.mergedDbPath, input.paths.userdataDbPath, {
    preserveTimestamps: true,
    force: true,
  });
  removeSqliteSidecars(input.paths.devDbPath);
  removeSqliteSidecars(input.paths.userdataDbPath);

  let syncedAttachmentFiles = 0;
  if (input.syncAttachments) {
    syncedAttachmentFiles += copyMissingFilesRecursive(
      input.paths.devAttachmentsDir,
      input.paths.userdataAttachmentsDir,
    );
    syncedAttachmentFiles += copyMissingFilesRecursive(
      input.paths.userdataAttachmentsDir,
      input.paths.devAttachmentsDir,
    );
  }

  return {
    backupDir,
    syncedAttachmentFiles,
  };
}

function formatCounts(label: string, counts: StateDbCounts): string {
  const lines = [`${label}:`];
  for (const table of TABLES) {
    lines.push(`  ${table}: ${String(counts[table])}`);
  }
  return lines.join("\n");
}

function formatAnalysis(analysis: StateDbAnalysis): string {
  const lines = [
    `baseDir: ${analysis.paths.baseDir}`,
    `devDb: ${analysis.paths.devDbPath}`,
    `userdataDb: ${analysis.paths.userdataDbPath}`,
    "",
    formatCounts("devCounts", analysis.devCounts),
    "",
    formatCounts("userdataCounts", analysis.userdataCounts),
    "",
    "overlap:",
    `  activeWorkspaceRootOverlap: ${String(analysis.overlap.activeWorkspaceRootOverlap)}`,
    `  activityIdOverlap: ${String(analysis.overlap.activityIdOverlap)}`,
    `  messageIdOverlap: ${String(analysis.overlap.messageIdOverlap)}`,
    `  pendingApprovalIdOverlap: ${String(analysis.overlap.pendingApprovalIdOverlap)}`,
    `  planIdOverlap: ${String(analysis.overlap.planIdOverlap)}`,
    `  projectIdOverlap: ${String(analysis.overlap.projectIdOverlap)}`,
    `  providerRuntimeThreadOverlap: ${String(analysis.overlap.providerRuntimeThreadOverlap)}`,
    `  threadIdOverlap: ${String(analysis.overlap.threadIdOverlap)}`,
    `  turnOverlap: ${String(analysis.overlap.turnOverlap)}`,
  ];
  if (analysis.warnings.length > 0) {
    lines.push("", "warnings:");
    for (const warning of analysis.warnings) {
      lines.push(`  - ${warning}`);
    }
  }
  return lines.join("\n");
}

function formatMergeResult(
  mergeResult: MergeExecutionResult,
  installResult: InstallResult | null,
): string {
  const lines = [
    formatAnalysis(mergeResult.analysis),
    "",
    `outputDb: ${mergeResult.outputDbPath}`,
    formatCounts("mergedCounts", mergeResult.mergedCounts),
    `integrityCheck: ${mergeResult.integrityCheck}`,
  ];
  if (installResult) {
    lines.push(
      "",
      `installedTo: ${mergeResult.analysis.paths.devDbPath}`,
      `installedTo: ${mergeResult.analysis.paths.userdataDbPath}`,
      `backupDir: ${installResult.backupDir}`,
      `syncedAttachmentFiles: ${String(installResult.syncedAttachmentFiles)}`,
    );
  }
  return lines.join("\n");
}

const mergeStateDbsCommand = Command.make(
  "merge-state-dbs",
  {
    baseDir: Flag.string("base-dir").pipe(
      Flag.withDescription("Base T3 Code data directory. Defaults to ~/.t3."),
      Flag.optional,
    ),
    devDb: Flag.string("dev-db").pipe(
      Flag.withDescription("Path to the dev state DB. Defaults to <baseDir>/dev/state.sqlite."),
      Flag.optional,
    ),
    userdataDb: Flag.string("userdata-db").pipe(
      Flag.withDescription(
        "Path to the userdata state DB. Defaults to <baseDir>/userdata/state.sqlite.",
      ),
      Flag.optional,
    ),
    dryRun: Flag.boolean("dry-run").pipe(
      Flag.withDescription("Inspect overlap and counts without writing a merged DB."),
      Flag.withDefault(false),
    ),
    output: Flag.string("output").pipe(
      Flag.withDescription("Output path for the merged DB. Required unless --install is used."),
      Flag.optional,
    ),
    install: Flag.boolean("install").pipe(
      Flag.withDescription("Install the merged DB into both live state locations."),
      Flag.withDefault(false),
    ),
    backupDir: Flag.string("backup-dir").pipe(
      Flag.withDescription(
        "Backup directory to use before install. Defaults to <baseDir>/merge-backups/<timestamp>.",
      ),
      Flag.optional,
    ),
    overwriteOutput: Flag.boolean("overwrite-output").pipe(
      Flag.withDescription("Allow overwriting an existing output DB path."),
      Flag.withDefault(false),
    ),
    skipAttachments: Flag.boolean("skip-attachments").pipe(
      Flag.withDescription("Skip attachment union sync during install."),
      Flag.withDefault(false),
    ),
    json: Flag.boolean("json").pipe(
      Flag.withDescription("Print machine-readable JSON output."),
      Flag.withDefault(false),
    ),
  },
  ({
    baseDir,
    devDb,
    userdataDb,
    dryRun,
    output,
    install,
    backupDir,
    overwriteOutput,
    skipAttachments,
    json,
  }) =>
    Effect.sync(() => {
      const resolvedBaseDir = Option.getOrUndefined(baseDir);
      const resolvedDevDb = Option.getOrUndefined(devDb);
      const resolvedUserdataDb = Option.getOrUndefined(userdataDb);
      const resolvedOutput = Option.getOrUndefined(output);
      const resolvedBackupDirFlag = Option.getOrUndefined(backupDir);
      const paths = resolveStateDbPaths({
        ...(resolvedBaseDir ? { baseDir: resolvedBaseDir } : {}),
        ...(resolvedDevDb ? { devDbPath: resolvedDevDb } : {}),
        ...(resolvedUserdataDb ? { userdataDbPath: resolvedUserdataDb } : {}),
      });
      const analysis = analyzeStateDbMerge(paths);

      if (dryRun) {
        const payload = { mode: "dry-run" as const, analysis };
        console.log(json ? JSON.stringify(payload, null, 2) : formatAnalysis(analysis));
        return;
      }

      if (!resolvedOutput && !install) {
        throw new Error("Specify --output to write a merged DB, or use --install.");
      }

      const resolvedBackupDir =
        resolvedBackupDirFlag?.trim() || join(paths.baseDir, "merge-backups", makeTimestampLabel());
      const resolvedOutputPath =
        resolvedOutput?.trim() || join(resolvedBackupDir, "merged-state.sqlite");

      const mergeResult = mergeStateDatabases({
        paths,
        outputDbPath: resolvedOutputPath,
        overwriteOutput,
      });

      const installResult = install
        ? installMergedState({
            paths,
            mergedDbPath: mergeResult.outputDbPath,
            backupDir: resolvedBackupDir,
            syncAttachments: !skipAttachments,
          })
        : null;

      const payload = {
        mode: install ? ("install" as const) : ("merge" as const),
        mergeResult,
        installResult,
      };
      console.log(
        json ? JSON.stringify(payload, null, 2) : formatMergeResult(mergeResult, installResult),
      );
    }),
).pipe(
  Command.withDescription(
    "Inspect, merge, and optionally install T3 Code state DBs from ~/.t3/dev and ~/.t3/userdata.",
  ),
);

if (import.meta.main) {
  Command.run(mergeStateDbsCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}

export { mergeStateDbsCommand };
