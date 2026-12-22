import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SnapshotError,
  buildCopyPayload,
  buildTreeRows,
  clipRectToScreen,
  computeStats,
  extractErrorMessage,
  flattenTree,
  getAncestorPaths,
  getDefaultExpandedPaths,
  getDisplayType,
  getNodeSummary,
  getNodeTitle,
  getParentPath,
  getTypeTone,
  hitTest,
  isBackgroundNode,
  isContainerNode,
  isNodeAccessible,
  isNodeVisible,
  nodeMatchesQuery,
  normalizeSnapshot,
  parseSnapshot,
  searchNodes,
  serializeNodeJson,
} from '../WebDriverAgentLib/Inspector/inspector.js';

const node = (type, rect, extra = {}) => ({
  type,
  rect,
  isVisible: 'true',
  isEnabled: 'true',
  isAccessible: 'false',
  isFocused: 'false',
  children: [],
  ...extra,
});

function sampleTree() {
  return node('Application', {x: 0, y: 0, width: 400, height: 400}, {
    rawIdentifier: 'com.example.app',
    children: [
      node('Window', {x: 0, y: 0, width: 400, height: 400}, {
        children: [
          node('Other', {x: 0, y: 0, width: 400, height: 400}, {
            children: [
              node('Button', {x: 20, y: 20, width: 160, height: 60}, {
                label: '登录',
                isAccessible: 'true',
                children: [
                  node('StaticText', {x: 40, y: 30, width: 80, height: 30}, {label: '登录', isAccessible: 'false'}),
                  node('Image', {x: 24, y: 26, width: 28, height: 28}, {name: 'icon', isAccessible: 'false'}),
                ],
              }),
              node('Cell', {x: 20, y: 100, width: 200, height: 50}, {
                label: 'Wi-Fi',
                value: '已连接',
                rawIdentifier: 'wifi-cell',
                isAccessible: 'true',
              }),
              node('StaticText', {x: 20, y: 170, width: 120, height: 24}, {label: '装饰文字', isAccessible: 'false'}),
            ],
          }),
        ],
      }),
    ],
  });
}

/* ------------------------------------------------------------------ */
/* flatten / stats / path helpers                                      */
/* ------------------------------------------------------------------ */

test('flattenTree: pre-order, dot paths, depth, order, parent, childCount', () => {
  const flat = flattenTree(sampleTree());
  assert.equal(flat.length, 8);
  assert.deepEqual(flat.map((f) => f.path), ['0', '0.0', '0.0.0', '0.0.0.0', '0.0.0.0.0', '0.0.0.0.1', '0.0.0.1', '0.0.0.2']);
  assert.equal(flat[0].parentPath, null);
  assert.equal(flat[0].depth, 0);
  assert.equal(flat[0].childCount, 1);
  assert.equal(flat[1].path, '0.0');
  assert.equal(flat[1].parentPath, '0');
  assert.equal(flat[1].depth, 1);
  assert.equal(flat[4].path, '0.0.0.0.0');
  assert.equal(flat[4].parentPath, '0.0.0.0');
  assert.equal(flat[4].depth, 4);
  assert.equal(flat[3].depth, 3);
  assert.equal(flat[4].node.type, 'StaticText');
  assert.equal(flat[6].node.type, 'Cell');
  flat.forEach((f, i) => assert.equal(f.order, i));
});

test('flattenTree: tolerates missing/invalid trees and children', () => {
  assert.deepEqual(flattenTree(null), []);
  assert.deepEqual(flattenTree(undefined), []);
  assert.deepEqual(flattenTree('x'), []);
  const flat = flattenTree({type: 'Application'});
  assert.equal(flat.length, 1);
  assert.equal(flat[0].childCount, 0);
  const mixed = flattenTree({type: 'A', children: [null, {type: 'B'}, 5, {type: 'C'}]});
  assert.deepEqual(mixed.map((f) => f.path), ['0', '0.1', '0.3']);
});

test('computeStats: recomputes nodes, visible, maxDepth (root = 0)', () => {
  const stats = computeStats(sampleTree());
  assert.deepEqual(stats, {nodes: 8, visible: 8, maxDepth: 4});
  assert.deepEqual(computeStats(null), {nodes: 0, visible: 0, maxDepth: 0});
  const withHidden = {type: 'A', isVisible: 'false', children: [{type: 'B', isVisible: 'true', children: [{type: 'C', isVisible: 'false'}]}]};
  assert.deepEqual(computeStats(withHidden), {nodes: 3, visible: 1, maxDepth: 2});
});

test('path helpers', () => {
  assert.deepEqual(getAncestorPaths('0.1.3'), ['0', '0.1']);
  assert.deepEqual(getAncestorPaths('0.1'), ['0']);
  assert.deepEqual(getAncestorPaths('0'), []);
  assert.deepEqual(getAncestorPaths(''), []);
  assert.equal(getParentPath('0.1.3'), '0.1');
  assert.equal(getParentPath('0'), null);
});

/* ------------------------------------------------------------------ */
/* node interpretation                                                 */
/* ------------------------------------------------------------------ */

test('visible/accessible flags understand WDA string booleans and defaults', () => {
  assert.equal(isNodeVisible({}), true);
  assert.equal(isNodeVisible({isVisible: 'true'}), true);
  assert.equal(isNodeVisible({isVisible: 'false'}), false);
  assert.equal(isNodeVisible({isVisible: false}), false);
  assert.equal(isNodeVisible({isVisible: 'FALSE'}), false);
  assert.equal(isNodeVisible({isVisible: '0'}), false);
  assert.equal(isNodeVisible({isVisible: 'no'}), false);
  assert.equal(isNodeVisible({isVisible: 'true'}), true);
  assert.equal(isNodeVisible(null), false);

  assert.equal(isNodeAccessible({isAccessible: 'true'}), true);
  assert.equal(isNodeAccessible({isAccessible: true}), true);
  assert.equal(isNodeAccessible({isAccessible: 'false'}), false);
  assert.equal(isNodeAccessible({}), false);
});

test('type helpers, tones and display names', () => {
  assert.equal(getDisplayType('XCUIElementTypeButton'), 'Button');
  assert.equal(getDisplayType('Application'), 'Application');
  assert.equal(getDisplayType(''), 'Unknown');
  assert.equal(getDisplayType(null), 'Unknown');
  assert.equal(getTypeTone('XCUIElementTypeButton'), 'action');
  assert.equal(getTypeTone('XCUIElementTypeStaticText'), 'text');
  assert.equal(getTypeTone('XCUIElementTypeImage'), 'media');
  assert.equal(getTypeTone('Other'), 'container');
  assert.equal(getTypeTone('Whatever'), 'neutral');
  assert.equal(isContainerNode({type: 'XCUIElementTypeWindow'}), true);
  assert.equal(isContainerNode({type: 'Application'}), true);
  assert.equal(isContainerNode({type: 'Other'}), false);
  assert.equal(isContainerNode({type: 'Button'}), false);
  assert.equal(isBackgroundNode({type: 'Other', isAccessible: 'false'}), true);
  assert.equal(isBackgroundNode({type: 'Other', isAccessible: 'true'}), false);
  assert.equal(isBackgroundNode({type: 'Button', isAccessible: 'false'}), false);
});

test('summary/title prefer matching fields during search; no search side effects', () => {
  const n = {
    type: 'XCUIElementTypeButton',
    label: '登录按钮',
    name: 'login',
    value: '立即登录',
    rawIdentifier: 'loginBtn',
    placeholderValue: '请输入',
  };
  assert.equal(getNodeSummary(n), '登录按钮');
  assert.equal(getNodeSummary(n, 'loginb'), 'id: loginBtn');
  assert.equal(getNodeSummary(n, '立即'), '立即登录');
  assert.equal(getNodeSummary(n, 'log'), 'login');
  assert.equal(getNodeSummary(n, '登录按'), '登录按钮');
  assert.equal(getNodeSummary(n, 'zzz'), '登录按钮');
  assert.equal(getNodeSummary({type: 'Button', rawIdentifier: 'onlyId'}), 'id: onlyId');
  assert.equal(getNodeSummary({type: 'Image', placeholderValue: 'hint'}), 'hint: hint');
  assert.equal(getNodeSummary({type: 'Image'}), '');
  assert.equal(getNodeTitle(n), '登录按钮');
  assert.equal(getNodeTitle({type: 'Image'}), '未命名控件');
  assert.equal(getNodeTitle({type: 'Image', rawIdentifier: 'img-1'}), 'img-1');
});

/* ------------------------------------------------------------------ */
/* search & tree rows                                                  */
/* ------------------------------------------------------------------ */

test('searchNodes: case-insensitive across type/label/name/value/rawIdentifier', () => {
  const flat = flattenTree(sampleTree());
  assert.deepEqual(searchNodes(flat, ''), []);
  assert.deepEqual(searchNodes(flat, '   '), []);
  assert.deepEqual(searchNodes(flat, 'wi-fi').map((f) => f.node.label), ['Wi-Fi']);
  assert.deepEqual(searchNodes(flat, 'WIFI-CELL').map((f) => f.node.type), ['Cell']);
  assert.deepEqual(searchNodes(flat, '已连接').map((f) => f.node.type), ['Cell']);
  assert.deepEqual(searchNodes(flat, 'STATICTEXT').map((f) => f.node.type), ['StaticText', 'StaticText']);
  assert.deepEqual(searchNodes(flat, 'ICON').map((f) => f.node.type), ['Image']);
  assert.deepEqual(searchNodes(flat, 'APPLICATION').map((f) => f.node.type), ['Application']);
  assert.deepEqual(searchNodes(flat, '不存在'), []);
});

test('searchNodes: includeInvisible option and numeric values', () => {
  const tree = node('Application', {x: 0, y: 0, width: 100, height: 100}, {
    children: [
      node('Button', {x: 0, y: 0, width: 10, height: 10}, {label: '隐藏按钮', isVisible: 'false', isAccessible: 'true'}),
      node('StaticText', {x: 0, y: 0, width: 10, height: 10}, {value: 0}),
    ],
  });
  const flat = flattenTree(tree);
  assert.equal(searchNodes(flat, '隐藏').length, 1);
  assert.equal(searchNodes(flat, '隐藏', {includeInvisible: false}).length, 0);
  assert.equal(searchNodes(flat, '0').length, 1);
  const normalized = normalizeSnapshot({ok: true, screen: {width: 100, height: 100}, tree});
  assert.equal(searchNodes(flattenTree(normalized.tree), '隐藏').length, 1);
});

test('getDefaultExpandedPaths expands shallow nodes only', () => {
  const flat = flattenTree(sampleTree());
  const expanded = getDefaultExpandedPaths(flat, 2);
  assert.deepEqual([...expanded], ['0', '0.0', '0.0.0']);
  assert.equal(expanded.has('0.0.0.0.0'), false);
  assert.equal(expanded.has('0.0.0.0'), false);
});

test('buildTreeRows: collapse/expand, search keeps ancestors, hideInvisible', () => {
  const flat = flattenTree(sampleTree());
  const expanded = new Set(['0', '0.0', '0.0.0', '0.0.0.0']);
  assert.deepEqual(buildTreeRows(flat, {expanded}).map((f) => f.path), ['0', '0.0', '0.0.0', '0.0.0.0', '0.0.0.0.0', '0.0.0.0.1', '0.0.0.1', '0.0.0.2']);
  assert.deepEqual(buildTreeRows(flat, {expanded: new Set()}).map((f) => f.path), ['0']);
  // Search returns matches + all ancestors, in document order.
  assert.deepEqual(buildTreeRows(flat, {expanded: new Set(), query: 'wi-fi'}).map((f) => f.path), ['0', '0.0', '0.0.0', '0.0.0.1']);
  assert.deepEqual(buildTreeRows(flat, {query: 'decor'}).map((f) => f.path), []);
  assert.deepEqual(buildTreeRows(flat, {query: '装饰'}).map((f) => f.path), ['0', '0.0', '0.0.0', '0.0.0.2']);
  // hideInvisible drops flagged nodes from the normal view.
  const withHidden = flattenTree(node('Application', {x: 0, y: 0, width: 100, height: 100}, {
    children: [
      node('Button', {x: 0, y: 0, width: 50, height: 50}, {label: 'visible', isAccessible: 'true'}),
      node('Image', {x: 0, y: 50, width: 50, height: 50}, {name: 'hidden', isVisible: 'false'}),
    ],
  }));
  const allExpanded = new Set(['0']);
  assert.deepEqual(buildTreeRows(withHidden, {expanded: allExpanded}).map((f) => f.path), ['0', '0.0', '0.1']);
  assert.deepEqual(buildTreeRows(withHidden, {expanded: allExpanded, hideInvisible: true}).map((f) => f.path), ['0', '0.0']);
  // In search mode the hidden match is excluded, but a visible match keeps invisible ancestors.
  const hiddenAncestor = flattenTree(node('Application', {x: 0, y: 0, width: 100, height: 100}, {
    isVisible: 'false',
    children: [node('Button', {x: 0, y: 0, width: 50, height: 50}, {label: 'target', isAccessible: 'true'})],
  }));
  assert.deepEqual(buildTreeRows(hiddenAncestor, {query: 'target', hideInvisible: true}).map((f) => f.path), ['0', '0.0']);
  assert.deepEqual(buildTreeRows(hiddenAncestor, {query: 'target', hideInvisible: true}).map((f) => f.node.type), ['Application', 'Button']);
});

/* ------------------------------------------------------------------ */
/* hit testing                                                         */
/* ------------------------------------------------------------------ */

test('hitTest: accessible Button beats deeper decorative StaticText/Image', () => {
  const flat = flattenTree(sampleTree());
  const screen = {width: 400, height: 400};
  // (60, 50) is inside Image, StaticText and the accessible Button.
  const hit = hitTest(flat, screen, 60, 50);
  assert.ok(hit);
  assert.equal(hit.node.type, 'Button');
  assert.equal(hit.node.label, '登录');
  assert.equal(hit.path, '0.0.0.0');
  // The StaticText's own centre is also inside the accessible Button.
  const hitText = hitTest(flat, screen, 80, 45);
  assert.equal(hitText.node.type, 'Button');
});

test('hitTest: accessible priority overrides deeper decorative descendants even when not contained by them', () => {
  const tree = node('Application', {x: 0, y: 0, width: 300, height: 300}, {
    children: [
      node('Other', {x: 0, y: 0, width: 300, height: 300}, {
        children: [
          node('Button', {x: 10, y: 10, width: 200, height: 100}, {label: 'OK', isAccessible: 'true'}),
          // A non-accessible StaticText sits above and overlaps only part of the button.
          node('StaticText', {x: 50, y: 40, width: 100, height: 40}, {label: 'decor', isAccessible: 'false'}),
        ],
      }),
    ],
  });
  const flat = flattenTree(tree);
  assert.equal(hitTest(flat, {width: 300, height: 300}, 60, 50).node.type, 'Button');
  assert.equal(hitTest(flat, {width: 300, height: 300}, 60, 50).node.label, 'OK');
});

test('hitTest: falls back to remaining visible candidates when none is accessible', () => {
  const tree = node('Application', {x: 0, y: 0, width: 300, height: 300}, {
    children: [
      node('Other', {x: 0, y: 0, width: 300, height: 300}, {
        children: [
          node('StaticText', {x: 10, y: 10, width: 100, height: 40}, {label: 'decor', isAccessible: 'false', isVisible: 'true'}),
          node('Image', {x: 20, y: 20, width: 40, height: 20}, {name: 'glyph', isAccessible: 'false', isVisible: 'true'}),
        ],
      }),
    ],
  });
  const flat = flattenTree(tree);
  const hit = hitTest(flat, {width: 300, height: 300}, 30, 30);
  // No accessible candidate: deeper Image wins by depth, despite being non-accessible.
  assert.equal(hit.node.type, 'Image');
  assert.equal(hit.path, '0.0.1');
  assert.equal(isNodeAccessible(hit.node), false);
});

test('hitTest: containers (Application/Window) are only used when no non-container candidate exists', () => {
  const tree = node('Application', {x: 0, y: 0, width: 200, height: 200}, {
    children: [
      node('Window', {x: 0, y: 0, width: 200, height: 200}, {
        children: [node('Other', {x: 0, y: 0, width: 200, height: 200}, {children: []})],
      }),
    ],
  });
  const flat = flattenTree(tree);
  // Other is not an Application/Window so it is a "better" candidate than the wrappers.
  assert.equal(hitTest(flat, {width: 200, height: 200}, 100, 100).node.type, 'Other');
  // With only Application and Window, Window wins (deeper).
  const onlyTwo = flattenTree(node('Application', {x: 0, y: 0, width: 200, height: 200}, {
    children: [node('Window', {x: 0, y: 0, width: 200, height: 200}, {children: []})],
  }));
  assert.equal(hitTest(onlyTwo, {width: 200, height: 200}, 100, 100).node.type, 'Window');
  // With only Application, it is the last-resort candidate.
  const onlyRoot = flattenTree(node('Application', {x: 0, y: 0, width: 200, height: 200}, {children: []}));
  assert.equal(hitTest(onlyRoot, {width: 200, height: 200}, 100, 100).node.type, 'Application');
});

test('hitTest: an accessible container does not beat a non-accessible non-container when containers are excluded', () => {
  // Pure hitTest first removes Application/Window when a non-container is present;
  // within the remaining pool accessibility is preferred.
  const tree = node('Application', {x: 0, y: 0, width: 200, height: 200}, {
    isAccessible: 'true',
    children: [
      node('Window', {x: 0, y: 0, width: 200, height: 200}, {
        isAccessible: 'true',
        children: [
          node('StaticText', {x: 0, y: 0, width: 200, height: 200}, {label: 'decor', isAccessible: 'false'}),
        ],
      }),
    ],
  });
  const hit = hitTest(flattenTree(tree), {width: 200, height: 200}, 50, 50);
  assert.equal(hit.node.type, 'StaticText');
});

test('hitTest: deeper, then smaller area, then later document order', () => {
  // Same depth, overlapping buttons: smaller area wins.
  const siblings = node('Application', {x: 0, y: 0, width: 400, height: 400}, {
    children: [
      node('Other', {x: 0, y: 0, width: 400, height: 400}, {
        children: [
          node('Button', {x: 0, y: 0, width: 200, height: 100}, {label: 'big', isAccessible: 'true'}),
          node('Button', {x: 50, y: 20, width: 100, height: 40}, {label: 'small', isAccessible: 'true'}),
        ],
      }),
    ],
  });
  assert.equal(hitTest(flattenTree(siblings), {width: 400, height: 400}, 80, 40).node.label, 'small');
  // Same depth and same area: later document order wins.
  const tied = node('Application', {x: 0, y: 0, width: 400, height: 400}, {
    children: [
      node('Other', {x: 0, y: 0, width: 400, height: 400}, {
        children: [
          node('Button', {x: 20, y: 20, width: 80, height: 40}, {label: 'first', isAccessible: 'true'}),
          node('Button', {x: 20, y: 20, width: 80, height: 40}, {label: 'second', isAccessible: 'true'}),
        ],
      }),
    ],
  });
  assert.equal(hitTest(flattenTree(tied), {width: 400, height: 400}, 40, 30).node.label, 'second');
  // Deeper wins when both are accessible and overlap, even with larger area.
  const nested = node('Application', {x: 0, y: 0, width: 400, height: 400}, {
    children: [
      node('Other', {x: 0, y: 0, width: 400, height: 400}, {
        children: [
          node('Button', {x: 0, y: 0, width: 300, height: 200}, {
            label: 'outer',
            isAccessible: 'true',
            children: [node('Button', {x: 100, y: 80, width: 60, height: 30}, {label: 'inner', isAccessible: 'true'})],
          }),
        ],
      }),
    ],
  });
  assert.equal(hitTest(flattenTree(nested), {width: 400, height: 400}, 120, 90).node.label, 'inner');
});

test('hitTest: respects visibility, zero-size rects, screen bounds and half-open rect edges', () => {
  const tree = node('Application', {x: 0, y: 0, width: 300, height: 300}, {
    children: [
      node('Other', {x: 0, y: 0, width: 300, height: 300}, {
        children: [
          node('Button', {x: 10, y: 10, width: 100, height: 40}, {label: 'visible', isAccessible: 'true'}),
          node('Button', {x: 10, y: 10, width: 100, height: 40}, {label: 'invisible', isAccessible: 'true', isVisible: 'false'}),
          node('Button', {x: 200, y: 200, width: 0, height: 0}, {label: 'zero', isAccessible: 'true'}),
          node('Button', {x: 250, y: 250, width: 100, height: 100}, {label: 'clipped', isAccessible: 'true'}),
        ],
      }),
    ],
  });
  const flat = flattenTree(tree);
  const screen = {width: 300, height: 300};
  assert.equal(hitTest(flat, screen, 20, 20).node.label, 'visible');
  // The zero-size node at (200,200) and the invisible duplicate are both ignored,
  // leaving the non-accessible Other wrapper as the best remaining candidate.
  assert.equal(hitTest(flat, screen, 200, 200).node.type, 'Other');
  // Point on the rect's left/top edge is inside; right/bottom edge is outside.
  assert.equal(hitTest(flat, screen, 10, 10).node.label, 'visible');
  assert.equal(hitTest(flat, screen, 110, 30).node.type, 'Other');
  assert.equal(hitTest(flat, screen, 30, 50).node.type, 'Other');
  // Partially off-screen button: point inside the screen part is hittable, outside is null.
  assert.equal(hitTest(flat, screen, 280, 280).node.label, 'clipped');
  assert.equal(hitTest(flat, screen, 300, 280), null);
  assert.equal(hitTest(flat, screen, -1, 20), null);
  assert.equal(hitTest(flat, screen, 20, 300), null);
  assert.equal(hitTest(flat, screen, NaN, 20), null);
  assert.equal(hitTest(flat, {width: 0, height: 0}, 1, 1), null);
});

test('clipRectToScreen clips / hides out-of-bounds and zero-size rects', () => {
  const screen = {width: 100, height: 200};
  assert.deepEqual(clipRectToScreen({x: 10, y: 20, width: 30, height: 40}, screen), {x: 10, y: 20, width: 30, height: 40});
  assert.deepEqual(clipRectToScreen({x: -10, y: -5, width: 30, height: 20}, screen), {x: 0, y: 0, width: 20, height: 15});
  assert.deepEqual(clipRectToScreen({x: 80, y: 190, width: 50, height: 40}, screen), {x: 80, y: 190, width: 20, height: 10});
  assert.equal(clipRectToScreen({x: 200, y: 0, width: 10, height: 10}, screen), null);
  assert.equal(clipRectToScreen({x: 0, y: 0, width: 0, height: 10}, screen), null);
  assert.equal(clipRectToScreen({x: 0, y: 0, width: -5, height: 10}, screen), null);
  assert.equal(clipRectToScreen({x: 0, y: 0, width: 10, height: 10}, {width: 0, height: 0}), null);
});

/* ------------------------------------------------------------------ */
/* copy payload                                                        */
/* ------------------------------------------------------------------ */

test('copy payload omits children, keeps attributes and adds path metadata', () => {
  const flat = flattenTree(sampleTree());
  const button = flat.find((f) => f.node.type === 'Button');
  const payload = buildCopyPayload(button);
  assert.equal(payload.type, 'Button');
  assert.equal(payload.label, '登录');
  assert.equal(payload.path, '0.0.0.0');
  assert.equal(payload.depth, 3);
  assert.equal(payload.childrenCount, 2);
  assert.equal('children' in payload, false);
  const parsed = JSON.parse(serializeNodeJson(button));
  assert.equal(parsed.path, '0.0.0.0');
  assert.equal(parsed.children, undefined);
});

/* ------------------------------------------------------------------ */
/* errors & normalisation                                              */
/* ------------------------------------------------------------------ */

test('extractErrorMessage handles WDA error payloads and fallbacks', () => {
  assert.equal(extractErrorMessage({value: {error: 'unknown error', message: 'boom', traceback: 'stack'}}, 'x'), 'boom');
  assert.equal(extractErrorMessage({value: {error: 'unable to capture screen'}}, 'x'), 'unable to capture screen');
  assert.equal(extractErrorMessage({value: 'plain value error'}, 'x'), 'plain value error');
  assert.equal(extractErrorMessage({message: 'top message'}, 'x'), 'top message');
  assert.equal(extractErrorMessage({error: 'top error'}, 'x'), 'top error');
  assert.equal(extractErrorMessage({error: {message: 'nested'}}, 'x'), 'nested');
  assert.equal(extractErrorMessage({}, 'fallback'), 'fallback');
  assert.equal(extractErrorMessage(null, 'fallback'), 'fallback');
  assert.equal(extractErrorMessage({value: {message: '   spaced   '}}, 'x'), 'spaced');
  const long = extractErrorMessage({value: {message: 'a'.repeat(2000)}}, 'x');
  assert.equal(long.length, 801);
  assert.ok(long.endsWith('…'));
});

test('normalizeSnapshot: minimal valid snapshot with computed stats & defaults', () => {
  const raw = {
    ok: true,
    version: 1,
    generatedAt: '2026-12-22T10:00:00.000Z',
    generatedAtMs: 1790000000000,
    sessionId: 'session-abc',
    application: {name: 'Settings', bundleId: 'com.apple.Preferences', pid: 123},
    screen: {width: 1024, height: 1366, scale: 2},
    screenshot: null,
    tree: sampleTree(),
    stats: {nodes: 1, visible: 1, maxDepth: 9}, // intentionally stale: must be recomputed
  };
  const snapshot = normalizeSnapshot(raw);
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.sessionId, 'session-abc');
  assert.equal(snapshot.generatedAtMs, 1790000000000);
  assert.deepEqual(snapshot.application, {name: 'Settings', bundleId: 'com.apple.Preferences', pid: 123});
  assert.deepEqual(snapshot.screen, {width: 1024, height: 1366, scale: 2});
  assert.equal(snapshot.screenshot, null);
  assert.equal(snapshot.screenshotInvalid, false);
  assert.deepEqual(snapshot.stats, {nodes: 8, visible: 8, maxDepth: 4});
  assert.equal(snapshot.tree.type, 'Application');
  assert.equal(snapshot.tree.children[0].children[0].children[0].label, '登录');
  assert.equal(snapshot.tree.children[0].children[0].children[0].children.length, 2);
});

test('normalizeSnapshot: rejects non-objects and ok !== true with extracted message', () => {
  assert.throws(() => normalizeSnapshot(null), (error) => error instanceof SnapshotError && error.code === 'INVALID_SNAPSHOT');
  assert.throws(() => normalizeSnapshot([]), (error) => error instanceof SnapshotError && error.code === 'INVALID_SNAPSHOT');
  assert.throws(
    () => normalizeSnapshot({value: {error: 'unknown error', message: 'screen locked', traceback: 'stack'}, sessionId: null}),
    (error) => error instanceof SnapshotError && error.code === 'SNAPSHOT_NOT_OK' && error.message === 'screen locked',
  );
  assert.throws(() => normalizeSnapshot({ok: false, message: 'nope'}), /nope/);
});

test('normalizeSnapshot: preserves extra attributes, drops dangerous keys, never runs markup', () => {
  const xss = '<img src=x onerror="window.__xss=1">';
  const raw = {
    ok: true,
    screen: {width: 100, height: 100, scale: 1},
    tree: {
      type: 'Application',
      rect: {x: 0, y: 0, width: 100, height: 100},
      isVisible: 'true',
      children: [{
        type: 'StaticText',
        label: xss,
        value: '<script>window.__xss=2</script>',
        name: 'ok',
        rawIdentifier: 'id-1',
        isAccessible: 'false',
        traits: 'StaticText, Selected',
        customActions: [{name: 'tap', value: 'x'}],
        nativeFrame: {x: 1, y: 2, width: 3, height: 4},
        minValue: 0,
        maxValue: 10,
        isEmpty: '',
        nothing: null,
        isVisible: 'false',
        __proto__: {polluted: true},
        ['__proto__']: {polluted: true},
        constructor: {bad: true},
        children: [],
      }],
    },
  };
  // JSON.parse is how the payload arrives; emulate an own "__proto__" key that way.
  const json = JSON.stringify(raw);
  const parsed = JSON.parse(json.replace('"__proto__"', '"__proto__"'));
  const snapshot = normalizeSnapshot(parsed);
  const child = snapshot.tree.children[0];
  assert.equal(child.label, xss);
  assert.equal(child.value, '<script>window.__xss=2</script>');
  assert.equal(child.traits, 'StaticText, Selected');
  assert.deepEqual(child.customActions, [{name: 'tap', value: 'x'}]);
  assert.deepEqual(child.nativeFrame, {x: 1, y: 2, width: 3, height: 4});
  assert.equal(child.minValue, 0);
  assert.equal(child.maxValue, 10);
  assert.equal(child.isEmpty, '');
  assert.equal(child.nothing, null);
  assert.equal('polluted' in child, false);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(child, 'constructor'), false);
  assert.equal(snapshot.stats.nodes, 2);
  assert.equal(snapshot.stats.visible, 1);
});

test('normalizeSnapshot: screen fallback from root rect; never uses screenshot pixels for points', () => {
  const tree = {type: 'Application', rect: {x: 0, y: 0, width: 768, height: 1024}, children: []};
  const snapshot = normalizeSnapshot({
    ok: true,
    screenshot: {mimeType: 'image/png', width: 1536, height: 2048, base64: 'aGVsbG8='},
    tree,
  });
  assert.deepEqual(snapshot.screen, {width: 768, height: 1024, scale: 1});
  assert.equal(snapshot.screenshot.base64, 'aGVsbG8=');
  const noScreen = normalizeSnapshot({ok: true, screenshot: {width: 100, height: 200, base64: 'aGVsbG8='}, tree: {type: 'Application', children: []}});
  assert.deepEqual(noScreen.screen, {width: 0, height: 0, scale: 1});
});

test('normalizeSnapshot: screenshot validation & MIME whitelist', () => {
  const base = {ok: true, screen: {width: 10, height: 10}, tree: {type: 'Application'}};
  const raw = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const ok = normalizeSnapshot({...base, screenshot: {mimeType: 'image/jpg', width: 20, height: 30, base64: `data:image/jpeg;base64,${raw}`}});
  assert.equal(ok.screenshot.mimeType, 'image/jpeg');
  assert.equal(ok.screenshot.base64, raw);
  assert.equal(ok.screenshotInvalid, false);
  const weirdMime = normalizeSnapshot({...base, screenshot: {mimeType: 'text/html', width: 20, height: 30, base64: raw}});
  assert.equal(weirdMime.screenshot.mimeType, 'image/png');
  const bad = normalizeSnapshot({...base, screenshot: {mimeType: 'image/png', base64: 'not base64 !!!'}});
  assert.equal(bad.screenshot, null);
  assert.equal(bad.screenshotInvalid, true);
  const missing = normalizeSnapshot({...base, screenshot: {mimeType: 'image/png', base64: ''}});
  assert.equal(missing.screenshot, null);
  assert.equal(missing.screenshotInvalid, false);
});

test('normalizeSnapshot: missing sessionId/application/scale defaults; generated time fallbacks', () => {
  const snapshot = normalizeSnapshot({
    ok: true,
    generatedAt: '2026-12-22T10:00:00.000Z',
    screen: {width: 20, height: 30},
    tree: null,
  });
  assert.equal(snapshot.sessionId, null);
  assert.deepEqual(snapshot.application, {name: null, bundleId: null, pid: null});
  assert.equal(snapshot.screen.scale, 1);
  assert.equal(snapshot.generatedAtMs, Date.parse('2026-12-22T10:00:00.000Z'));
  assert.equal(snapshot.tree, null);
  assert.deepEqual(snapshot.stats, {nodes: 0, visible: 0, maxDepth: 0});
  const badSession = normalizeSnapshot({ok: true, sessionId: '   ', screen: {width: 1, height: 1}, tree: {type: 'A'}});
  assert.equal(badSession.sessionId, null);
});

test('parseSnapshot: parses JSON, reports invalid/empty text', () => {
  const snapshot = parseSnapshot(JSON.stringify({ok: true, screen: {width: 10, height: 10}, tree: {type: 'Application'}}));
  assert.equal(snapshot.tree.type, 'Application');
  assert.throws(() => parseSnapshot(''), (error) => error instanceof SnapshotError && error.code === 'EMPTY_RESPONSE');
  assert.throws(() => parseSnapshot('{bad'), (error) => error instanceof SnapshotError && error.code === 'INVALID_JSON');
  assert.throws(() => parseSnapshot('{"value":{"message":"locked"}}'), /locked/);
});

test('normalizeSnapshot: guards tree depth and node count without hanging', () => {
  let deep = {type: 'Node', children: []};
  let cursor = deep;
  for (let i = 0; i < 600; i += 1) {
    const child = {type: 'Node', children: []};
    cursor.children.push(child);
    cursor = child;
  }
  assert.throws(() => normalizeSnapshot({ok: true, screen: {width: 10, height: 10}, tree: deep}), /层级过深/);
});

test('nodeMatchesQuery is case-insensitive and ignores non-primitive fields', () => {
  assert.equal(nodeMatchesQuery({type: 'Button', label: 'Hello'}, 'HELLO'), true);
  assert.equal(nodeMatchesQuery({type: 'Button', label: 'Hello'}, 'world'), false);
  assert.equal(nodeMatchesQuery({type: 'Button', value: 42}, '42'), true);
  assert.equal(nodeMatchesQuery({type: 'Button', label: {toString: () => 'hello'}}, 'hello'), false);
  assert.equal(nodeMatchesQuery({type: 'Button'}, ''), false);
});

/* ------------------------------------------------------------------ */
/* WDA-served assets                                                   */
/* ------------------------------------------------------------------ */

test('FBInspectorAssets.h matches the checked-in HTML/CSS/JS', async () => {
  const {spawnSync} = await import('node:child_process');
  const path = await import('node:path');
  const {fileURLToPath} = await import('node:url');
  const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const result = spawnSync(
    process.execPath,
    [path.join(packageRoot, 'Scripts', 'build-inspector-assets.mjs'), '--check'],
    {encoding: 'utf8'}
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('inspector HTML is self-hosted and contains no inline code or style attributes', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const {fileURLToPath} = await import('node:url');
  const inspectorDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'WebDriverAgentLib', 'Inspector');
  const html = fs.readFileSync(path.join(inspectorDir, 'index.html'), 'utf8');
  assert.match(html, /<link rel="stylesheet" href="\/inspector\/inspector\.css">/);
  assert.match(html, /<script type="module" src="\/inspector\/inspector\.js"><\/script>/);
  assert.doesNotMatch(html, /<style\b/i);
  assert.doesNotMatch(html, /\sstyle\s*=/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    assert.match(match[1], /\bsrc=/, 'every script must be an external same-origin file');
    assert.equal(match[2].trim(), '', 'script elements must not embed code');
  }
  assert.doesNotMatch(html, /(?:src|href)=["']https?:\/\//i, 'the page must not load third-party assets');
});
