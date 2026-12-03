const path = require("node:path");
const fs = require("node:fs");
const manifest = require("../package.json");

const PREBUILT_TARGETS = {
  "linux-x64": "linux-x64",
  "linux-arm64": "linux-arm64",
  "darwin-x64": "darwin-x64",
  "darwin-arm64": "darwin-arm64",
  "win32-x64": "win32-x64",
  "win32-arm64": "win32-arm64",
};

function findDeno(env = process.env, platform = process.platform) {
  const override = env.WORKMAN_DENO_PATH && env.WORKMAN_DENO_PATH.trim();
  if (override && fs.existsSync(override)) return override;
  const exe = platform === "win32" ? "deno.exe" : "deno";
  const pathValue = env.PATH || env.Path || "";
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // continue
    }
  }
  return undefined;
}

exports.resolveBinary = function (platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  const suffix = PREBUILT_TARGETS[key];
  if (!suffix) throw new Error(`Workman has no prebuilt binary for ${key}`);
  const name = `${manifest.name}-${suffix}`;
  let metadata;
  try {
    metadata = require.resolve(`${name}/package.json`);
  } catch {
    throw new Error(
      `Missing ${name}@${manifest.version}. Install optional dependencies; Linux binaries require glibc.`,
    );
  }
  const platformPkg = JSON.parse(fs.readFileSync(metadata, "utf8"));
  if (platformPkg.version !== manifest.version) {
    throw new Error(
      `Workman binary version mismatch: expected ${manifest.version}, found ${platformPkg.version} at ${metadata}.\n` +
        `Your package manager left an older optional dependency installed. Fix with:\n` +
        `  bun install -g ${name}@${manifest.version}\n` +
        `or:\n` +
        `  npm install -g ${manifest.name}@${manifest.version}`,
    );
  }
  return path.join(path.dirname(metadata), "bin", platform === "win32" ? "wm.exe" : "wm");
};

exports.resolveCommand = function (options = {}) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const key = `${platform}-${arch}`;
  if (PREBUILT_TARGETS[key]) {
    return { command: exports.resolveBinary(platform, arch), args: [] };
  }
  const deno = findDeno(env, platform);
  if (deno) {
    return {
      command: deno,
      args: [
        "run",
        "-A",
        "--no-config",
        "--minimum-dependency-age=0",
        `jsr:${manifest.name}@${manifest.version}`,
      ],
    };
  }
  throw new Error(
    `Workman has no prebuilt binary for ${key}, and 'deno' was not found on PATH. ` +
      `Install Deno (e.g. 'pkg install deno' in Termux) to run Workman via JSR.`,
  );
};
