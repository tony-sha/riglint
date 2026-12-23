import * as fs from 'node:fs';
import * as os from 'node:os';
import type { RigInventory } from '../types/inventory.js';
import type { AuditOptions, RedactOptions } from '../types/options.js';
import type { RigLintReport } from '../types/report.js';
import { TraceInputError } from '../types/runtime.js';
import { auditInventory } from '../analyze/index.js';
import { scanRig } from '../discover/scanner.js';
import { computeBaselineFingerprint, filterInventory } from '../trace/fingerprint.js';
import { TOKEN_ESTIMATOR_VERSION } from '../utils/tokens.js';
import { AdapterError } from './errors.js';

export interface AdapterContext {
  projectRoot: string;
  fullInventory: RigInventory;
  baselineInventory: RigInventory;
  baseline: RigLintReport;
  baselineFingerprint: string;
  tokenEstimatorVersion: string;
  redactOptions: RedactOptions;
}

export interface CreateAdapterContextOptions {
  projectDir: string;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  projectOnly?: boolean;
  globalOnly?: boolean;
  auditOptions?: AuditOptions;
}

export function getLocalRedactOptions(inventory: RigInventory): RedactOptions {
  const homeDirs: string[] = [];
  if (inventory.homeDir) homeDirs.push(inventory.homeDir);
  try {
    const osHome = os.homedir();
    if (osHome && !homeDirs.includes(osHome)) homeDirs.push(osHome);
  } catch {
    // ignore
  }
  let username: string | undefined;
  try {
    const info = os.userInfo();
    if (info.username) username = info.username;
  } catch {
    username = undefined;
  }
  return { homeDirs, username };
}

export function createAdapterContext(options: CreateAdapterContextOptions): AdapterContext {
  if (options.projectOnly === true && options.globalOnly === true) {
    throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
  }
  const projectDir = options.projectDir;
  if (typeof projectDir !== 'string' || projectDir.trim() === '' || projectDir.includes('\0')) {
    throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
  }
  try {
    const real = fs.realpathSync(projectDir);
    const st = fs.statSync(real);
    if (!st.isDirectory()) throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
  } catch (err) {
    if (err instanceof AdapterError) throw err;
    throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
  }

  let fullInventory: RigInventory;
  try {
    fullInventory = scanRig({
      projectRoot: projectDir,
      includeProject: true,
      includeGlobal: true,
      env: options.env,
      homeDir: options.homeDir,
    });
  } catch {
    throw new AdapterError('ADAPTER_SCAN_FAILED');
  }

  let baselineInventory: RigInventory;
  try {
    baselineInventory = filterInventory(fullInventory, {
      projectOnly: options.projectOnly,
      globalOnly: options.globalOnly,
    });
  } catch (err) {
    if (err instanceof TraceInputError && err.code === 'TRACE_INVALID_ARGUMENT') {
      throw new AdapterError('ADAPTER_INVALID_ARGUMENT');
    }
    throw new AdapterError('ADAPTER_SCAN_FAILED');
  }

  let baseline: RigLintReport;
  try {
    baseline = auditInventory(baselineInventory, {
      generatedAt: null,
      ...(options.auditOptions ?? {}),
    });
  } catch {
    throw new AdapterError('ADAPTER_SCAN_FAILED');
  }

  let baselineFingerprint: string;
  try {
    baselineFingerprint = computeBaselineFingerprint(fullInventory);
  } catch {
    throw new AdapterError('ADAPTER_SCAN_FAILED');
  }

  return {
    projectRoot: fullInventory.projectRoot ?? projectDir,
    fullInventory,
    baselineInventory,
    baseline,
    baselineFingerprint,
    tokenEstimatorVersion: TOKEN_ESTIMATOR_VERSION,
    redactOptions: getLocalRedactOptions(fullInventory),
  };
}
