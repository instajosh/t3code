#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { lstat, mkdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

export interface PackageProjectZipCliOptions {
  readonly help: boolean;
  readonly outputPath: string | undefined;
  readonly rootDir: string | undefined;
}

interface ArchiveEntry {
  readonly content: Buffer;
  readonly mode: number;
  readonly mtime: Date;
  readonly relativePath: string;
}

const ZIP_LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const ZIP_CENTRAL_DIRECTORY_HEADER_SIGNATURE = 0x02014b50;
const ZIP_END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const ZIP_VERSION_NEEDED = 20;
const ZIP_UTF8_FLAG = 0x0800;
const ZIP_DEFLATE_METHOD = 8;
const ZIP_STORE_METHOD = 0;
const ZIP_VERSION_MADE_BY_UNIX = ZIP_VERSION_NEEDED | (3 << 8);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);

  for (let index = 0; index < 256; index += 1) {
    let value = index;

    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 0 ? value >>> 1 : 0xedb88320 ^ (value >>> 1);
    }

    table[index] = value >>> 0;
  }

  return table;
})();

function printHelp(): void {
  console.log(`Usage: node scripts/package-project-zip.ts [--root <path>] [--output <path>]

Packages the current git project into a zip using tracked files plus untracked,
non-ignored working files. Ignored paths like node_modules, build output, and
release artifacts stay out of the archive.

Options:
  -r, --root <path>    Project directory or any path inside the target git repo
  -o, --output <path>  Output zip path (defaults to release/<repo-name>.zip)
  -h, --help           Show this help text`);
}

function fail(message: string): never {
  throw new Error(message);
}

export function parsePackageProjectZipArgs(argv: readonly string[]): PackageProjectZipCliOptions {
  let outputPath: string | undefined;
  let rootDir: string | undefined;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    switch (token) {
      case "--help":
      case "-h": {
        help = true;
        break;
      }
      case "--output":
      case "-o": {
        outputPath = argv[index + 1] ?? fail(`Missing value for ${token}.`);
        index += 1;
        break;
      }
      case "--root":
      case "-r": {
        rootDir = argv[index + 1] ?? fail(`Missing value for ${token}.`);
        index += 1;
        break;
      }
      default: {
        fail(`Unknown argument: ${token}`);
      }
    }
  }

  return { help, outputPath, rootDir };
}

function runGit(args: readonly string[], cwd: string): string {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const message =
      error instanceof Error && "message" in error ? String(error.message) : String(error);
    fail(`Git command failed in ${cwd}: ${message}`);
  }
}

export function resolveRepositoryRoot(startDir: string): string {
  return runGit(["rev-parse", "--show-toplevel"], resolve(startDir)).trim();
}

export function resolvePackageProjectZipOutputPath(
  repoRoot: string,
  outputPath: string | undefined,
): string {
  return resolve(repoRoot, outputPath ?? join("release", `${basename(repoRoot)}.zip`));
}

export function parseNullDelimitedFileList(rawOutput: string): string[] {
  return rawOutput.split("\0").filter((value) => value.length > 0);
}

function toRepoRelativePath(repoRoot: string, targetPath: string): string | null {
  const relativePath = relative(repoRoot, resolve(targetPath));

  if (
    relativePath.length === 0 ||
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    return null;
  }

  return relativePath.split(sep).join("/");
}

export function normalizeArchivePaths(
  filePaths: readonly string[],
  options: {
    readonly outputPath: string;
    readonly repoRoot: string;
  },
): string[] {
  const normalizedPaths = new Set<string>();
  const outputRelativePath = toRepoRelativePath(options.repoRoot, options.outputPath);

  for (const filePath of filePaths) {
    const normalizedPath = filePath.replaceAll("\\", "/").replace(/^\.\//u, "");

    if (normalizedPath.length === 0) continue;
    if (normalizedPath.startsWith("/")) continue;
    if (normalizedPath === ".." || normalizedPath.startsWith("../")) continue;
    if (normalizedPath.includes("/../")) continue;
    if (normalizedPath === outputRelativePath) continue;

    normalizedPaths.add(normalizedPath);
  }

  return Array.from(normalizedPaths).toSorted((left, right) => left.localeCompare(right));
}

function listGitFiles(repoRoot: string): string[] {
  const output = runGit(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], repoRoot);
  return parseNullDelimitedFileList(output);
}

async function collectArchiveEntries(
  repoRoot: string,
  relativePaths: readonly string[],
): Promise<ArchiveEntry[]> {
  const entries: ArchiveEntry[] = [];

  for (const relativePath of relativePaths) {
    const absolutePath = join(repoRoot, relativePath);

    let stats;
    try {
      stats = await lstat(absolutePath);
    } catch {
      continue;
    }

    if (stats.isDirectory()) {
      continue;
    }

    if (stats.isSymbolicLink()) {
      const linkTarget = await readlink(absolutePath, "utf8");
      entries.push({
        content: Buffer.from(linkTarget, "utf8"),
        mode: 0o120777,
        mtime: stats.mtime,
        relativePath,
      });
      continue;
    }

    if (!stats.isFile()) {
      continue;
    }

    entries.push({
      content: await readFile(absolutePath),
      mode: stats.mode,
      mtime: stats.mtime,
      relativePath,
    });
  }

  return entries;
}

function toDosDateTime(date: Date): { readonly dosDate: number; readonly dosTime: number } {
  const year = Math.max(1980, date.getFullYear());
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  return {
    dosDate: ((year - 1980) << 9) | (month << 5) | day,
    dosTime: (hours << 11) | (minutes << 5) | seconds,
  };
}

function crc32(buffer: Uint8Array): number {
  let crc = 0xffffffff;

  for (const byte of buffer) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }

  return (crc ^ 0xffffffff) >>> 0;
}

function makeZipArchive(entries: readonly ArchiveEntry[]): Buffer {
  const localFileChunks: Buffer[] = [];
  const centralDirectoryChunks: Buffer[] = [];
  let currentOffset = 0;

  for (const entry of entries) {
    const fileName = Buffer.from(entry.relativePath, "utf8");
    const deflated = deflateRawSync(entry.content, { level: 9 });
    const shouldCompress = deflated.length < entry.content.length;
    const compressedContent = shouldCompress ? deflated : entry.content;
    const compressionMethod = shouldCompress ? ZIP_DEFLATE_METHOD : ZIP_STORE_METHOD;
    const checksum = crc32(entry.content);
    const { dosDate, dosTime } = toDosDateTime(entry.mtime);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(ZIP_LOCAL_FILE_HEADER_SIGNATURE, 0);
    localHeader.writeUInt16LE(ZIP_VERSION_NEEDED, 4);
    localHeader.writeUInt16LE(ZIP_UTF8_FLAG, 6);
    localHeader.writeUInt16LE(compressionMethod, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressedContent.length, 18);
    localHeader.writeUInt32LE(entry.content.length, 22);
    localHeader.writeUInt16LE(fileName.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localFileChunks.push(localHeader, fileName, compressedContent);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(ZIP_CENTRAL_DIRECTORY_HEADER_SIGNATURE, 0);
    centralHeader.writeUInt16LE(ZIP_VERSION_MADE_BY_UNIX, 4);
    centralHeader.writeUInt16LE(ZIP_VERSION_NEEDED, 6);
    centralHeader.writeUInt16LE(ZIP_UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(compressionMethod, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressedContent.length, 20);
    centralHeader.writeUInt32LE(entry.content.length, 24);
    centralHeader.writeUInt16LE(fileName.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(((entry.mode & 0xffff) * 0x10000) >>> 0, 38);
    centralHeader.writeUInt32LE(currentOffset, 42);

    centralDirectoryChunks.push(centralHeader, fileName);
    currentOffset += localHeader.length + fileName.length + compressedContent.length;
  }

  const centralDirectoryOffset = currentOffset;
  const centralDirectorySize = centralDirectoryChunks.reduce(
    (size, chunk) => size + chunk.length,
    0,
  );
  const endOfCentralDirectory = Buffer.alloc(22);
  endOfCentralDirectory.writeUInt32LE(ZIP_END_OF_CENTRAL_DIRECTORY_SIGNATURE, 0);
  endOfCentralDirectory.writeUInt16LE(0, 4);
  endOfCentralDirectory.writeUInt16LE(0, 6);
  endOfCentralDirectory.writeUInt16LE(entries.length, 8);
  endOfCentralDirectory.writeUInt16LE(entries.length, 10);
  endOfCentralDirectory.writeUInt32LE(centralDirectorySize, 12);
  endOfCentralDirectory.writeUInt32LE(centralDirectoryOffset, 16);
  endOfCentralDirectory.writeUInt16LE(0, 20);

  return Buffer.concat([...localFileChunks, ...centralDirectoryChunks, endOfCentralDirectory]);
}

export async function packageProjectZip(
  options: {
    readonly outputPath?: string;
    readonly rootDir?: string;
  } = {},
): Promise<{
  readonly fileCount: number;
  readonly outputPath: string;
  readonly repoRoot: string;
}> {
  const repoRoot = resolveRepositoryRoot(options.rootDir ?? process.cwd());
  const outputPath = resolvePackageProjectZipOutputPath(repoRoot, options.outputPath);
  const relativePaths = normalizeArchivePaths(listGitFiles(repoRoot), {
    outputPath,
    repoRoot,
  });
  const archiveEntries = await collectArchiveEntries(repoRoot, relativePaths);

  if (archiveEntries.length === 0) {
    fail(`No files were eligible for packaging in ${repoRoot}.`);
  }

  await mkdir(dirname(outputPath), { recursive: true });
  await rm(outputPath, { force: true });
  await writeFile(outputPath, makeZipArchive(archiveEntries));

  return {
    fileCount: archiveEntries.length,
    outputPath,
    repoRoot,
  };
}

async function main(): Promise<void> {
  const options = parsePackageProjectZipArgs(process.argv.slice(2));

  if (options.help) {
    printHelp();
    return;
  }

  const packageOptions: {
    outputPath?: string;
    rootDir?: string;
  } = {};

  if (options.outputPath !== undefined) {
    packageOptions.outputPath = options.outputPath;
  }
  if (options.rootDir !== undefined) {
    packageOptions.rootDir = options.rootDir;
  }

  const result = await packageProjectZip(packageOptions);

  console.log(
    `Created ${result.outputPath} with ${result.fileCount} files from ${result.repoRoot}`,
  );
}

const isMainModule =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
