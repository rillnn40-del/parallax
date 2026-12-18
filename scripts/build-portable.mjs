import { smokeSpeech } from "./smoke-speech.mjs";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");
// Local verification must not replace an existing unpacked installation or its data.
const verifyOnly = process.argv.includes("--verify-only");
const DIST_PORTABLE_REL = verifyOnly
  ? relative(REPO_ROOT, mkdtempSync(join(REPO_ROOT, ".portable-check-")))
  : "dist-portable";
const DIST_PORTABLE_DIR = join(REPO_ROOT, DIST_PORTABLE_REL);
const WEB_DIST_DIR = join(REPO_ROOT, "apps", "web", "dist");

const IS_WIN = process.platform === "win32";
const PLATFORM_TAG =
  process.platform === "win32"
    ? "win"
    : process.platform === "darwin"
      ? "macos"
      : process.platform;
const ARCH_TAG = process.arch;

function parseArgs(argv) {
  let version = null;
  let skipSmoke = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--version" && argv[i + 1]) {
      version = argv[i + 1].trim().replace(/^v/i, "");
      i += 1;
    } else if (arg === "--skip-smoke") {
      skipSmoke = true;
    }
  }
  if (!version) {
    const rootPkg = JSON.parse(
      readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
    );
    version = String(rootPkg.version || "0.1.0").replace(/^v/i, "");
  }
  return { version, skipSmoke };
}

function runChecked(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: REPO_ROOT,
    stdio: "inherit",
    ...options,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `Command failed (${String(result.status)}): ${command} ${args.join(" ")}`,
    );
  }
}

function runPnpm(args, extraEnv = {}) {
  runChecked("pnpm", args, {
    shell: IS_WIN,
    env: {
      ...process.env,
      ...extraEnv,
    },
  });
}

function assertZeroSymlinks(rootDir) {
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        throw new Error(
          `Portable bundle contains a symlink (unsafe for archives): ${relative(rootDir, fullPath)}`,
        );
      }
      if (stat.isDirectory()) {
        stack.push(fullPath);
      }
    }
  }
}

function removeMatchingEntries(rootDir, filePredicate, dirPredicate = () => false) {
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        if (dirPredicate(entry.name, fullPath)) {
          rmSync(fullPath, { recursive: true, force: true });
        } else {
          stack.push(fullPath);
        }
      } else if (entry.isFile() && filePredicate(entry.name, fullPath)) {
        rmSync(fullPath, { force: true });
      }
    }
  }
}

function isDevOrEvalFileName(name) {
  return (
    name.endsWith(".test.ts") ||
    name.endsWith("-benchmark.ts") ||
    name.endsWith("-test-helpers.ts") ||
    name.startsWith("eval-")
  );
}

function assertNoDevOrEvalFiles(serverDir) {
  const forbidden = [];
  const stack = [serverDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      const rel = relative(serverDir, fullPath).replaceAll("\\", "/");
      if (entry.isDirectory()) {
        if (entry.name === "node_modules") {
          continue;
        }
        if (entry.name === "__fixtures__" || entry.name === "test" || entry.name === "scripts") {
          forbidden.push(rel);
          continue;
        }
        stack.push(fullPath);
      } else if (entry.isFile() && isDevOrEvalFileName(entry.name)) {
        forbidden.push(rel);
      }
    }
  }
  if (forbidden.length > 0) {
    throw new Error(
      `Portable server bundle contains dev/test/eval files: ${forbidden.join(", ")}`,
    );
  }
}

function parseLockfileServerGraph() {
  const lockText = readFileSync(join(REPO_ROOT, "pnpm-lock.yaml"), "utf8");
  const lines = lockText.split(/\r?\n/);

  /** @type {Map<string, string>} Direct server/shared prod deps: name -> clean version */
  const directProdDeps = new Map();
  /** @type {string[]} Root snapshot keys for BFS */
  const rootSnapshotKeys = [];
  /** @type {Map<string, string[]>} snapshotKey -> child snapshotKeys */
  const snapshotEdges = new Map();

  let section = null;
  let currentImporter = null;
  let currentDepGroup = null;
  let currentDepName = null;
  let currentSnapshot = null;
  let currentSnapshotGroup = null;

  const stripQuotes = (s) => s.replace(/^['"]|['"]$/g, "");
  const stripPeers = (key) => {
    const idx = key.indexOf("(");
    return idx === -1 ? key : key.slice(0, idx);
  };

  for (const line of lines) {
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    if (!line.startsWith(" ")) {
      section = line.startsWith("importers:")
        ? "importers"
        : line.startsWith("snapshots:")
          ? "snapshots"
          : null;
      currentImporter = null;
      currentDepGroup = null;
      currentDepName = null;
      currentSnapshot = null;
      currentSnapshotGroup = null;
      continue;
    }

    if (section === "importers") {
      const importerMatch = /^  ([^ ].*?):\s*$/.exec(line);
      if (importerMatch) {
        currentImporter = stripQuotes(importerMatch[1]);
        currentDepGroup = null;
        currentDepName = null;
        continue;
      }
      if (currentImporter !== "apps/server" && currentImporter !== "packages/shared") {
        continue;
      }
      const groupMatch = /^    ([A-Za-z]+):\s*$/.exec(line);
      if (groupMatch) {
        currentDepGroup = groupMatch[1];
        currentDepName = null;
        continue;
      }
      if (currentDepGroup !== "dependencies") {
        continue;
      }
      const depMatch = /^      ([^ ].*?):\s*$/.exec(line);
      if (depMatch) {
        currentDepName = stripQuotes(depMatch[1]);
        continue;
      }
      const verMatch = /^        version:\s+(.+?)\s*$/.exec(line);
      if (verMatch && currentDepName) {
        const rawVer = stripQuotes(verMatch[1]);
        if (!rawVer.startsWith("link:") && !rawVer.startsWith("file:")) {
          directProdDeps.set(currentDepName, stripPeers(rawVer));
          rootSnapshotKeys.push(`${currentDepName}@${rawVer}`);
        }
      }
    } else if (section === "snapshots") {
      const snapMatch = /^  ([^ ].*?):\s*(\{\})?\s*$/.exec(line);
      if (snapMatch) {
        currentSnapshot = stripQuotes(snapMatch[1]);
        currentSnapshotGroup = null;
        if (!snapshotEdges.has(currentSnapshot)) {
          snapshotEdges.set(currentSnapshot, []);
        }
        continue;
      }
      if (!currentSnapshot) {
        continue;
      }
      const groupMatch = /^    ([A-Za-z]+):\s*$/.exec(line);
      if (groupMatch) {
        currentSnapshotGroup = groupMatch[1];
        continue;
      }
      if (
        currentSnapshotGroup !== "dependencies" &&
        currentSnapshotGroup !== "optionalDependencies"
      ) {
        continue;
      }
      const edgeMatch = /^      ([^:]+?):\s+(.+?)\s*$/.exec(line);
      if (edgeMatch) {
        const depName = stripQuotes(edgeMatch[1].trim());
        const depVer = stripQuotes(edgeMatch[2].trim());
        const headBeforeParen = stripPeers(depVer);
        const childKey = headBeforeParen.includes("@")
          ? depVer
          : `${depName}@${depVer}`;
        snapshotEdges.get(currentSnapshot).push(childKey);
      }
    }
  }

  // BFS over pnpm-lock.yaml snapshots to obtain the exact reachable closure of @parallax/server + @parallax/shared.
  const visitedSnapshots = new Set();
  const reachablePackageIds = new Set();
  const queue = [...rootSnapshotKeys];
  while (queue.length > 0) {
    const key = queue.pop();
    if (visitedSnapshots.has(key)) {
      continue;
    }
    visitedSnapshots.add(key);
    reachablePackageIds.add(stripPeers(key));
    const children = snapshotEdges.get(key) ?? [];
    for (const child of children) {
      if (!visitedSnapshots.has(child)) {
        queue.push(child);
      }
    }
  }

  return { directProdDeps, reachablePackageIds };
}

function pruneUnreachableWorkspacePackages(nodeModulesDir, reachablePackageIds) {
  for (const entry of readdirSync(nodeModulesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) {
      continue;
    }
    const fullPath = join(nodeModulesDir, entry.name);
    if (entry.name.startsWith("@")) {
      for (const scoped of readdirSync(fullPath, { withFileTypes: true })) {
        const pkgDir = join(fullPath, scoped.name);
        if (lstatSync(pkgDir).isSymbolicLink()) {
          rmSync(pkgDir, { recursive: true, force: true });
          continue;
        }
        if (!scoped.isDirectory()) {
          continue;
        }
        const pkgJsonPath = join(pkgDir, "package.json");
        if (!existsSync(pkgJsonPath)) {
          continue;
        }
        const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
        const id = `${String(pkg.name ?? "")}@${String(pkg.version ?? "")}`;
        if (!reachablePackageIds.has(id)) {
          rmSync(pkgDir, { recursive: true, force: true });
        }
      }
      if (readdirSync(fullPath).length === 0) {
        rmSync(fullPath, { recursive: true, force: true });
      }
    } else {
      if (lstatSync(fullPath).isSymbolicLink()) {
        rmSync(fullPath, { recursive: true, force: true });
        continue;
      }
      const pkgJsonPath = join(fullPath, "package.json");
      if (!existsSync(pkgJsonPath)) {
        continue;
      }
      const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
      const id = `${String(pkg.name ?? "")}@${String(pkg.version ?? "")}`;
      if (!reachablePackageIds.has(id)) {
        rmSync(fullPath, { recursive: true, force: true });
      }
    }
  }
}

function collectInstalledPackageJsonDirs(nodeModulesDir) {
  /** @type {Array<{ name: string; version: string; relPath: string }>} */
  const found = [];
  const stack = [nodeModulesDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const fullPath = join(current, entry.name);
      if (entry.name.startsWith("@")) {
        for (const scoped of readdirSync(fullPath, { withFileTypes: true })) {
          if (!scoped.isDirectory()) {
            continue;
          }
          const pkgDir = join(fullPath, scoped.name);
          const pkgJsonPath = join(pkgDir, "package.json");
          if (existsSync(pkgJsonPath)) {
            const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
            if (pkg.name && pkg.version) {
              found.push({
                name: String(pkg.name),
                version: String(pkg.version),
                relPath: relative(nodeModulesDir, pkgDir).replaceAll("\\", "/"),
              });
            }
          }
          const nestedNm = join(pkgDir, "node_modules");
          if (existsSync(nestedNm)) {
            stack.push(nestedNm);
          }
        }
      } else {
        const pkgJsonPath = join(fullPath, "package.json");
        if (existsSync(pkgJsonPath)) {
          const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
          if (pkg.name && pkg.version) {
            found.push({
              name: String(pkg.name),
              version: String(pkg.version),
              relPath: relative(nodeModulesDir, fullPath).replaceAll("\\", "/"),
            });
          }
        }
        const nestedNm = join(fullPath, "node_modules");
        if (existsSync(nestedNm)) {
          stack.push(nestedNm);
        }
      }
    }
  }
  return found;
}

function assertLockfilePinnedDeploy(stageNodeModules, directProdDeps, reachablePackageIds) {
  if (directProdDeps.size === 0 || reachablePackageIds.size === 0) {
    throw new Error("Failed to parse dependency graph from pnpm-lock.yaml.");
  }

  const drifts = [];
  for (const [depName, expectedVersion] of directProdDeps) {
    const pkgPath = join(stageNodeModules, ...depName.split("/"), "package.json");
    if (!existsSync(pkgPath)) {
      drifts.push(`missing direct dependency ${depName}@${expectedVersion}`);
      continue;
    }
    const actualVersion = String(JSON.parse(readFileSync(pkgPath, "utf8")).version ?? "");
    if (actualVersion !== expectedVersion) {
      drifts.push(
        `${depName}: deployed ${actualVersion} !== pnpm-lock.yaml ${expectedVersion}`,
      );
    }
  }

  for (const installed of collectInstalledPackageJsonDirs(stageNodeModules)) {
    if (installed.name === "@parallax/shared") {
      continue;
    }
    const key = `${installed.name}@${installed.version}`;
    if (!reachablePackageIds.has(key)) {
      drifts.push(
        `unpinned or web-only package ${key} (at ${installed.relPath}) not in @parallax/server lockfile closure`,
      );
    }
  }

  if (drifts.length > 0) {
    throw new Error(
      `Portable deploy drifted from pnpm-lock.yaml:\n  - ${drifts.join("\n  - ")}`,
    );
  }
}

function stageServerWithFrozenLockfile(stageDir, directProdDeps, reachablePackageIds) {
  const stageWorkspace = `${stageDir}-workspace`;
  rmSync(stageWorkspace, { recursive: true, force: true });
  mkdirSync(join(stageWorkspace, "apps", "server"), { recursive: true });
  mkdirSync(join(stageWorkspace, "apps", "web"), { recursive: true });
  mkdirSync(join(stageWorkspace, "packages", "shared"), { recursive: true });

  for (const rootFile of ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"]) {
    copyFileSync(join(REPO_ROOT, rootFile), join(stageWorkspace, rootFile));
  }
  copyFileSync(
    join(REPO_ROOT, "apps", "server", "package.json"),
    join(stageWorkspace, "apps", "server", "package.json"),
  );
  copyFileSync(
    join(REPO_ROOT, "apps", "web", "package.json"),
    join(stageWorkspace, "apps", "web", "package.json"),
  );
  copyFileSync(
    join(REPO_ROOT, "packages", "shared", "package.json"),
    join(stageWorkspace, "packages", "shared", "package.json"),
  );

  try {
    runChecked(
      "pnpm",
      [
        "install",
        "--prod",
        "--frozen-lockfile",
        "--offline",
        "--filter",
        "@parallax/server...",
      ],
      {
        cwd: stageWorkspace,
        shell: IS_WIN,
        env: {
          ...process.env,
          npm_config_node_linker: "hoisted",
        },
      },
    );

    mkdirSync(stageDir, { recursive: true });
    copyFileSync(
      join(REPO_ROOT, "apps", "server", "package.json"),
      join(stageDir, "package.json"),
    );
    cpSync(join(REPO_ROOT, "apps", "server", "src"), join(stageDir, "src"), {
      recursive: true,
    });
    if (existsSync(join(REPO_ROOT, "apps", "server", "assets"))) {
      cpSync(
        join(REPO_ROOT, "apps", "server", "assets"),
        join(stageDir, "assets"),
        { recursive: true },
      );
    }

    const stageNodeModules = join(stageDir, "node_modules");
    cpSync(join(stageWorkspace, "node_modules"), stageNodeModules, {
      recursive: true,
      verbatimSymlinks: true,
    });

    // Merge any server-scoped nested overrides (skipping workspace symlinks).
    const serverScopedNm = join(stageWorkspace, "apps", "server", "node_modules");
    if (existsSync(serverScopedNm)) {
      for (const entry of readdirSync(serverScopedNm, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) {
          continue;
        }
        const srcEntry = join(serverScopedNm, entry.name);
        if (entry.name.startsWith("@") && entry.isDirectory()) {
          for (const scoped of readdirSync(srcEntry, { withFileTypes: true })) {
            const scopedSrc = join(srcEntry, scoped.name);
            if (lstatSync(scopedSrc).isSymbolicLink()) {
              continue;
            }
            const scopedDest = join(stageNodeModules, entry.name, scoped.name);
            rmSync(scopedDest, { recursive: true, force: true });
            mkdirSync(join(stageNodeModules, entry.name), { recursive: true });
            cpSync(scopedSrc, scopedDest, { recursive: true });
          }
        } else if (!lstatSync(srcEntry).isSymbolicLink()) {
          const destEntry = join(stageNodeModules, entry.name);
          rmSync(destEntry, { recursive: true, force: true });
          cpSync(srcEntry, destEntry, { recursive: true });
        }
      }
    }

    pruneUnreachableWorkspacePackages(stageNodeModules, reachablePackageIds);
    prunePortableNodeModules(stageNodeModules);
    buildCompiledSharedIntoNodeModules(stageNodeModules);
    assertLockfilePinnedDeploy(stageNodeModules, directProdDeps, reachablePackageIds);
  } finally {
    rmSync(stageWorkspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  }
}

function prunePortableNodeModules(nodeModulesDir) {
  // Remove root devDependencies, pnpm metadata, and CLI .bin symlinks not needed at runtime.
  for (const devDir of ["@typescript", "typescript", "@types", ".pnpm", ".bin"]) {
    const target = join(nodeModulesDir, devDir);
    if (existsSync(target)) {
      rmSync(target, { recursive: true, force: true });
    }
  }
  // Remove any nested node_modules/.bin directories (POSIX CLI symlinks).
  const binScanStack = [nodeModulesDir];
  while (binScanStack.length > 0) {
    const current = binScanStack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === ".bin") {
          rmSync(fullPath, { recursive: true, force: true });
        } else {
          binScanStack.push(fullPath);
        }
      }
    }
  }

  // Prune C++ build sources & non-target platform prebuilds from better-sqlite3.
  const betterSqliteDir = join(nodeModulesDir, "better-sqlite3");
  if (existsSync(betterSqliteDir)) {
    for (const unused of ["deps", "src", "build", "binding.gyp"]) {
      const target = join(betterSqliteDir, unused);
      if (existsSync(target)) {
        rmSync(target, { recursive: true, force: true });
      }
    }
    const prebuildsDir = join(betterSqliteDir, "prebuilds");
    if (existsSync(prebuildsDir)) {
      const keepSet = new Set(
        process.platform === "linux"
          ? [`linux-${ARCH_TAG}.node`, `linuxmusl-${ARCH_TAG}.node`]
          : [`${process.platform}-${ARCH_TAG}.node`],
      );
      for (const file of readdirSync(prebuildsDir)) {
        if (!keepSet.has(file)) {
          rmSync(join(prebuildsDir, file), { force: true });
        }
      }
    }
  }

  // Strip TypeScript declaration files & sourcemaps not needed at runtime.
  removeMatchingEntries(nodeModulesDir, (name) => {
    return (
      name.endsWith(".d.ts") ||
      name.endsWith(".d.mts") ||
      name.endsWith(".d.cts") ||
      name.endsWith(".map")
    );
  });
}

function buildCompiledSharedIntoNodeModules(nodeModulesDir) {
  const sharedTargetDir = join(nodeModulesDir, "@parallax", "shared");
  rmSync(sharedTargetDir, { recursive: true, force: true });
  mkdirSync(join(sharedTargetDir, "dist"), { recursive: true });

  const sharedOutRel = relative(REPO_ROOT, join(sharedTargetDir, "dist")).replaceAll(
    "\\",
    "/",
  );
  runPnpm([
    "exec",
    "tsc",
    "--target",
    "ES2023",
    "--module",
    "NodeNext",
    "--moduleResolution",
    "NodeNext",
    "--rewriteRelativeImportExtensions",
    "--noEmit",
    "false",
    "--skipLibCheck",
    "--outDir",
    sharedOutRel,
    "packages/shared/src/index.ts",
  ]);

  const srcPkg = JSON.parse(
    readFileSync(join(REPO_ROOT, "packages", "shared", "package.json"), "utf8"),
  );
  const compiledPkg = {
    name: srcPkg.name,
    version: srcPkg.version,
    private: true,
    type: "module",
    exports: {
      ".": "./dist/index.js",
    },
    dependencies: srcPkg.dependencies,
  };
  writeFileSync(
    join(sharedTargetDir, "package.json"),
    `${JSON.stringify(compiledPkg, null, 2)}\n`,
    "utf8",
  );
}

function writeWindowsLaunchers(bundleDir) {
  const bat = [
    "@echo off",
    'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-parallax.ps1" %*',
    "if errorlevel 1 pause",
    "",
  ].join("\r\n");
  writeFileSync(join(bundleDir, "start-parallax.bat"), bat, "ascii");

  // UTF-8 with BOM so Windows PowerShell 5.1 renders Chinese prompts cleanly.
  const ps1Body = [
    "param(",
    "  [int]$Port = 0,",
    '  [string]$HostAddress = "",',
    '  [string]$DataDir = "",',
    "  [switch]$NoBrowser",
    ")",
    "",
    '$ErrorActionPreference = "Stop"',
    "$RootDir = $PSScriptRoot",
    'Set-Location -LiteralPath "$RootDir"',
    "",
    '$NodeExe = Join-Path $RootDir "app\\runtime\\node.exe"',
    '$ServerEntry = Join-Path $RootDir "app\\server\\src\\index.ts"',
    'if (-not (Test-Path -LiteralPath $NodeExe)) { throw "未找到内置 Node 运行时: $NodeExe" }',
    'if (-not (Test-Path -LiteralPath $ServerEntry)) { throw "未找到服务端入口: $ServerEntry" }',
    "",
    'if ($Port -gt 0) { $env:PARALLAX_PORT = [string]$Port }',
    'if (-not [string]::IsNullOrWhiteSpace($HostAddress)) { $env:PARALLAX_HOST = $HostAddress.Trim() }',
    'if (-not [string]::IsNullOrWhiteSpace($DataDir)) { $env:PARALLAX_DATA_DIR = $DataDir.Trim() }',
    "",
    'Write-Host "==> Parallax 正在启动（监听地址由服务端实际绑定结果决定）" -ForegroundColor Cyan',
    'Write-Host "==> 按 Ctrl+C 安全停止服务（数据默认保存在 data\\parallax.db）" -ForegroundColor DarkGray',
    "",
    "$psi = New-Object System.Diagnostics.ProcessStartInfo",
    "$psi.FileName = $NodeExe",
    '$psi.Arguments = "`"$ServerEntry`""',
    "$psi.WorkingDirectory = $RootDir",
    "$psi.UseShellExecute = $false",
    "$psi.RedirectStandardOutput = $true",
    "$psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8",
    "",
    "$proc = New-Object System.Diagnostics.Process",
    "$proc.StartInfo = $psi",
    "$browserOpened = $false",
    "[void]$proc.Start()",
    "try {",
    "  while ($null -ne ($line = $proc.StandardOutput.ReadLine())) {",
    "    Write-Host $line",
    '    if (-not $NoBrowser -and -not $browserOpened -and $line -match "^\\[parallax-server\\] listening on (http://[^\\s]+)") {',
    "      $browserOpened = $true",
    "      $listenUrl = $Matches[1]",
    '      $browserOrigin = $listenUrl -replace "^http://(0\\.0\\.0\\.0|\\[::\\]|::):", "http://127.0.0.1:"',
    '      Start-Process "$browserOrigin/app"',
    "    }",
    "  }",
    "  $proc.WaitForExit()",
    "  $exitCode = $proc.ExitCode",
    "} finally {",
    "  if (-not $proc.HasExited) {",
    "    try { $proc.Kill() } catch {}",
    "  }",
    "  $proc.Dispose()",
    "}",
    "if ($exitCode -ne 0) {",
    "  exit $exitCode",
    "}",
    "",
  ].join("\r\n");
  writeFileSync(join(bundleDir, "start-parallax.ps1"), `\uFEFF${ps1Body}`, "utf8");
}

function writeLinuxLauncher(bundleDir) {
  const sh = [
    "#!/usr/bin/env sh",
    "set -eu",
    'ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
    'cd "$ROOT_DIR"',
    'exec "$ROOT_DIR/app/runtime/node" "$ROOT_DIR/app/server/src/index.ts" "$@"',
    "",
  ].join("\n");
  const shPath = join(bundleDir, "start-parallax.sh");
  writeFileSync(shPath, sh, "utf8");
  chmodSync(shPath, 0o755);
}

function writePortableReadme(bundleDir, version) {
  const isWinBundle = PLATFORM_TAG === "win";
  const startHint = isWinBundle
    ? "1. 双击 start-parallax.bat 启动（自动打开浏览器进入 http://127.0.0.1:3001/app）。\n   也可在 PowerShell 中自定义参数：.\\start-parallax.ps1 -Port 3101 -NoBrowser"
    : "1. 终端执行 ./start-parallax.sh 启动，浏览器访问 http://127.0.0.1:3001/app。";
  const content = [
    `Parallax v${version} 便携版（${PLATFORM_TAG}-${ARCH_TAG}）`,
    "==========================================",
    "",
    "已内置官方 Node.js 22 运行时、前后端生产产物与预编译 SQLite 扩展，无需额外安装 Node 或 pnpm。",
    "",
    "【快速启动】",
    startHint,
    "2. 按 Ctrl+C 即可安全排空后台任务并关闭数据库。",
    "",
    "【自定义配置】",
    "- 复制 .env.example 为 .env 并按需修改（支持 PARALLAX_PORT、PARALLAX_HOST、PARALLAX_DATA_DIR、PARALLAX_OUTBOUND_PROXY）。",
    "",
    "【数据与安全升级】",
    "- 对话、角色卡、世界书与记忆全部保存在本目录的 data/parallax.db（或你指定的 PARALLAX_DATA_DIR）。",
    "- 图片、文档和朗读音频保存在 data/media/。备份时先停止应用，再一并复制数据库与媒体目录。",
    "- 升级新版本时，只需保留 data/ 目录与 .env，替换其余程序文件即可。",
    "",
  ].join(isWinBundle ? "\r\n" : "\n");
  writeFileSync(join(bundleDir, "README.txt"), content, "utf8");
}

function computeDirBytes(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      const st = lstatSync(fullPath);
      if (st.isDirectory()) {
        stack.push(fullPath);
      } else if (st.isFile()) {
        total += st.size;
      }
    }
  }
  return total;
}

function getTarExecutable() {
  if (IS_WIN) {
    // Always invoke Windows built-in bsdtar so Git Bash's GNU tar never shadows it
    // (GNU tar treats `D:\...` drive letters as remote hosts and lacks `-a` zip mode).
    return join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "tar.exe");
  }
  return "tar";
}

function createArchive(bundleDirName, version) {
  const archiveBase = `parallax-v${version}-${PLATFORM_TAG}-${ARCH_TAG}`;
  const archiveName = IS_WIN ? `${archiveBase}.zip` : `${archiveBase}.tar.gz`;
  const archivePath = join(DIST_PORTABLE_DIR, archiveName);
  rmSync(archivePath, { force: true });

  const tarBin = getTarExecutable();
  if (IS_WIN) {
    runChecked(tarBin, ["-a", "-cf", archivePath, "-C", DIST_PORTABLE_DIR, bundleDirName]);
  } else {
    runChecked(tarBin, ["-czf", archivePath, "-C", DIST_PORTABLE_DIR, bundleDirName]);
  }

  const hash = createHash("sha256")
    .update(readFileSync(archivePath))
    .digest("hex");
  writeFileSync(`${archivePath}.sha256`, `${hash}  ${archiveName}\n`, "utf8");

  return { archiveName, archivePath, sha256: hash };
}

function allocateFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate TCP port.")));
        return;
      }
      const { port } = addr;
      srv.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
        } else {
          resolvePort(port);
        }
      });
    });
  });
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exitPromise = new Promise((resolveExit) => {
    child.once("exit", () => resolveExit());
  });
  child.kill("SIGTERM");
  const winner = await Promise.race([
    exitPromise.then(() => "exited"),
    delay(5_000).then(() => "timeout"),
  ]);
  if (winner === "timeout" && child.exitCode === null) {
    child.kill("SIGKILL");
    await exitPromise;
  }
}

async function cleanRoomSmokeTest(archivePath, bundleDirName) {
  const extractRoot = mkdtempSync(join(tmpdir(), "parallax-portable-smoke-"));
  try {
    const tarBin = getTarExecutable();
    if (IS_WIN) {
      runChecked(tarBin, ["-xf", archivePath, "-C", extractRoot]);
    } else {
      runChecked(tarBin, ["-xzf", archivePath, "-C", extractRoot]);
    }

    const extractedBundle = join(extractRoot, bundleDirName);
    const bundledNode = join(
      extractedBundle,
      "app",
      "runtime",
      IS_WIN ? "node.exe" : "node",
    );
    const serverEntry = join(extractedBundle, "app", "server", "src", "index.ts");

    if (!existsSync(bundledNode)) {
      throw new Error(`Extracted archive missing bundled Node binary: ${bundledNode}`);
    }

    const port = await allocateFreePort();
    // Verify both native SQLite bindings (better-sqlite3 + sqlite-vec) load with bundled runtime.
    const nativeCheck = spawnSync(
      bundledNode,
      [
        "--input-type=module",
        "-e",
        "import Database from 'better-sqlite3'; import * as sqliteVec from 'sqlite-vec'; const db = new Database(':memory:'); sqliteVec.load(db); const row = db.prepare('select vec_version() as v').get(); if (!row || !row.v) throw new Error('vec_version empty'); db.close();",
      ],
      {
        cwd: join(extractedBundle, "app", "server"),
        env: IS_WIN
          ? {
              SystemRoot: process.env["SystemRoot"] ?? "C:\\Windows",
              WINDIR: process.env["WINDIR"] ?? "C:\\Windows",
              TEMP: extractRoot,
              TMP: extractRoot,
            }
          : {
              PATH: "/usr/bin:/bin",
              HOME: extractRoot,
              TMPDIR: extractRoot,
            },
        encoding: "utf8",
      },
    );
    if (nativeCheck.status !== 0) {
      throw new Error(
        `Portable native SQLite/sqlite-vec check failed (${String(nativeCheck.status)}):\n${nativeCheck.stdout ?? ""}\n${nativeCheck.stderr ?? ""}`,
      );
    }

    // Write a root .env with inline comments & quoted values to prove server env-loader works end-to-end.
    writeFileSync(
      join(extractedBundle, ".env"),
      `PARALLAX_HOST="127.0.0.1" # loopback\nPARALLAX_PORT=${String(port)} # ephemeral test port\nPARALLAX_DATA_DIR=./data\n`,
      "utf8",
    );

    // Strip PATH to ensure bundled runtime runs without system Node/pnpm.
    const minimalEnv = IS_WIN
      ? {
          SystemRoot: process.env["SystemRoot"] ?? "C:\\Windows",
          WINDIR: process.env["WINDIR"] ?? "C:\\Windows",
          TEMP: extractRoot,
          TMP: extractRoot,
        }
      : {
          PATH: "/usr/bin:/bin",
          HOME: extractRoot,
          TMPDIR: extractRoot,
        };

    const logs = [];
    let exitedEarly = false;
    const child = spawn(bundledNode, [serverEntry], {
      cwd: extractedBundle,
      env: minimalEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (d) => logs.push(d.toString("utf8")));
    child.stderr.on("data", (d) => logs.push(d.toString("utf8")));
    child.once("exit", () => {
      exitedEarly = true;
    });

    const baseUrl = `http://127.0.0.1:${String(port)}`;
    try {
      let health = null;
      let lastPoll = "no response yet";
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        if (exitedEarly) {
          throw new Error(
            `Portable server exited prematurely (code=${String(child.exitCode)}).\n${logs.join("")}`,
          );
        }
        try {
          const res = await fetch(`${baseUrl}/api/healthz`);
          if (res.ok) {
            health = await res.json();
            break;
          }
          lastPoll = `HTTP ${String(res.status)}`;
        } catch (err) {
          lastPoll = err instanceof Error ? err.message : String(err);
        }
        await delay(150);
      }

      if (!health || health.status !== "ok" || health.devMode !== false) {
        throw new Error(
          `Portable /api/healthz check failed: ${JSON.stringify(health)} (${lastPoll})\n${logs.join("")}`,
        );
      }

      const bootRes = await fetch(`${baseUrl}/api/bootstrap`);
      if (bootRes.status !== 200) {
        throw new Error(
          `Portable /api/bootstrap failed with HTTP ${String(bootRes.status)}\n${logs.join("")}`,
        );
      }
      const bootJson = await bootRes.json();
      if (bootJson.devMode !== false || !Array.isArray(bootJson.providers)) {
        throw new Error(
          `Unexpected /api/bootstrap payload: ${JSON.stringify(bootJson)}`,
        );
      }

      const skillsRes = await fetch(`${baseUrl}/api/skills`);
      if (skillsRes.status !== 200) {
        throw new Error(
          `Portable /api/skills failed with HTTP ${String(skillsRes.status)}\n${logs.join("")}`,
        );
      }
      const skillsJson = await skillsRes.json();
      if (
        !Array.isArray(skillsJson.skills) ||
        !skillsJson.skills.some((s) => s && s.id === "builtin:parallax-guide")
      ) {
        throw new Error(
          `Portable bundle missing built-in parallax-guide skill: ${JSON.stringify(skillsJson)}`,
        );
      }

      const appRes = await fetch(`${baseUrl}/app`);
      const csp = appRes.headers.get("content-security-policy") ?? "";
      const html = await appRes.text();
      if (
        appRes.status !== 200 ||
        !csp.includes("default-src 'self'") ||
        !html.includes('<div id="root">')
      ) {
        throw new Error(
          `Portable /app check failed (status=${String(appRes.status)}, csp=${csp})`,
        );
      }

      const sessionRes = await fetch(baseUrl + "/api/sessions", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assistantProfile: "general" }),
      });
      if (sessionRes.status !== 201) throw new Error("Portable session creation failed");
      const { session } = await sessionRes.json();
      const query = "?sessionId=" + encodeURIComponent(session.id);
      const upload = await fetch(baseUrl + "/api/media" + query, {
        method: "POST", headers: { "Content-Type": "image/png" },
        body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWP4z8AARwgWOgcA9TEL9UV+YsgAAAAASUVORK5CYII=", "base64"),
      });
      if (upload.status !== 201) throw new Error("Portable image upload failed: " + upload.status);
      const image = await upload.json();
      const mediaDir = join(extractedBundle, "data", "media");
      const url = baseUrl + "/api/media/" + encodeURIComponent(image.id) + query;
      const preview = await fetch(url);
      if (preview.status !== 200 || (await preview.arrayBuffer()).byteLength !== image.bytes ||
          image.width !== 4 || image.height !== 3 || readdirSync(mediaDir).length !== 1) {
        throw new Error("Portable image read or placement failed");
      }
      if ((await fetch(url, { method: "DELETE" })).status !== 204 || readdirSync(mediaDir).length) {
        throw new Error("Portable image cleanup failed");
      }

      await smokeSpeech(baseUrl);
      if (!existsSync(join(extractedBundle, "data", "parallax.db"))) {
        throw new Error(
          "Expected portable bundle to create data/parallax.db inside bundle root.",
        );
      }
    } finally {
      await stopChild(child);
    }

    if (IS_WIN) {
      const ps1Path = join(extractedBundle, "start-parallax.ps1");
      const psLogs = [];
      const psChild = spawn(
        "powershell",
        [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          ps1Path,
          "-NoBrowser",
        ],
        {
          cwd: extractedBundle,
          env: {
            ...minimalEnv,
            PATH: `${join(process.env["SystemRoot"] ?? "C:\\Windows", "System32")};${join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0")}`,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      psChild.stdout.on("data", (d) => psLogs.push(d.toString("utf8")));
      psChild.stderr.on("data", (d) => psLogs.push(d.toString("utf8")));
      try {
        let psHealthy = false;
        const psDeadline = Date.now() + 20_000;
        while (Date.now() < psDeadline) {
          if (psChild.exitCode !== null) {
            throw new Error(
              `start-parallax.ps1 exited prematurely (code=${String(psChild.exitCode)}).\n${psLogs.join("")}`,
            );
          }
          try {
            const res = await fetch(`${baseUrl}/api/healthz`);
            if (res.ok) {
              psHealthy = true;
              break;
            }
          } catch {
            // Wait for PowerShell launcher to start bundled node.exe.
          }
          await delay(200);
        }
        if (!psHealthy) {
          throw new Error(
            `start-parallax.ps1 did not become healthy on ${baseUrl}.\n${psLogs.join("")}`,
          );
        }
        if (!psLogs.join("").includes(`[parallax-server] listening on http://127.0.0.1:${String(port)}`)) {
          throw new Error(
            `start-parallax.ps1 output missing authoritative listening URL.\n${psLogs.join("")}`,
          );
        }
      } finally {
        if (psChild.pid !== undefined) {
          spawnSync("taskkill", ["/T", "/F", "/PID", String(psChild.pid)], {
            stdio: "ignore",
          });
        }
        await delay(250);
      }
    }
  } finally {
    rmSync(extractRoot, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 120,
    });
  }
}

async function main() {
  const { version, skipSmoke } = parseArgs(process.argv.slice(2));
  const bundleDirName = `parallax-${PLATFORM_TAG}-${ARCH_TAG}`;
  const bundleDir = join(DIST_PORTABLE_DIR, bundleDirName);
  const stageRel = `${DIST_PORTABLE_REL}/.stage-server`;
  const stageDir = join(REPO_ROOT, stageRel);

  if (!existsSync(join(WEB_DIST_DIR, "index.html"))) {
    process.stdout.write("[build:portable] apps/web/dist missing, running pnpm build...\n");
    runPnpm(["build"]);
  }

  mkdirSync(DIST_PORTABLE_DIR, { recursive: true });
  rmSync(bundleDir, { recursive: true, force: true });
  rmSync(stageDir, { recursive: true, force: true });

  process.stdout.write(
    `[build:portable] Staging lockfile-pinned server deps for ${PLATFORM_TAG}-${ARCH_TAG}...\n`,
  );
  const { directProdDeps, reachablePackageIds } = parseLockfileServerGraph();
  stageServerWithFrozenLockfile(stageDir, directProdDeps, reachablePackageIds);

  // Strip server-only dev/test/benchmark/fixture files from staged server directory.
  removeMatchingEntries(
    join(stageDir, "src"),
    (name) => isDevOrEvalFileName(name),
    (dirName) => dirName === "__fixtures__",
  );

  assertZeroSymlinks(stageDir);
  assertNoDevOrEvalFiles(stageDir);

  // Assemble final portable directory layout matching apps/server/src/index.ts paths.
  mkdirSync(join(bundleDir, "app", "runtime"), { recursive: true });
  mkdirSync(join(bundleDir, "app", "web"), { recursive: true });
  mkdirSync(join(bundleDir, "data"), { recursive: true });

  cpSync(stageDir, join(bundleDir, "app", "server"), { recursive: true });
  cpSync(WEB_DIST_DIR, join(bundleDir, "app", "web", "dist"), { recursive: true });

  const runtimeDest = join(
    bundleDir,
    "app",
    "runtime",
    IS_WIN ? "node.exe" : "node",
  );
  copyFileSync(process.execPath, runtimeDest);
  if (!IS_WIN) {
    chmodSync(runtimeDest, 0o755);
  }

  copyFileSync(join(REPO_ROOT, ".env.example"), join(bundleDir, ".env.example"));
  copyFileSync(join(REPO_ROOT, "LICENSE"), join(bundleDir, "LICENSE"));
  writePortableReadme(bundleDir, version);
  if (IS_WIN) {
    writeWindowsLaunchers(bundleDir);
  } else {
    writeLinuxLauncher(bundleDir);
  }

  rmSync(stageDir, { recursive: true, force: true });

  const rawMb = (computeDirBytes(bundleDir) / (1024 * 1024)).toFixed(1);
  process.stdout.write(
    `[build:portable] Staged ${bundleDirName} (${rawMb} MB uncompressed). Archiving...\n`,
  );

  const { archiveName, archivePath, sha256 } = createArchive(bundleDirName, version);
  const archiveMb = (statSync(archivePath).size / (1024 * 1024)).toFixed(1);
  process.stdout.write(
    `[build:portable] Archive ready: ${archiveName} (${archiveMb} MB, sha256=${sha256.slice(0, 16)}...)\n`,
  );

  if (!skipSmoke) {
    process.stdout.write(
      "[build:portable] Running clean-room archive extraction smoke test...\n",
    );
    await cleanRoomSmokeTest(archivePath, bundleDirName);
    process.stdout.write(
      "[build:portable] Clean-room smoke test PASSED (.env + /api/healthz + /api/bootstrap + /app CSP + data/parallax.db + image upload/read/cleanup + speech synthesis/cache).\n",
    );
  }
}

main().finally(() => {
  if (verifyOnly) rmSync(DIST_PORTABLE_DIR, { recursive: true, force: true, maxRetries: 5 });
}).catch((err) => {
  process.stderr.write(
    `${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
