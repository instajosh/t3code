import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { assert, it } from "@effect/vitest";

import {
  packageProjectZip,
  parsePackageProjectZipArgs,
  resolvePackageProjectZipOutputPath,
} from "./package-project-zip.ts";

function readZipArchiveEntries(archive: Buffer): Map<string, string> {
  const endOfCentralDirectoryOffset = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));

  assert.notEqual(endOfCentralDirectoryOffset, -1);

  const entryCount = archive.readUInt16LE(endOfCentralDirectoryOffset + 10);
  const centralDirectoryOffset = archive.readUInt32LE(endOfCentralDirectoryOffset + 16);
  const entries = new Map<string, string>();

  let cursor = centralDirectoryOffset;

  for (let index = 0; index < entryCount; index += 1) {
    assert.equal(archive.readUInt32LE(cursor), 0x02014b50);

    const compressionMethod = archive.readUInt16LE(cursor + 10);
    const compressedSize = archive.readUInt32LE(cursor + 20);
    const fileNameLength = archive.readUInt16LE(cursor + 28);
    const extraLength = archive.readUInt16LE(cursor + 30);
    const commentLength = archive.readUInt16LE(cursor + 32);
    const localHeaderOffset = archive.readUInt32LE(cursor + 42);
    const fileName = archive.subarray(cursor + 46, cursor + 46 + fileNameLength).toString("utf8");
    const localFileNameLength = archive.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = archive.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localFileNameLength + localExtraLength;
    const compressedContent = archive.subarray(dataStart, dataStart + compressedSize);
    const content = compressionMethod === 8 ? inflateRawSync(compressedContent) : compressedContent;

    entries.set(fileName, content.toString("utf8"));
    cursor += 46 + fileNameLength + extraLength + commentLength;
  }

  return entries;
}

it("parses cli arguments for root and output flags", () => {
  assert.deepStrictEqual(parsePackageProjectZipArgs(["--root", "/tmp/repo", "-o", "out.zip"]), {
    help: false,
    outputPath: "out.zip",
    rootDir: "/tmp/repo",
  });
});

it("packages tracked and untracked files while excluding ignored heavy paths", async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), "package-project-zip-"));

  try {
    execFileSync("git", ["init", "-q"], { cwd: repoRoot, stdio: "ignore" });

    await mkdir(join(repoRoot, "src"), { recursive: true });
    await mkdir(join(repoRoot, "node_modules"), { recursive: true });
    await mkdir(join(repoRoot, "release"), { recursive: true });

    await writeFile(repoRoot + "/.gitignore", "node_modules\nrelease\n*.log\n");
    await writeFile(repoRoot + "/README.md", "tracked content\n");
    await writeFile(join(repoRoot, "src", "main.ts"), "console.log('tracked')\n");
    await writeFile(join(repoRoot, "notes.txt"), "untracked but included\n");
    await writeFile(join(repoRoot, "node_modules", "big.bin"), "ignore me\n");
    await writeFile(join(repoRoot, "release", "old.zip"), "old archive\n");
    await writeFile(join(repoRoot, "debug.log"), "ignore this too\n");

    execFileSync("git", ["add", ".gitignore", "README.md", "src/main.ts"], {
      cwd: repoRoot,
      stdio: "ignore",
    });

    await writeFile(repoRoot + "/README.md", "modified tracked content\n");

    const result = await packageProjectZip({ rootDir: repoRoot });
    const archive = await readFile(result.outputPath);
    const archiveEntries = readZipArchiveEntries(archive);
    const defaultOutputPath = resolvePackageProjectZipOutputPath(repoRoot, undefined);
    const resolvedDefaultOutputPath = await realpath(defaultOutputPath);

    assert.equal(result.outputPath, resolvedDefaultOutputPath);
    assert.equal(basename(result.outputPath), `${basename(repoRoot)}.zip`);
    assert.equal(result.outputPath.includes("/release/"), true);
    assert.equal(archiveEntries.get(".gitignore"), "node_modules\nrelease\n*.log\n");
    assert.equal(archiveEntries.get("README.md"), "modified tracked content\n");
    assert.equal(archiveEntries.get("notes.txt"), "untracked but included\n");
    assert.equal(archiveEntries.get("src/main.ts"), "console.log('tracked')\n");
    assert.equal(archiveEntries.has("node_modules/big.bin"), false);
    assert.equal(archiveEntries.has("debug.log"), false);
    assert.equal(archiveEntries.has("release/old.zip"), false);
    assert.equal(archiveEntries.has("release/" + basename(result.outputPath)), false);
  } finally {
    await rm(repoRoot, { force: true, recursive: true });
  }
});
