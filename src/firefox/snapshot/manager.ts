/**
 * Snapshot Manager
 * Handles snapshot creation using bundled injected script
 */

import { BrowsingContext } from 'webdriver-bidi-protocol';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BiDiFacade } from '../bidi.js';
import { nativeToLocalValue } from '../../utils/local-value.js';
import { logDebug } from '../../utils/logger.js';
import type {
  Snapshot,
  SnapshotJson,
  InjectedScriptResult,
  FindQuery,
  FindResult,
} from './types.js';
import { formatSnapshotTree } from './formatter.js';
import { UidResolver, type ResolvedElement } from './resolver.js';

export const SNAPSHOT_MANAGER_SANDBOX = 'snapshot-manager';

/**
 * Options for snapshot creation
 */
export interface SnapshotOptions {
  includeAll?: boolean;
  selector?: string;
}

/**
 * Snapshot Manager
 * Uses bundled injected script for snapshot creation
 */
export class SnapshotManager {
  private resolver: UidResolver;
  private injectedScript: string | null = null;
  /** Counter handed to the injected script so UIDs stay unique across snapshots */
  private nextElementId = 0;

  constructor(private bidi: BiDiFacade) {
    this.resolver = new UidResolver(bidi);
  }

  /**
   * Lazy load bundled injected script
   */
  private getInjectedScript(): string {
    if (this.injectedScript) {
      return this.injectedScript;
    }

    try {
      // Get the directory where this compiled file lives (dist/)
      const currentFileUrl = import.meta.url;
      const currentFilePath = fileURLToPath(currentFileUrl);
      const currentDir = dirname(currentFilePath);

      // Try multiple potential locations
      const possiblePaths = [
        // Production: relative to bundled dist/index.js (same directory)
        resolve(currentDir, 'snapshot.injected.global.js'),
        // Development: relative to current working directory
        resolve(process.cwd(), 'dist/snapshot.injected.global.js'),
        // npx: package is in node_modules, try to find it relative to the binary
        resolve(currentDir, '../snapshot.injected.global.js'),
      ];

      const attemptedPaths: string[] = [];

      for (const path of possiblePaths) {
        attemptedPaths.push(path);
        try {
          this.injectedScript = readFileSync(path, 'utf-8');
          const sizeKB = (this.injectedScript.length / 1024).toFixed(1);
          logDebug(`✓ Loaded snapshot bundle: ${path.split('/').pop()} (${sizeKB} KB)`);
          return this.injectedScript;
        } catch {
          // Try next path
        }
      }

      throw new Error(
        `Bundle not found in any expected location. Tried paths:\n${attemptedPaths.map((p) => `  - ${p}`).join('\n')}`
      );
    } catch (error: any) {
      throw new Error(
        `Failed to load bundled snapshot script: ${error.message}. ` +
          'Make sure you have run "npm run build" to generate the bundle.'
      );
    }
  }

  /**
   * Take a snapshot of the current page
   * Returns text and JSON, no DOM mutations
   */
  async takeSnapshot(
    context: BrowsingContext.BrowsingContext,
    options?: SnapshotOptions
  ): Promise<Snapshot> {
    if (options?.selector || options?.includeAll) {
      const optionsOutput: string[] = [];
      if (options.selector) {
        optionsOutput.push(`selector: ${options.selector}`);
      }
      if (options.includeAll) {
        optionsOutput.push('include all');
      }
      logDebug(`Taking snapshot (${optionsOutput.join(', ')})...`);
    } else {
      logDebug('Taking snapshot...');
    }

    // Execute bundled injected script
    const result = await this.executeInjectedScript(context, this.nextElementId, options);

    this.advanceElementId(result?.nextElementId);

    logDebug(
      `Snapshot executeScript result: hasResult=${!!result}, hasTree=${!!result?.tree}, truncated=${result?.truncated || false}`
    );

    // Debug: log isRelevant results
    if (result?.debugLog && Array.isArray(result.debugLog)) {
      logDebug(`isRelevant debug log (${result.debugLog.length} elements checked):`);
      result.debugLog.slice(0, 20).forEach((log: any) => {
        logDebug(`  ${log.relevant ? '✓' : '✗'} ${log.el} (depth ${log.depth})`);
      });
      if (result.debugLog.length > 20) {
        logDebug(`  ... and ${result.debugLog.length - 20} more`);
      }
    }

    // Handle selector error
    if (result?.selectorError) {
      logDebug(`Snapshot generation failed: ${result.selectorError}`);
      throw new Error(result.selectorError);
    }

    if (!result?.tree) {
      const errorMsg = 'Unknown error';
      logDebug(`Snapshot generation failed: ${errorMsg}`);
      throw new Error(`Failed to generate snapshot: ${errorMsg}`);
    }

    // Create snapshot object
    const snapshotJson: SnapshotJson = {
      root: result.tree,
      timestamp: Date.now(),
      truncated: result.truncated || false,
    };

    const snapshot: Snapshot = {
      text: formatSnapshotTree(result.tree),
      json: snapshotJson,
    };

    logDebug(
      `Snapshot created: ${result.nodeCount} elements with UIDs${result.truncated ? ' (truncated)' : ''}`
    );

    return snapshot;
  }

  /**
   * Find elements by text, role, or selector and register them under UIDs
   */
  async findElements(
    context: BrowsingContext.BrowsingContext,
    query: FindQuery
  ): Promise<FindResult> {
    const result = await this.runInjected<FindResult>(
      context,
      '__findElements',
      this.nextElementId,
      query
    );

    this.advanceElementId(result?.nextElementId);
    if (result?.error) {
      throw new Error(result.error);
    }
    if (!result?.matches) {
      throw new Error('Failed to find elements: no result from page');
    }

    logDebug(`find_elements: ${result.matches.length} of ${result.total} matches returned`);
    return result;
  }

  /**
   * Resolve UID to a CSS selector generated on demand
   */
  async resolveUidToSelector(
    context: BrowsingContext.BrowsingContext,
    uid: string
  ): Promise<string> {
    return await this.resolver.resolveUidToSelector(context, uid);
  }

  /**
   * Resolve UID to its element and the browsing context of the frame that holds it
   */
  async resolveUidToContextElement(
    context: BrowsingContext.BrowsingContext,
    uid: string
  ): Promise<ResolvedElement> {
    return await this.resolver.resolveUidToContextElement(context, uid);
  }

  /**
   * Overlapping calls can report back out of order
   */
  private advanceElementId(nextElementId: unknown): void {
    if (typeof nextElementId === 'number') {
      this.nextElementId = Math.max(this.nextElementId, nextElementId);
    }
  }

  /**
   * Clear snapshot UIDs
   */
  async clear(context: BrowsingContext.BrowsingContext): Promise<void> {
    await this.resolver.clear(context);
  }

  /**
   * Execute bundled injected snapshot script
   */
  private async executeInjectedScript(
    context: BrowsingContext.BrowsingContext,
    nextElementId: number,
    options?: SnapshotOptions
  ): Promise<InjectedScriptResult> {
    return await this.runInjected<InjectedScriptResult>(
      context,
      '__createSnapshot',
      nextElementId,
      options || {}
    );
  }

  /**
   * Call one of the bundle's window-level entry points, injecting the bundle on first use.
   * The `__findElements` check covers pages that received the bundle before it existed.
   */
  private async runInjected<T>(
    context: BrowsingContext.BrowsingContext,
    entryPoint: string,
    ...args: unknown[]
  ): Promise<T> {
    const scriptSource = this.getInjectedScript();

    // The result crosses as one JSON string: BiDi's own serialization of a large nested
    // object costs about five times the walk itself (350 ms against 70 ms for a 3000-node page).
    const json = await this.bidi.callFunction<string>(
      context,
      `
      (entryPoint, ...args) => {
        if (typeof window.__createSnapshot === 'undefined' || typeof window.__findElements === 'undefined') {
          ${scriptSource}
          if (typeof __SnapshotInjected !== 'undefined' && __SnapshotInjected.createSnapshot) {
            window.__createSnapshot = __SnapshotInjected.createSnapshot;
            window.__findElements = __SnapshotInjected.findElements;
            window.__resolveUid = __SnapshotInjected.resolveUid;
            window.__uidToSelector = __SnapshotInjected.uidToSelector;
            window.__clearUidRegistry = __SnapshotInjected.clearUidRegistry;
          }
        }
        const result = window[entryPoint](...args);
        // Prototype.js and its kin define Array.prototype.toJSON, which double-encodes arrays.
        const toJSON = Array.prototype.toJSON;
        if (toJSON) delete Array.prototype.toJSON;
        try {
          return JSON.stringify(result);
        } finally {
          if (toJSON) Array.prototype.toJSON = toJSON;
        }
      }
      `,
      [entryPoint, ...args].map((a) => nativeToLocalValue(a)),
      SNAPSHOT_MANAGER_SANDBOX
    );
    return (typeof json === 'string' ? JSON.parse(json) : json) as T;
  }
}
