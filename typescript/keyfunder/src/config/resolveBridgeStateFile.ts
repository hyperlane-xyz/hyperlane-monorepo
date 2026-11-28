import fs from 'fs';
import path from 'path';

import { assert } from '@hyperlane-xyz/utils';

import type { KeyFunderConfig } from '../config/types.js';

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === code
  );
}

/**
 * Resolves a candidate state-file path to its canonical filesystem target:
 * - Preserves raw path segments prior to `realpathSync` so `symlink/..` escapes
 *   are evaluated by the OS rather than erased lexically by `path.resolve`.
 * - Walks existing ancestor directories with `lstatSync` + `realpathSync` so
 *   non-existent nested subdirectories inside symlinked parents still resolve
 *   against the real target directory, while rejecting `..` traversal across
 *   non-existent directories.
 * - Rejects symbolic links or directories at the final state-file target via
 *   `lstatSync`.
 */
function canonicalizeStateFileTarget(params: {
  rawPath: string;
  sourceLabel: string;
  requireExistingParent: boolean;
}): string {
  const { rawPath, sourceLabel, requireExistingParent } = params;
  const trimmed = rawPath.trim();
  assert(trimmed.length > 0, `${sourceLabel} must not be empty when set`);
  assert(
    !trimmed.endsWith('/') && !trimmed.endsWith(path.sep),
    `${sourceLabel} ("${trimmed}") must reference a file, not a directory`,
  );

  // Anchor relative paths to cwd WITHOUT collapsing `..` lexically yet so any
  // symlink segment preceding `..` is traversed against the real filesystem.
  const anchoredRaw = path.isAbsolute(trimmed)
    ? trimmed
    : `${process.cwd()}${path.sep}${trimmed}`;
  const normalizedSeparators = anchoredRaw.replace(/\\/g, '/');
  const lastSlash = normalizedSeparators.lastIndexOf('/');
  const rawParent =
    lastSlash <= 0 ? '/' : normalizedSeparators.slice(0, lastSlash);
  const fileName = normalizedSeparators.slice(lastSlash + 1);

  assert(
    fileName.length > 0 && fileName !== '.' && fileName !== '..',
    `${sourceLabel} ("${trimmed}") must specify a valid file name`,
  );

  let resolvedParent: string;
  try {
    resolvedParent = fs.realpathSync.native(rawParent);
    const parentStat = fs.statSync(resolvedParent);
    assert(
      parentStat.isDirectory(),
      `Parent path of ${sourceLabel} ("${trimmed}") is not a directory`,
    );
  } catch (error) {
    if (!isErrnoCode(error, 'ENOENT') || requireExistingParent) {
      throw new Error(
        `Cannot resolve parent directory for ${sourceLabel} ("${trimmed}"): ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

    // Parent directory does not fully exist yet: walk segments from `/` so any
    // symlinked existing ancestor is resolved to its real target and any `..`
    // after a missing segment is rejected.
    const rawSegments = rawParent.split('/');
    let current = '/';
    let idx = 0;
    while (idx < rawSegments.length) {
      const seg = rawSegments[idx];
      idx += 1;
      if (seg === '' || seg === '.') {
        continue;
      }
      const nextCandidate = path.posix.join(current, seg);
      try {
        current = fs.realpathSync.native(nextCandidate);
        const st = fs.statSync(current);
        assert(
          st.isDirectory(),
          `Ancestor "${nextCandidate}" of ${sourceLabel} ("${trimmed}") is not a directory`,
        );
      } catch (segErr) {
        if (!isErrnoCode(segErr, 'ENOENT')) {
          throw new Error(
            `Cannot resolve ancestor "${nextCandidate}" for ${sourceLabel} ("${trimmed}"): ${segErr instanceof Error ? segErr.message : String(segErr)}`,
            { cause: segErr },
          );
        }
        assert(
          seg !== '..',
          `Cannot traverse ".." across non-existent directory in ${sourceLabel} ("${trimmed}")`,
        );
        const remaining = [seg];
        while (idx < rawSegments.length) {
          const tailSeg = rawSegments[idx];
          idx += 1;
          if (tailSeg === '' || tailSeg === '.') {
            continue;
          }
          assert(
            tailSeg !== '..',
            `Cannot traverse ".." across non-existent directory in ${sourceLabel} ("${trimmed}")`,
          );
          remaining.push(tailSeg);
        }
        current = path.join(current, ...remaining);
        break;
      }
    }
    resolvedParent = current;
  }

  const candidateFile = path.join(resolvedParent, fileName);
  try {
    const targetStat = fs.lstatSync(candidateFile);
    assert(
      !targetStat.isSymbolicLink(),
      `Bridge state file ${sourceLabel} ("${trimmed}") must not be a symbolic link`,
    );
    assert(
      !targetStat.isDirectory(),
      `Bridge state file ${sourceLabel} ("${trimmed}") must not be a directory`,
    );
  } catch (error) {
    if (!isErrnoCode(error, 'ENOENT')) {
      throw error;
    }
  }

  return candidateFile;
}

function assertWithinExpectedDirectory(
  resolvedFilePath: string,
  expectedParentDir: string,
  rawLabel: string,
): void {
  let realExpectedDir: string;
  try {
    const dirStat = fs.lstatSync(expectedParentDir);
    assert(
      !dirStat.isSymbolicLink() || fs.statSync(expectedParentDir).isDirectory(),
      `Expected state mount directory "${expectedParentDir}" is not a valid directory`,
    );
    realExpectedDir = fs.realpathSync.native(expectedParentDir);
  } catch (error) {
    throw new Error(
      `Cannot resolve expected state mount directory "${expectedParentDir}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const rel = path.relative(realExpectedDir, resolvedFilePath);
  assert(
    rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel),
    `Bridge state file ${rawLabel} resolves to "${resolvedFilePath}", escaping expected directory "${realExpectedDir}"`,
  );
}

/**
 * Resolves the bridge state journal file path, rejecting an explicitly empty
 * KEYFUNDER_BRIDGE_STATE_FILE env var, resolving real parent directories and
 * rejecting symlink escapes or conflicting env vs YAML state paths so container
 * volume mounts stay authoritative, and ensuring read-only ConfigMap mounts
 * (such as /config in Kubernetes) fail fast when bridges are configured without
 * a writable state volume.
 */
export function resolveBridgeStateFilePath(params: {
  config: KeyFunderConfig;
  configFile: string;
  envBridgeStateFile?: string;
  expectedStateDir?: string;
}): string {
  const { config, configFile, envBridgeStateFile, expectedStateDir } = params;

  if (envBridgeStateFile !== undefined) {
    const trimmed = envBridgeStateFile.trim();
    assert(
      trimmed.length > 0,
      'KEYFUNDER_BRIDGE_STATE_FILE environment variable must not be empty when set',
    );

    const hasYamlOverride = config.bridgeStateFile !== undefined;
    const resolvedEnvPath = canonicalizeStateFileTarget({
      rawPath: trimmed,
      sourceLabel: 'KEYFUNDER_BRIDGE_STATE_FILE',
      requireExistingParent: hasYamlOverride,
    });

    if (config.bridgeStateFile !== undefined) {
      const resolvedConfigPath = canonicalizeStateFileTarget({
        rawPath: config.bridgeStateFile,
        sourceLabel: 'config.bridgeStateFile',
        requireExistingParent: true,
      });
      assert(
        resolvedConfigPath === resolvedEnvPath,
        `Conflicting bridge state file configuration: KEYFUNDER_BRIDGE_STATE_FILE ("${trimmed}" -> "${resolvedEnvPath}") does not match config.bridgeStateFile ("${config.bridgeStateFile}" -> "${resolvedConfigPath}")`,
      );
    }

    if (expectedStateDir !== undefined) {
      assertWithinExpectedDirectory(
        resolvedEnvPath,
        expectedStateDir,
        `KEYFUNDER_BRIDGE_STATE_FILE ("${trimmed}")`,
      );
    }

    return resolvedEnvPath;
  }

  if (config.bridgeStateFile !== undefined) {
    const resolvedConfigPath = canonicalizeStateFileTarget({
      rawPath: config.bridgeStateFile,
      sourceLabel: 'config.bridgeStateFile',
      requireExistingParent: false,
    });
    if (expectedStateDir !== undefined) {
      assertWithinExpectedDirectory(
        resolvedConfigPath,
        expectedStateDir,
        `config.bridgeStateFile ("${config.bridgeStateFile}")`,
      );
    }
    return resolvedConfigPath;
  }

  const defaultCandidate = canonicalizeStateFileTarget({
    rawPath: path.join(
      path.dirname(path.resolve(configFile)),
      '.keyfunder-bridge-state.json',
    ),
    sourceLabel: 'default bridgeStateFile',
    requireExistingParent: false,
  });
  const defaultDir = path.dirname(defaultCandidate);
  const hasActiveBridge = Object.entries(config.chains).some(
    ([chain, cfg]) =>
      !(config.chainsToSkip ?? []).includes(chain) && cfg.bridge !== undefined,
  );
  if (hasActiveBridge && fs.existsSync(defaultDir)) {
    try {
      fs.accessSync(defaultDir, fs.constants.W_OK);
    } catch {
      throw new Error(
        `Config directory "${defaultDir}" is not writable; set KEYFUNDER_BRIDGE_STATE_FILE or bridgeStateFile to a writable persistent volume path`,
      );
    }
  }
  if (expectedStateDir !== undefined) {
    assertWithinExpectedDirectory(
      defaultCandidate,
      expectedStateDir,
      `default bridgeStateFile ("${defaultCandidate}")`,
    );
  }

  return defaultCandidate;
}
