/**
 * Unit tests for input tools
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  clickByUidTool,
  setCheckedByUidTool,
  scrollTool,
  hoverByUidTool,
  fillByUidTool,
  dragByUidToUidTool,
  fillFormByUidTool,
  uploadFileByUidTool,
  pressKeyTool,
  typeTextTool,
} from '../../../src/tools/input.js';

function textOf(result: { content: unknown[] }): string {
  return (result.content[0] as { type: 'text'; text: string }).text;
}

describe('Input Tools', () => {
  describe('Tool Definitions', () => {
    it('should have correct tool names', () => {
      expect(clickByUidTool.name).toBe('click_by_uid');
      expect(hoverByUidTool.name).toBe('hover_by_uid');
      expect(fillByUidTool.name).toBe('fill_by_uid');
      expect(dragByUidToUidTool.name).toBe('drag_by_uid_to_uid');
      expect(fillFormByUidTool.name).toBe('fill_form_by_uid');
      expect(uploadFileByUidTool.name).toBe('upload_file_by_uid');
      expect(pressKeyTool.name).toBe('press_key');
      expect(typeTextTool.name).toBe('type_text');
    });

    it('should have valid descriptions', () => {
      expect(clickByUidTool.description).toContain('Click');
      expect(hoverByUidTool.description).toContain('Hover');
      expect(fillByUidTool.description).toContain('Fill');
      expect(dragByUidToUidTool.description).toContain('drag');
      expect(fillFormByUidTool.description).toContain('form');
      expect(uploadFileByUidTool.description).toContain('Upload');
      expect(pressKeyTool.description).toContain('Press');
      expect(typeTextTool.description).toContain('Type');
    });

    it('should steer press_key away from entering text', () => {
      expect(pressKeyTool.description).toMatch(/single key/i);
      expect(pressKeyTool.description).toContain('fill_by_uid');
    });

    it('should have valid input schemas', () => {
      expect(clickByUidTool.inputSchema.type).toBe('object');
      expect(hoverByUidTool.inputSchema.type).toBe('object');
      expect(fillByUidTool.inputSchema.type).toBe('object');
      expect(dragByUidToUidTool.inputSchema.type).toBe('object');
      expect(fillFormByUidTool.inputSchema.type).toBe('object');
      expect(uploadFileByUidTool.inputSchema.type).toBe('object');
      expect(pressKeyTool.inputSchema.type).toBe('object');
      expect(typeTextTool.inputSchema.type).toBe('object');
    });
  });

  describe('Schema Properties', () => {
    it('clickByUidTool should require uid and accept dblClick', () => {
      const { properties, required } = clickByUidTool.inputSchema;
      expect(properties).toBeDefined();
      expect(properties?.uid).toBeDefined();
      expect(properties?.dblClick).toBeDefined();
      expect(required).toContain('uid');
    });

    it('hoverByUidTool should require uid', () => {
      const { properties, required } = hoverByUidTool.inputSchema;
      expect(properties).toBeDefined();
      expect(properties?.uid).toBeDefined();
      expect(required).toContain('uid');
    });

    it('fillByUidTool should require uid and value', () => {
      const { properties, required } = fillByUidTool.inputSchema;
      expect(properties).toBeDefined();
      expect(properties?.uid).toBeDefined();
      expect(properties?.value).toBeDefined();
      expect(required).toContain('uid');
      expect(required).toContain('value');
    });

    it('dragByUidToUidTool should require fromUid and toUid', () => {
      const { properties, required } = dragByUidToUidTool.inputSchema;
      expect(properties).toBeDefined();
      expect(properties?.fromUid).toBeDefined();
      expect(properties?.toUid).toBeDefined();
      expect(required).toContain('fromUid');
      expect(required).toContain('toUid');
    });

    it('fillFormByUidTool should require elements array', () => {
      const { properties, required } = fillFormByUidTool.inputSchema;
      expect(properties).toBeDefined();
      expect(properties?.elements).toBeDefined();
      expect(properties?.elements.type).toBe('array');
      expect(required).toContain('elements');
    });

    it('uploadFileByUidTool should require uid and filePath', () => {
      const { properties, required } = uploadFileByUidTool.inputSchema;
      expect(properties).toBeDefined();
      expect(properties?.uid).toBeDefined();
      expect(properties?.filePath).toBeDefined();
      expect(required).toContain('uid');
      expect(required).toContain('filePath');
    });

    it('pressKeyTool should require key and accept an optional uid', () => {
      const { properties, required } = pressKeyTool.inputSchema;
      expect(properties).toBeDefined();
      expect(properties?.key.type).toBe('string');
      expect(properties?.uid.type).toBe('string');
      expect(required).toEqual(['key']);
    });

    it('typeTextTool should require text and accept an optional uid and submitKey', () => {
      const { properties, required } = typeTextTool.inputSchema;
      expect(properties).toBeDefined();
      expect(properties?.text.type).toBe('string');
      expect(properties?.uid.type).toBe('string');
      expect(properties?.submitKey.type).toBe('string');
      expect(required).toEqual(['text']);
    });
  });

  describe('handleClickByUid', () => {
    let clickByUid: ReturnType<typeof vi.fn>;
    let refreshTabs: ReturnType<typeof vi.fn>;
    let getTabs: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      vi.resetModules();
      clickByUid = vi.fn();
      refreshTabs = vi.fn().mockResolvedValue(undefined);
      getTabs = vi.fn().mockReturnValue([]);
      vi.doMock('../../../src/index.js', () => ({
        args: {},
        getFirefox: vi.fn().mockResolvedValue({ clickByUid, refreshTabs, getTabs }),
      }));
    });

    afterEach(() => {
      vi.doUnmock('../../../src/index.js');
      vi.restoreAllMocks();
    });

    it('should report where the page is after the click', async () => {
      clickByUid.mockResolvedValue({
        url: 'https://example.test/#settings',
        attached: true,
        changed: true,
        opened: [],
      });
      const { handleClickByUid } = await import('../../../src/tools/input.js');
      const result = await handleClickByUid({ uid: 'e5' });

      expect(clickByUid).toHaveBeenCalledWith('e5', undefined, undefined);
      expect(textOf(result)).toBe('click e5 → https://example.test/#settings');
    });

    it('should say when nothing followed the click', async () => {
      clickByUid.mockResolvedValue({
        url: 'https://example.test/',
        attached: true,
        changed: false,
        opened: [],
      });
      const { handleClickByUid } = await import('../../../src/tools/input.js');
      const result = await handleClickByUid({ uid: 'e7' });

      expect(textOf(result)).toContain('click e7 → https://example.test/ (nothing changed');
    });

    it('should say when the element left the document', async () => {
      clickByUid.mockResolvedValue({
        url: 'https://example.test/next',
        attached: false,
        changed: true,
        opened: [],
      });
      const { handleClickByUid } = await import('../../../src/tools/input.js');
      const result = await handleClickByUid({ uid: 'e5', dblClick: true });

      expect(textOf(result)).toBe(
        'dblclick e5 → https://example.test/next (element no longer in the document)'
      );
    });

    it('should pass force through and keep a covered-target refusal intact', async () => {
      clickByUid.mockRejectedValueOnce(
        new Error(
          'e3 is covered by div#banner dialog "Cookie consent" (fixed); nothing was clicked. Dismiss it first, or pass force: true to click through it.'
        )
      );
      const { handleClickByUid } = await import('../../../src/tools/input.js');
      const refused = await handleClickByUid({ uid: 'e3' });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain('e3 is covered by div#banner dialog "Cookie consent"');

      clickByUid.mockResolvedValueOnce({
        url: 'https://example.test/',
        attached: true,
        changed: true,
        opened: [],
      });
      await handleClickByUid({ uid: 'e3', force: true });
      expect(clickByUid).toHaveBeenLastCalledWith('e3', undefined, true);
    });

    it('should name a tab the click opened by its list_pages index', async () => {
      clickByUid.mockResolvedValue({
        url: 'https://example.test/',
        attached: true,
        changed: true,
        opened: [{ context: 'ctx-2', url: 'https://docs.example.test/confidence' }],
      });
      getTabs.mockReturnValue([
        { actor: 'ctx-0', title: 'a', url: 'about:blank' },
        { actor: 'ctx-1', title: 'b', url: 'https://example.test/' },
        { actor: 'ctx-2', title: 'c', url: 'https://docs.example.test/confidence' },
      ]);
      const { handleClickByUid } = await import('../../../src/tools/input.js');
      const result = await handleClickByUid({ uid: 'e0' });

      expect(refreshTabs).toHaveBeenCalled();
      expect(textOf(result)).toBe(
        'click e0 → https://example.test/ (opened a new tab: [2] https://docs.example.test/confidence; this tab stays selected, use select_page to switch)'
      );
    });
  });

  describe('handleSetCheckedByUid', () => {
    let setCheckedByUid: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      vi.resetModules();
      setCheckedByUid = vi.fn();
      vi.doMock('../../../src/index.js', () => ({
        args: {},
        getFirefox: vi.fn().mockResolvedValue({ setCheckedByUid }),
      }));
    });

    afterEach(() => {
      vi.doUnmock('../../../src/index.js');
      vi.restoreAllMocks();
    });

    it('should require uid and a boolean checked', () => {
      const { properties, required } = setCheckedByUidTool.inputSchema;
      expect(properties?.checked.type).toBe('boolean');
      expect(required).toEqual(['uid', 'checked']);
      expect(setCheckedByUidTool.annotations.idempotentHint).toBe(true);
    });

    it('should reject a missing checked value without touching the page', async () => {
      const { handleSetCheckedByUid } = await import('../../../src/tools/input.js');
      const result = await handleSetCheckedByUid({ uid: 'e1' });

      expect(result.isError).toBe(true);
      expect(setCheckedByUid).not.toHaveBeenCalled();
    });

    it('should describe the change, the label route, and the no-op', async () => {
      const { handleSetCheckedByUid } = await import('../../../src/tools/input.js');

      setCheckedByUid.mockResolvedValueOnce({ before: true, after: false, via: 'label' });
      expect(textOf(await handleSetCheckedByUid({ uid: 'e1', checked: false }))).toBe(
        'e1 unchecked via its label'
      );
      expect(setCheckedByUid).toHaveBeenCalledWith('e1', false);

      setCheckedByUid.mockResolvedValueOnce({ before: true, after: true, via: 'control' });
      expect(textOf(await handleSetCheckedByUid({ uid: 'e1', checked: true }))).toBe(
        'e1 already checked'
      );

      setCheckedByUid.mockResolvedValueOnce({ before: false, after: false, via: 'control' });
      expect(textOf(await handleSetCheckedByUid({ uid: 'e1', checked: true }))).toContain(
        'still unchecked'
      );
    });

    it('should surface a non-toggle target', async () => {
      setCheckedByUid.mockRejectedValue(
        new Error('e9 is not a checkbox, radio, switch, or a label for one')
      );
      const { handleSetCheckedByUid } = await import('../../../src/tools/input.js');
      const result = await handleSetCheckedByUid({ uid: 'e9', checked: true });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('not a checkbox');
    });
  });

  describe('handleScroll', () => {
    let scroll: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      vi.resetModules();
      scroll = vi.fn();
      vi.doMock('../../../src/index.js', () => ({
        args: {},
        getFirefox: vi.fn().mockResolvedValue({ scroll }),
      }));
    });

    afterEach(() => {
      vi.doUnmock('../../../src/index.js');
      vi.restoreAllMocks();
    });

    it('should require something to do and validate the edge', async () => {
      const { handleScroll } = await import('../../../src/tools/input.js');
      expect((await handleScroll({})).isError).toBe(true);
      expect((await handleScroll({ to: 'middle' })).isError).toBe(true);
      expect(scroll).not.toHaveBeenCalled();
      expect(scrollTool.inputSchema.properties?.to.enum).toEqual(['top', 'bottom']);
    });

    it('should describe where the scroll ended', async () => {
      const { handleScroll } = await import('../../../src/tools/input.js');
      scroll.mockResolvedValueOnce({
        x: 0,
        y: 800,
        height: 5000,
        atTop: false,
        atBottom: false,
        target: 'page',
      });
      expect(textOf(await handleScroll({ y: 800 }))).toBe('scrolled to y=800 of 5000');
      scroll.mockResolvedValueOnce({
        x: 0,
        y: 4200,
        height: 5000,
        atTop: false,
        atBottom: true,
        target: 'page',
      });
      expect(textOf(await handleScroll({ to: 'bottom' }))).toBe(
        'scrolled to y=4200 of 5000, at the bottom'
      );
      scroll.mockResolvedValueOnce({
        x: 0,
        y: 250,
        height: 400,
        atTop: false,
        atBottom: false,
        target: 'div#panel',
      });
      expect(textOf(await handleScroll({ uid: 'e3', y: 250 }))).toBe(
        'scrolled in div#panel to y=250 of 400'
      );
      expect(scroll).toHaveBeenLastCalledWith({ uid: 'e3', x: undefined, y: 250, to: undefined });
    });
  });

  describe('handlePressKey', () => {
    let pressKey: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      vi.resetModules();
      pressKey = vi.fn().mockResolvedValue(undefined);
      vi.doMock('../../../src/index.js', () => ({
        args: {},
        getFirefox: vi.fn().mockResolvedValue({ pressKey }),
      }));
    });

    afterEach(() => {
      vi.doUnmock('../../../src/index.js');
      vi.restoreAllMocks();
    });

    it('should send the key to the focused element when no uid is given', async () => {
      const { handlePressKey } = await import('../../../src/tools/input.js');
      const result = await handlePressKey({ key: 'ctrl+shift+t' });

      expect(result.isError).toBeUndefined();
      expect(pressKey).toHaveBeenCalledWith('ctrl+shift+t', undefined);
      expect(textOf(result)).toContain('ctrl+shift+t');
    });

    it('should send the key to the given uid', async () => {
      const { handlePressKey } = await import('../../../src/tools/input.js');
      const result = await handlePressKey({ key: 'Escape', uid: 'uid-3' });

      expect(result.isError).toBeUndefined();
      expect(pressKey).toHaveBeenCalledWith('Escape', 'uid-3');
      expect(textOf(result)).toContain('uid-3');
    });

    it('should reject a missing or non-string key', async () => {
      const { handlePressKey } = await import('../../../src/tools/input.js');

      for (const args of [{}, { key: '' }, { key: 42 }]) {
        const result = await handlePressKey(args);
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain('key parameter is required');
      }
      expect(pressKey).not.toHaveBeenCalled();
    });

    it('should reject a uid that is not a non-empty string', async () => {
      const { handlePressKey } = await import('../../../src/tools/input.js');

      for (const uid of ['', 42]) {
        const result = await handlePressKey({ key: 'Enter', uid });
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain('uid parameter must be a non-empty string');
      }
      expect(pressKey).not.toHaveBeenCalled();
    });

    it('should report a stale uid as such', async () => {
      pressKey.mockRejectedValue(new Error('UID uid-9 not found in snapshot'));
      const { handlePressKey } = await import('../../../src/tools/input.js');
      const result = await handlePressKey({ key: 'Enter', uid: 'uid-9' });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('take_snapshot');
    });

    it('should surface a parse error unchanged', async () => {
      pressKey.mockRejectedValue(new Error('press_key: unknown key "foobar" in "foobar"'));
      const { handlePressKey } = await import('../../../src/tools/input.js');
      const result = await handlePressKey({ key: 'foobar', uid: 'uid-1' });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('unknown key "foobar"');
    });
  });

  describe('handleTypeText', () => {
    let typeText: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      vi.resetModules();
      typeText = vi.fn().mockResolvedValue(undefined);
      vi.doMock('../../../src/index.js', () => ({
        args: {},
        getFirefox: vi.fn().mockResolvedValue({ typeText }),
      }));
    });

    afterEach(() => {
      vi.doUnmock('../../../src/index.js');
      vi.restoreAllMocks();
    });

    it('should type into the focused element when no uid is given', async () => {
      const { handleTypeText } = await import('../../../src/tools/input.js');
      const result = await handleTypeText({ text: 'hello' });

      expect(result.isError).toBeUndefined();
      expect(typeText).toHaveBeenCalledWith('hello', { uid: undefined, submitKey: undefined });
      expect(textOf(result)).toContain('5 chars');
    });

    it('should pass uid and submitKey through', async () => {
      const { handleTypeText } = await import('../../../src/tools/input.js');
      const result = await handleTypeText({ text: 'hello', uid: 'uid-3', submitKey: 'Enter' });

      expect(result.isError).toBeUndefined();
      expect(typeText).toHaveBeenCalledWith('hello', { uid: 'uid-3', submitKey: 'Enter' });
      expect(textOf(result)).toContain('uid-3');
      expect(textOf(result)).toContain('Enter');
    });

    it('should reject missing, empty or non-string text', async () => {
      const { handleTypeText } = await import('../../../src/tools/input.js');

      for (const args of [{}, { text: '' }, { text: 42 }]) {
        const result = await handleTypeText(args);
        expect(result.isError).toBe(true);
        expect(textOf(result)).toContain('text parameter is required');
      }
      expect(typeText).not.toHaveBeenCalled();
    });

    it('should reject an empty uid or submitKey', async () => {
      const { handleTypeText } = await import('../../../src/tools/input.js');

      const withUid = await handleTypeText({ text: 'x', uid: '' });
      expect(withUid.isError).toBe(true);
      expect(textOf(withUid)).toContain('uid parameter must be a non-empty string');

      const withKey = await handleTypeText({ text: 'x', submitKey: '' });
      expect(withKey.isError).toBe(true);
      expect(textOf(withKey)).toContain('submitKey parameter must be a non-empty string');

      expect(typeText).not.toHaveBeenCalled();
    });

    it('should report a stale uid as such', async () => {
      typeText.mockRejectedValue(new Error('UID uid-9 not found in snapshot'));
      const { handleTypeText } = await import('../../../src/tools/input.js');
      const result = await handleTypeText({ text: 'x', uid: 'uid-9' });

      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('take_snapshot');
    });
  });
});

describe('describeFill', () => {
  it('stays quiet when the field holds what was typed, give or take whitespace', async () => {
    const { describeFill } = await import('../../../src/tools/input.js');
    expect(describeFill('hello', { value: 'hello', secret: false })).toBe('');
    expect(describeFill('a  b', { value: 'a b', secret: false })).toBe('');
  });

  it('names a different value, never a password, and a field that went away', async () => {
    const { describeFill } = await import('../../../src/tools/input.js');
    expect(describeFill('abcdef', { value: 'abc', secret: false })).toBe(
      ' (the field now reads "abc", not what was typed)'
    );
    expect(describeFill('hunter2', { value: 'hunt', secret: true })).toBe(
      ' (the field holds 4 characters, not the 7 typed)'
    );
    expect(describeFill('x', { value: null, secret: false })).toBe(
      ' (the field is gone from the page now)'
    );
  });
});
