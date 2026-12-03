import { assertEquals, assertThrows } from "@std/assert";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { ensureAndroidTsrsBinary } from "../src/ffi/reflect/tsrs_sync_channel.ts";

Deno.test("ensureAndroidTsrsBinary downloads, verifies SHA256, caches, and rejects mismatches", async () => {
  const workDir = await Deno.makeTempDir({ prefix: "wm-tsrs-android-test-" });
  const stageDir = join(workDir, "stage");
  const releaseDir = join(workDir, "releases", "tsrs-7.1.0-beta.test");
  const cacheDir = join(workDir, "cache");
  mkdirSync(stageDir, { recursive: true });
  mkdirSync(releaseDir, { recursive: true });

  const fakeBinaryContent = "#!/bin/sh\necho fake-tsrs\n";
  writeFileSync(join(stageDir, "tsrs"), fakeBinaryContent, "utf8");
  writeFileSync(join(stageDir, "LICENSE"), "MIT\n", "utf8");

  const archivePath = join(releaseDir, "tsrs-android-arm64.tar.gz");
  const tarResult = spawnSync("tar", ["-czf", archivePath, "-C", stageDir, "."], {
    encoding: "utf8",
  });
  assertEquals(tarResult.status, 0, tarResult.stderr);

  const archiveBytes = readFileSync(archivePath);
  const validHash = createHash("sha256").update(archiveBytes).digest("hex");
  const baseUrl = pathToFileURL(join(workDir, "releases")).href;

  try {
    // 1. Checksum mismatch fails cleanly and does not populate cache.
    writeFileSync(
      join(releaseDir, "SHA256SUMS"),
      `${"0".repeat(64)}  tsrs-android-arm64.tar.gz\n`,
      "utf8",
    );
    assertThrows(
      () =>
        ensureAndroidTsrsBinary({
          version: "7.1.0-beta.test",
          cacheDir,
          releaseBaseUrl: baseUrl,
          quiet: true,
        }),
      Error,
      "Checksum mismatch",
    );
    assertEquals(existsSync(join(cacheDir, "7.1.0-beta.test", "tsrs")), false);

    // 2. Valid checksum downloads, extracts, and caches.
    writeFileSync(
      join(releaseDir, "SHA256SUMS"),
      `${validHash}  tsrs-android-arm64.tar.gz\n`,
      "utf8",
    );
    const binaryPath = ensureAndroidTsrsBinary({
      version: "7.1.0-beta.test",
      cacheDir,
      releaseBaseUrl: baseUrl,
      quiet: true,
    });
    assertEquals(binaryPath, join(cacheDir, "7.1.0-beta.test", "tsrs"));
    assertEquals(readFileSync(binaryPath, "utf8"), fakeBinaryContent);
    assertEquals(readFileSync(join(cacheDir, "7.1.0-beta.test", "LICENSE"), "utf8"), "MIT\n");

    // 3. Subsequent call uses the cache without touching the remote source.
    rmSync(releaseDir, { recursive: true, force: true });
    const cachedAgain = ensureAndroidTsrsBinary({
      version: "7.1.0-beta.test",
      cacheDir,
      releaseBaseUrl: baseUrl,
      quiet: true,
    });
    assertEquals(cachedAgain, binaryPath);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
