/**
 * Snapshot types and interfaces
 */

/**
 * ARIA attributes
 */
export interface AriaAttributes {
  disabled?: boolean;
  hidden?: boolean;
  selected?: boolean;
  checked?: boolean | 'mixed';
  pressed?: boolean | 'mixed';
  expanded?: boolean;
  autocomplete?: string;
  haspopup?: boolean | string;
  invalid?: boolean | string;
  label?: string;
  labelledby?: string;
  describedby?: string;
  controls?: string;
  level?: number;
}

/**
 * Computed accessibility properties
 */
export interface ComputedProperties {
  focusable?: boolean;
  interactive?: boolean;
  visible?: boolean;
  accessible?: boolean;
}

/**
 * Snapshot node structure
 */
export interface SnapshotNode {
  uid: string;
  tag: string;
  id?: string;
  role?: string;
  name?: string;
  /** Input type, left out for text inputs */
  type?: string;
  /** Checked state of a checkbox or radio button */
  checked?: boolean;
  value?: string;
  disabled?: boolean;
  readonly?: boolean;
  href?: string;
  src?: string;
  text?: string;
  isIframe?: boolean;
  frameSrc?: string;
  crossOrigin?: boolean;
  aria?: AriaAttributes;
  computed?: ComputedProperties;
  children: SnapshotNode[];
}

/**
 * Snapshot JSON structure
 */
export interface SnapshotJson {
  root: SnapshotNode;
  timestamp: number;
  truncated?: boolean;
}

/**
 * Snapshot result
 */
export interface Snapshot {
  text: string;
  json: SnapshotJson;
}

/**
 * Query for the element finder
 */
export interface FindQuery {
  /** Case-insensitive substring of the element text or accessible name */
  text?: string;
  /** Require the whole text or name to equal `text` */
  exact?: boolean;
  /** ARIA role, explicit or implicit */
  role?: string;
  /** CSS selector restricting the candidates; every element it selects is considered */
  selector?: string;
  /** Skip hidden and zero-size elements (default: true) */
  visibleOnly?: boolean;
  /** Max matches to return */
  limit?: number;
}

/**
 * One element matched by the finder, registered under `uid`
 */
export interface FindMatch {
  uid: string;
  tag: string;
  role?: string;
  name?: string;
  /** The name attribute of a form control */
  field?: string;
  /** Input type, when it is not plain text */
  type?: string;
  href?: string;
  value?: string;
  /** Present for checkbox, radio, and switch roles, and for a label whose control is one */
  checked?: boolean;
  disabled?: boolean;
  readonly?: boolean;
  visible: boolean;
  inViewport: boolean;
}

/**
 * Result from the injected finder
 */
export interface FindResult {
  matches: FindMatch[];
  /** Matches before `limit` was applied */
  total: number;
  nextElementId: number;
  error?: string;
}

/**
 * Result from injected script
 */
export interface InjectedScriptResult {
  tree: SnapshotNode | null;
  nodeCount: number;
  nextElementId: number;
  error?: string;
  truncated?: boolean;
  selectorError?: string;
  debugLog?: Array<{ el: string; relevant: boolean; depth: number }>;
}
