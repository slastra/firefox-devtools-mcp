/**
 * Attribute collection utilities (runs in browser context)
 */

import type { AriaAttributes, ComputedProperties } from '../types.js';
import { isFocusable, isInteractive } from './elementCollector.js';

/**
 * Max text length
 */
const MAX_TEXT_LENGTH = 100;

/**
 * Get element name/label
 * Checks aria-labelledby, aria-label, associated labels, placeholder, title, alt
 */
export function getElementName(el: Element): string | undefined {
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    const root = el.getRootNode() as Document | ShadowRoot;
    const text = labelledBy
      .split(/\s+/)
      .map((id) => (id ? (root.getElementById?.(id) ?? document.getElementById(id)) : null))
      .map((ref) => (ref ? normalize(ref.textContent || '') : ''))
      .filter((part) => part)
      .join(' ');
    if (text) {
      return text.substring(0, MAX_TEXT_LENGTH);
    }
  }

  // aria-label
  if (el.hasAttribute('aria-label')) {
    return el.getAttribute('aria-label') || undefined;
  }

  // Labels by for= or by wrapping the control
  const labels = (el as HTMLInputElement).labels;
  if (labels && labels.length > 0) {
    const text = Array.from(labels)
      .map(labelText)
      .filter((part) => part)
      .join(' ');
    if (text) {
      return text.substring(0, MAX_TEXT_LENGTH);
    }
  }

  // placeholder
  if (el.hasAttribute('placeholder')) {
    return el.getAttribute('placeholder') || undefined;
  }

  // title
  if (el.hasAttribute('title')) {
    return el.getAttribute('title') || undefined;
  }

  // alt for images
  if (el.hasAttribute('alt')) {
    return el.getAttribute('alt') || undefined;
  }

  // text content for buttons/links/headings
  const tag = el.tagName.toLowerCase();
  if (['button', 'a', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].indexOf(tag) !== -1) {
    return getTextContent(el);
  }

  return undefined;
}

// A label's own words: a label that wraps its control would otherwise also read out the control's
// content, such as every option of a select.
function labelText(label: HTMLLabelElement): string {
  let text = '';
  const collect = (node: Node): void => {
    for (let i = 0; i < node.childNodes.length; i++) {
      const child = node.childNodes[i];
      if (child?.nodeType === Node.TEXT_NODE) {
        text += child.textContent || '';
      } else if (child instanceof Element) {
        if (child.matches('input, select, textarea')) {
          text += ' ';
        } else {
          collect(child);
        }
      }
    }
  };
  collect(label);
  return normalize(text);
}

function normalize(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * Get direct text content (not from deep children)
 */
export function getTextContent(el: Element): string | undefined {
  let text = '';
  for (let i = 0; i < el.childNodes.length; i++) {
    const node = el.childNodes[i];
    if (node?.nodeType === Node.TEXT_NODE) {
      text += node.textContent || '';
    }
  }
  const trimmed = text.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.substring(0, MAX_TEXT_LENGTH);
}

export interface FormState {
  value?: string | undefined;
  type?: string;
  checked?: boolean;
  disabled?: boolean;
  readonly?: boolean;
}

/**
 * Get the state of a form control: its value as the page shows it, its input type when that is
 * not plain text, checked for checkboxes and radios, and disabled
 */
export function getFormState(el: Element): FormState {
  if (el instanceof HTMLInputElement) {
    const type = (el.type || 'text').toLowerCase();
    const toggle = type === 'checkbox' || type === 'radio';
    let value: string | undefined = el.value || undefined;
    if (type === 'password' && value) {
      // The model has no use for a typed password, and the page owner did not mean to share it.
      value = '*'.repeat(Math.min(value.length, 8));
    } else if (toggle && !el.hasAttribute('value')) {
      // An unset value reads "on", which says nothing.
      value = undefined;
    }
    return {
      value,
      ...(type !== 'text' && { type }),
      ...(toggle && { checked: el.checked }),
      disabled: isDisabled(el),
      readonly: el.readOnly,
    };
  }
  if (el instanceof HTMLSelectElement) {
    const selected = Array.from(el.selectedOptions)
      .map((option) => normalize(option.label || option.text))
      .join(', ');
    return { value: selected || undefined, disabled: isDisabled(el) };
  }
  if (el instanceof HTMLTextAreaElement) {
    return { value: el.value || undefined, disabled: isDisabled(el), readonly: el.readOnly };
  }
  if (el instanceof HTMLButtonElement) {
    return { value: el.value || undefined, disabled: isDisabled(el) };
  }
  const value = (el as HTMLElement & { value?: unknown }).value;
  return { value: typeof value === 'string' && value ? value : undefined };
}

// Disabled directly or through a disabled fieldset.
export function isDisabled(el: Element): boolean {
  try {
    return el.matches(':disabled');
  } catch {
    return (el as HTMLInputElement).disabled === true;
  }
}

/**
 * Get ARIA attributes
 */
export function getAriaAttributes(el: Element): AriaAttributes | undefined {
  const aria: AriaAttributes = {};
  let hasAny = false;

  // Boolean states
  const booleanAttrs: Array<'disabled' | 'hidden' | 'selected' | 'expanded'> = [
    'disabled',
    'hidden',
    'selected',
    'expanded',
  ];
  for (const attr of booleanAttrs) {
    const value = el.getAttribute(`aria-${attr}`);
    if (value !== null) {
      aria[attr] = value === 'true';
      hasAny = true;
    }
  }

  // Mixed states (true/false/mixed)
  const mixedAttrs: Array<'checked' | 'pressed'> = ['checked', 'pressed'];
  for (const attr of mixedAttrs) {
    const value = el.getAttribute(`aria-${attr}`);
    if (value !== null) {
      if (value === 'mixed') {
        aria[attr] = 'mixed';
      } else {
        aria[attr] = value === 'true';
      }
      hasAny = true;
    }
  }

  // String properties
  const stringAttrs: Array<
    'autocomplete' | 'haspopup' | 'invalid' | 'label' | 'labelledby' | 'describedby' | 'controls'
  > = ['autocomplete', 'haspopup', 'invalid', 'label', 'labelledby', 'describedby', 'controls'];
  for (const attr of stringAttrs) {
    const value = el.getAttribute(`aria-${attr}`);
    if (value) {
      if (attr === 'haspopup' || attr === 'invalid') {
        aria[attr] = value as boolean | string;
      } else {
        aria[attr] = value;
      }
      hasAny = true;
    }
  }

  // Numeric properties
  const levelValue = el.getAttribute('aria-level');
  if (levelValue) {
    const level = parseInt(levelValue, 10);
    if (!isNaN(level)) {
      aria.level = level;
      hasAny = true;
    }
  }

  return hasAny ? aria : undefined;
}

/**
 * Get computed accessibility properties
 */
export function getComputedProperties(el: Element): ComputedProperties {
  const computed: ComputedProperties = {};

  // Visible
  try {
    const style = window.getComputedStyle(el);
    // Parse opacity as number to handle '0', '0.0', '0.00', etc.
    const opacity = parseFloat(style.opacity);
    computed.visible =
      style.display !== 'none' && style.visibility !== 'hidden' && opacity !== 0 && !isNaN(opacity);
  } catch {
    computed.visible = false;
  }

  // Accessible (not aria-hidden and visible)
  computed.accessible = computed.visible && !el.getAttribute('aria-hidden');

  // Focusable
  computed.focusable = isFocusable(el);

  // Interactive
  computed.interactive = isInteractive(el);

  return computed;
}
