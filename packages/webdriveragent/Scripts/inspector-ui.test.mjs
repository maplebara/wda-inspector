import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTION_ENDPOINTS,
  ACTION_TEXT_MAX_LENGTH,
  GESTURE_DRAG_THRESHOLD_PX,
  GESTURE_HOLD_MS,
  GESTURE_RIGHT_CLICK_HOLD_MS,
  SCREENSHOT_ENDPOINT,
  SnapshotError,
  TEXT_INPUT_TYPES,
  buildCopyPayload,
  buildGestureRequest,
  buildKeyAction,
  buildTreeRows,
  canUseActionControls,
  classifyPointerGesture,
  clampPointToScreen,
  clientPointToScreen,
  clipRectToScreen,
  computeStats,
  extractErrorMessage,
  flattenTree,
  getAncestorPaths,
  getDefaultExpandedPaths,
  getDisplayType,
  getNodeCenter,
  getNodeSummary,
  getNodeTitle,
  getParentPath,
  getTextInputType,
  getTypeTone,
  hashBase64Image,
  hashScreenshotBytes,
  hitTest,
  isBackgroundNode,
  isContainerNode,
  isNodeAccessible,
  isNodeVisible,
  isTextInputNode,
  nodeMatchesQuery,
  normalizeActionKey,
  normalizeSnapshot,
  parseActionResponse,
  parseSnapshot,
  redactSensitiveText,
  resolveTextTarget,
  searchNodes,
  serializeNodeJson,
  shouldStopLivePreview,
  validateTextAction,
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
  assert.equal(isNodeVisible({isVisible: '1'}), true);
  assert.equal(isNodeVisible({isVisible: 1}), true);
  assert.equal(isNodeVisible({isVisible: 'no'}), false);
  assert.equal(isNodeVisible({isVisible: 'true'}), true);
  assert.equal(isNodeVisible(null), false);

  assert.equal(isNodeAccessible({isAccessible: 'true'}), true);
  assert.equal(isNodeAccessible({isAccessible: true}), true);
  assert.equal(isNodeAccessible({isAccessible: '1'}), true);
  assert.equal(isNodeAccessible({isAccessible: 1}), true);
  assert.equal(isNodeAccessible({isAccessible: '0'}), false);
  assert.equal(isNodeAccessible({isAccessible: 0}), false);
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

test('hitTest: real WDA "1"/"0" flags keep an accessible SearchField clickable over its Other child', () => {
  // Real `fb_tree` output encodes booleans as "1"/"0". The SearchField is
  // accessible, while its full-size inner Other wrapper is decorative. Hover
  // and click must select the field, not treat the wrapper as blank canvas.
  const tree = node('Application', {x: 0, y: 0, width: 414, height: 896}, {
    isVisible: '1',
    isAccessible: '0',
    children: [
      node('Window', {x: 0, y: 0, width: 414, height: 896}, {
        isVisible: '1',
        isAccessible: '0',
        children: [
          node('Other', {x: 0, y: 0, width: 414, height: 896}, {
            isVisible: '1',
            isAccessible: '0',
            children: [
              node('SearchField', {x: 20, y: 145, width: 374, height: 36}, {
                label: '搜索',
                isVisible: '1',
                isEnabled: '1',
                isAccessible: '1',
                isFocused: '0',
                children: [
                  node('Other', {x: 20, y: 145, width: 374, height: 36}, {isVisible: '1', isAccessible: '0'}),
                  node('Button', {x: 369, y: 152, width: 17, height: 22}, {label: '听写', isVisible: '1', isAccessible: '0'}),
                ],
              }),
            ],
          }),
        ],
      }),
    ],
  });
  const flat = flattenTree(tree);
  const screen = {width: 414, height: 896};
  const hit = hitTest(flat, screen, 207, 163);
  assert.equal(hit.node.type, 'SearchField');
  assert.equal(hit.node.label, '搜索');
  assert.equal(isBackgroundNode(hit.node), false);
  // The decorative full-size child would have been chosen without accessible
  // priority, and UI hit testing would have discarded it as background.
  assert.equal(flat.find((entry) => entry.node.isAccessible === '0' && entry.childCount === 0 && entry.node.rect.width === 374).node.type, 'Other');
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
/* device action helpers: text targets, gestures, keys, requests       */
/* ------------------------------------------------------------------ */

function actionTree() {
  return node('Application', {x: 0, y: 0, width: 400, height: 800}, {
    children: [
      node('Other', {x: 0, y: 0, width: 400, height: 800}, {
        children: [
          node('TextField', {x: 20, y: 30, width: 200, height: 40}, {
            label: '用户名',
            children: [
              node('StaticText', {x: 30, y: 40, width: 80, height: 20}, {label: '用户名标签', isAccessible: 'false'}),
            ],
          }),
          node('TextField', {x: 20, y: 100, width: 200, height: 40}, {label: '隐藏输入', isVisible: 'false'}),
          node('Button', {x: 20, y: 200, width: 100, height: 40}, {label: '登录', isAccessible: 'true'}),
          node('TextView', {x: 20, y: 260, width: 200, height: 80}, {
            label: '备注',
            children: [
              node('StaticText', {x: 30, y: 270, width: 60, height: 20}, {label: '备注占位', isAccessible: 'false'}),
            ],
          }),
          node('SearchField', {x: 20, y: 360, width: 200, height: 36}, {label: '搜索'}),
          node('ComboBox', {x: 20, y: 420, width: 200, height: 36}, {label: '下拉'}),
          node('SecureTextField', {x: 20, y: 480, width: 200, height: 36}, {label: '密码'}),
          node('TextView', {x: 380, y: 760, width: 100, height: 60}, {label: '屏幕外输入', isVisible: 'true'}),
        ],
      }),
    ],
  });
}

test('text input detection understands WDA type names and visibility', () => {
  for (const name of TEXT_INPUT_TYPES) {
    assert.equal(getTextInputType({type: name}), name);
    assert.equal(getTextInputType({type: `XCUIElementType${name}`}), name);
    assert.equal(isTextInputNode({type: `XCUIElementType${name}`, isVisible: 'true'}), true);
  }
  assert.deepEqual([...TEXT_INPUT_TYPES], ['TextField', 'SecureTextField', 'SearchField', 'TextView', 'ComboBox']);
  assert.equal(getTextInputType({type: 'XCUIElementTypeStaticText'}), null);
  assert.equal(getTextInputType({type: 'XCUIElementTypeButton'}), null);
  assert.equal(getTextInputType({}), null);
  assert.equal(getTextInputType(null), null);
  assert.equal(getTextInputType({type: 'TextField'}), 'TextField');
  assert.equal(getTextInputType({type: 'textfield'}), 'TextField');
  // Missing isVisible means visible in WDA sparse trees; an explicit false does not target.
  assert.equal(isTextInputNode({type: 'TextField'}), true);
  assert.equal(isTextInputNode({type: 'TextField', isVisible: 'true'}), true);
  assert.equal(isTextInputNode({type: 'TextField', isVisible: 'false'}), false);
  assert.equal(isTextInputNode({type: 'Button', isVisible: 'true'}), false);
  assert.equal(isTextInputNode(null), false);
});

test('getNodeCenter accepts nodes and rects, rejects unusable rects', () => {
  assert.deepEqual(getNodeCenter({type: 'TextField', rect: {x: 10, y: 20, width: 100, height: 40}}), {x: 60, y: 40});
  assert.deepEqual(getNodeCenter({x: 10, y: 20, width: 100, height: 40}), {x: 60, y: 40});
  assert.equal(getNodeCenter({rect: {x: 0, y: 0, width: 0, height: 10}}), null);
  assert.equal(getNodeCenter({rect: {x: 0, y: 0, width: 10, height: -1}}), null);
  assert.equal(getNodeCenter({rect: {x: '0', y: 0, width: 10, height: 10}}), null);
  assert.equal(getNodeCenter({rect: {x: 0, y: 0, width: Infinity, height: 10}}), null);
  assert.equal(getNodeCenter(null), null);
  assert.equal(getNodeCenter(undefined), null);
});

test('resolveTextTarget picks the selected editable node or nearest editable ancestor', () => {
  const flat = flattenTree(actionTree());
  const map = new Map(flat.map((entry) => [entry.path, entry]));
  const screen = {width: 400, height: 800};
  const find = (type, label) => flat.find((entry) => entry.node.type === type && entry.node.label === label);
  const username = find('TextField', '用户名');
  const usernameChild = flat.find((entry) => entry.parentPath === username.path);
  const hiddenField = find('TextField', '隐藏输入');
  const button = find('Button', '登录');
  const notes = find('TextView', '备注');
  const notesChild = flat.find((entry) => entry.parentPath === notes.path);
  const search = find('SearchField', '搜索');
  const combo = find('ComboBox', '下拉');
  const secure = find('SecureTextField', '密码');
  const offscreen = find('TextView', '屏幕外输入');
  const empty = {path: null, type: null, x: null, y: null};

  assert.deepEqual(resolveTextTarget(map, username.path, screen), {path: username.path, type: 'TextField', x: 120, y: 50});
  assert.deepEqual(resolveTextTarget(map, usernameChild.path, screen), {path: username.path, type: 'TextField', x: 120, y: 50});
  assert.deepEqual(resolveTextTarget(map, notesChild.path, screen), {path: notes.path, type: 'TextView', x: 120, y: 300});
  assert.deepEqual(resolveTextTarget(map, search.path, screen), {path: search.path, type: 'SearchField', x: 120, y: 378});
  assert.deepEqual(resolveTextTarget(map, combo.path, screen), {path: combo.path, type: 'ComboBox', x: 120, y: 438});
  assert.deepEqual(resolveTextTarget(map, secure.path, screen), {path: secure.path, type: 'SecureTextField', x: 120, y: 498});

  // Also accepts the flat array returned by flattenTree.
  assert.deepEqual(resolveTextTarget(flat, username.path, screen), {path: username.path, type: 'TextField', x: 120, y: 50});

  assert.deepEqual(resolveTextTarget(map, hiddenField.path, screen), empty);
  assert.deepEqual(resolveTextTarget(map, button.path, screen), empty);
  assert.deepEqual(resolveTextTarget(map, offscreen.path, screen), empty);
  assert.deepEqual(resolveTextTarget(map, '0', screen), empty);
  assert.deepEqual(resolveTextTarget(map, '0.0.0.9.9', screen), empty);
  assert.deepEqual(resolveTextTarget(map, null, screen), empty);
  assert.deepEqual(resolveTextTarget(map, username.path, {width: 0, height: 800}), empty);
  assert.deepEqual(resolveTextTarget(null, username.path, screen), empty);
});

test('clientPointToScreen maps client pixels to logical points; clamp keeps swipes inside', () => {
  const rect = {left: 100, top: 50, width: 300, height: 600};
  const screen = {width: 400, height: 800};
  assert.deepEqual(clientPointToScreen(rect, screen, 100, 50), {x: 0, y: 0});
  assert.deepEqual(clientPointToScreen(rect, screen, 250, 350), {x: 200, y: 400});
  assert.deepEqual(clientPointToScreen(rect, screen, 400, 650), {x: 400, y: 800});
  const outside = clientPointToScreen(rect, screen, 50, 0);
  assert.ok(Math.abs(outside.x + 200 / 3) < 1e-9);
  assert.ok(Math.abs(outside.y + 200 / 3) < 1e-9);
  assert.equal(clientPointToScreen({left: 0, top: 0, width: 0, height: 10}, screen, 0, 0), null);
  assert.equal(clientPointToScreen(rect, {width: 0, height: 0}, 0, 0), null);
  assert.equal(clientPointToScreen(rect, screen, NaN, 0), null);
  assert.equal(clientPointToScreen(null, screen, 0, 0), null);

  assert.deepEqual(clampPointToScreen({x: -20, y: 900}, screen, 1), {x: 1, y: 799});
  assert.deepEqual(clampPointToScreen({x: 200, y: 400}, screen, 1), {x: 200, y: 400});
  assert.deepEqual(clampPointToScreen({x: 200, y: 400}, screen), {x: 200, y: 400});
  assert.equal(clampPointToScreen({x: NaN, y: 1}, screen, 1), null);
  assert.equal(clampPointToScreen({x: 1, y: 2}, null, 1), null);
});

test('classifyPointerGesture: tap, swipe, hold and ignored pointers', () => {
  assert.equal(GESTURE_HOLD_MS, 600);
  assert.equal(GESTURE_RIGHT_CLICK_HOLD_MS, 800);
  assert.equal(GESTURE_DRAG_THRESHOLD_PX, 8);
  assert.equal(classifyPointerGesture({button: 0, movementPx: 0, durationMs: 90, swipeDistancePoints: 0}), 'tap');
  assert.equal(classifyPointerGesture({button: 0, movementPx: 30, durationMs: 200, swipeDistancePoints: 12}), 'swipe');
  assert.equal(classifyPointerGesture({button: 0, movementPx: 30, durationMs: 50, swipeDistancePoints: 12}), 'swipe');
  assert.equal(classifyPointerGesture({button: 0, movementPx: GESTURE_DRAG_THRESHOLD_PX, durationMs: 100, swipeDistancePoints: 2}), 'swipe');
  // Moved past the drag threshold but released at (almost) the start point: no accidental tap.
  assert.equal(classifyPointerGesture({button: 0, movementPx: 30, durationMs: 100, swipeDistancePoints: 0.4}), 'none');
  assert.equal(classifyPointerGesture({button: 0, movementPx: 2, durationMs: GESTURE_HOLD_MS + 50, swipeDistancePoints: 0}), 'longPress');
  assert.equal(classifyPointerGesture({button: 0, movementPx: 2, durationMs: 700, holdFired: true}), 'none');
  assert.equal(classifyPointerGesture({button: 2, movementPx: 0, durationMs: 100}), 'none');
  assert.equal(classifyPointerGesture({button: 1, movementPx: 0, durationMs: 100}), 'none');
  assert.equal(classifyPointerGesture({button: 0, movementPx: NaN, durationMs: 100}), 'none');
  assert.equal(classifyPointerGesture({button: 0, movementPx: 0, durationMs: 599}), 'tap');
  assert.equal(classifyPointerGesture({button: 0, movementPx: 0, durationMs: 600}), 'longPress');
  assert.equal(classifyPointerGesture(), 'tap');
});

test('buildGestureRequest builds exact tap/longPress/swipe payloads and rejects invalid ones', () => {
  const screen = {width: 400, height: 800};
  const start = {x: 100.123, y: 200.456};
  const end = {x: 250.987, y: 400.012};

  assert.deepEqual(buildGestureRequest('tap', {start}), {
    kind: 'tap',
    endpoint: '/inspector/api/tap',
    body: {x: 100.12, y: 200.46},
    label: '点按',
  });

  const hold = buildGestureRequest('longPress', {start});
  assert.equal(hold.endpoint, '/inspector/api/longPress');
  assert.deepEqual(hold.body, {x: 100.12, y: 200.46, duration: 0.6});
  assert.equal(buildGestureRequest('longPress', {start, durationMs: GESTURE_RIGHT_CLICK_HOLD_MS}).body.duration, 0.8);
  assert.equal(buildGestureRequest('longPress', {start, durationMs: 1}).body.duration, 0.1);
  assert.equal(buildGestureRequest('longPress', {start, durationMs: 60000}).body.duration, 10);

  const swipe = buildGestureRequest('swipe', {start, end, durationMs: 420, screen});
  assert.equal(swipe.endpoint, '/inspector/api/swipe');
  assert.deepEqual(swipe.body, {fromX: 100.12, fromY: 200.46, toX: 250.99, toY: 400.01, duration: 0.42});
  assert.equal(buildGestureRequest('swipe', {start, end, durationMs: 0}).body.duration, 0.05);
  assert.equal(buildGestureRequest('swipe', {start, end, durationMs: 10}).body.duration, 0.05);
  assert.equal(buildGestureRequest('swipe', {start, end, durationMs: 999999}).body.duration, 10);
  // Without an explicit pointer duration the backend default is derived from distance.
  assert.equal(buildGestureRequest('swipe', {start: {x: 0, y: 0}, end: {x: 300, y: 400}}).body.duration, 0.83);
  assert.equal(buildGestureRequest('swipe', {start: {x: 0, y: 0}, end: {x: 10, y: 0}}).body.duration, 0.2);

  assert.equal(buildGestureRequest('swipe', {start: {x: 10, y: 10}, end: {x: 10.4, y: 10.4}}), null);
  assert.equal(buildGestureRequest('swipe', {start, end: {x: start.x, y: start.y}}), null);
  assert.equal(buildGestureRequest('swipe', {start, end: {x: start.x + 0.4, y: start.y + 0.4}}), null);
  assert.equal(buildGestureRequest('swipe', {start}), null);
  assert.equal(buildGestureRequest('tap', {start: {x: -1, y: 0}}), null);
  assert.equal(buildGestureRequest('tap', {start: {x: 400, y: 0}, screen}), null);
  assert.equal(buildGestureRequest('tap', {start: {x: 399.99, y: 799.99}, screen}).body.x, 399.99);
  assert.equal(buildGestureRequest('tap', {start: {x: NaN, y: 1}}), null);
  assert.equal(buildGestureRequest('longPress', {start: null}), null);
  assert.equal(buildGestureRequest('nope', {start}), null);
  assert.equal(ACTION_ENDPOINTS.tap, '/inspector/api/tap');
  assert.equal(ACTION_ENDPOINTS.longPress, '/inspector/api/longPress');
  assert.equal(ACTION_ENDPOINTS.swipe, '/inspector/api/swipe');
  assert.equal(ACTION_ENDPOINTS.text, '/inspector/api/text');
  assert.equal(ACTION_ENDPOINTS.key, '/inspector/api/key');
});

test('normalizeActionKey and buildKeyAction canonicalise supported keys', () => {
  assert.equal(normalizeActionKey('home'), 'home');
  assert.equal(normalizeActionKey('Volume-Up'), 'volume_up');
  assert.equal(normalizeActionKey('volume up'), 'volume_up');
  assert.equal(normalizeActionKey('volume_up'), 'volume_up');
  assert.equal(normalizeActionKey('volumeUp'), 'volume_up');
  assert.equal(normalizeActionKey('volumedown'), 'volume_down');
  assert.equal(normalizeActionKey('Volume Down'), 'volume_down');
  assert.equal(normalizeActionKey('Return'), 'enter');
  assert.equal(normalizeActionKey('BackSpace'), 'delete');
  assert.equal(normalizeActionKey('del'), 'delete');
  assert.equal(normalizeActionKey('power'), 'lock');
  assert.equal(normalizeActionKey('Tab'), 'tab');
  assert.equal(normalizeActionKey('Escape'), 'escape');
  assert.equal(normalizeActionKey('nope'), null);
  assert.equal(normalizeActionKey(null), null);
  assert.equal(normalizeActionKey(''), null);
  assert.equal(normalizeActionKey('   '), null);

  assert.deepEqual(buildKeyAction('home'), {ok: true, endpoint: '/inspector/api/key', body: {key: 'home'}, label: 'Home'});
  assert.deepEqual(buildKeyAction('volume-up'), {ok: true, endpoint: '/inspector/api/key', body: {key: 'volume_up'}, label: '音量 +'});
  assert.equal(buildKeyAction('volume_down').label, '音量 −');
  assert.equal(buildKeyAction('enter').body.key, 'enter');
  assert.equal(buildKeyAction('return').label, '回车');
  assert.equal(buildKeyAction('delete').label, '删除');
  assert.equal(buildKeyAction('lock').body.key, 'lock');
  const bad = buildKeyAction('what');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /不支持/);
  assert.equal(bad.body, undefined);
});

test('validateTextAction validates text, clear and target coordinates', () => {
  const screen = {width: 400, height: 800};
  assert.deepEqual(validateTextAction({text: '你好', screen}), {ok: true, body: {text: '你好', clear: false}, targeted: false});
  assert.deepEqual(validateTextAction({text: '你好', clear: true, screen}).body, {text: '你好', clear: true});
  const cleared = validateTextAction({text: '', clear: true, screen});
  assert.equal(cleared.ok, true);
  assert.deepEqual(cleared.body, {text: '', clear: true});
  assert.equal(cleared.targeted, false);
  assert.equal(validateTextAction({text: '', clear: false, screen}).ok, false);
  assert.match(validateTextAction({text: '', clear: false, screen}).error, /文本/);
  assert.equal(validateTextAction({text: null, clear: true, screen}).ok, false);
  assert.equal(validateTextAction({text: 'hi', clear: 'yes', screen}).ok, false);
  assert.equal(validateTextAction().ok, false);
  assert.equal(validateTextAction({text: 'a'.repeat(ACTION_TEXT_MAX_LENGTH), screen}).ok, true);
  assert.equal(validateTextAction({text: 'a'.repeat(ACTION_TEXT_MAX_LENGTH + 1), screen}).ok, false);
  assert.equal(ACTION_TEXT_MAX_LENGTH, 4096);

  const targeted = validateTextAction({text: 'hi', target: {x: 120, y: 50}, screen});
  assert.deepEqual(targeted, {ok: true, body: {text: 'hi', clear: false, x: 120, y: 50}, targeted: true});
  const clearedTarget = validateTextAction({text: '', clear: true, target: {x: 120, y: 50}, screen});
  assert.deepEqual(clearedTarget.body, {text: '', clear: true, x: 120, y: 50});
  assert.equal(clearedTarget.targeted, true);
  assert.deepEqual(validateTextAction({text: 'hi', target: {x: null, y: null}, screen}).body, {text: 'hi', clear: false});
  assert.equal(validateTextAction({text: 'hi', target: {x: 399.99, y: 799.99}, screen}).body.x, 399.99);

  assert.equal(validateTextAction({text: 'hi', target: {x: 400, y: 50}, screen}).ok, false);
  assert.equal(validateTextAction({text: 'hi', target: {x: -1, y: 50}, screen}).ok, false);
  // 399.999 rounds to 400, which is outside the screen: reject instead of sending it.
  assert.equal(validateTextAction({text: 'hi', target: {x: 399.999, y: 50}, screen}).ok, false);
  assert.equal(validateTextAction({text: 'hi', target: {x: 5, y: null}, screen}).ok, false);
  assert.equal(validateTextAction({text: 'hi', target: {x: '5', y: 6}, screen}).ok, false);
  assert.equal(validateTextAction({text: 'hi', target: {x: 5, y: 6}, screen: null}).ok, false);
  assert.equal(validateTextAction({text: 'hi', target: {x: 5, y: 6}}).ok, false);
  assert.equal(validateTextAction({text: 'hi', target: 'x', screen}).ok, false);
});

test('canUseActionControls keeps viewing mode strictly read-only', () => {
  assert.equal(canUseActionControls({mode: 'inspect', usable: true, busy: false}), false);
  assert.equal(canUseActionControls({mode: 'inspect', usable: true, busy: true}), false);
  assert.equal(canUseActionControls({mode: 'inspect', usable: false, busy: false}), false);
  assert.equal(canUseActionControls({mode: 'operate', usable: true, busy: false}), true);
  assert.equal(canUseActionControls({mode: 'operate', usable: true}), true);
  assert.equal(canUseActionControls({mode: 'operate', usable: false, busy: false}), false);
  assert.equal(canUseActionControls({mode: 'operate', usable: true, busy: true}), false);
  assert.equal(canUseActionControls({mode: 'unknown', usable: true, busy: false}), false);
  assert.equal(canUseActionControls(), false);
});

test('parseActionResponse handles success, WDA errors and non-JSON HTTP failures', () => {
  const success = parseActionResponse({ok: true, status: 200, text: JSON.stringify({ok: true, action: 'tap', x: 1, y: 2})});
  assert.equal(success.ok, true);
  assert.equal(success.payload.action, 'tap');

  const wdaError = parseActionResponse({
    ok: false,
    status: 400,
    statusText: 'Bad Request',
    text: JSON.stringify({value: {error: 'invalid argument', message: '坐标超出屏幕范围'}}),
  });
  assert.equal(wdaError.ok, false);
  assert.equal(wdaError.message, '坐标超出屏幕范围');

  const wdaErrorOnOk = parseActionResponse({
    ok: true,
    status: 200,
    text: JSON.stringify({value: {error: 'unknown error', message: '需要先聚焦输入框'}}),
  });
  assert.equal(wdaErrorOnOk.ok, false);
  assert.equal(wdaErrorOnOk.message, '需要先聚焦输入框');

  const html = parseActionResponse({ok: false, status: 502, statusText: 'Bad Gateway', text: '<html>bad gateway</html>'});
  assert.equal(html.ok, false);
  assert.match(html.message, /HTTP 502/);
  assert.doesNotMatch(html.message, /<html>/);
  assert.match(parseActionResponse({ok: false, status: 400, text: ''}).message, /HTTP 400/);
  assert.match(parseActionResponse({ok: false, text: 'proxy timeout'}).message, /操作失败/);

  const empty = parseActionResponse({ok: true, status: 200, text: ''});
  assert.equal(empty.ok, false);
  assert.match(empty.message, /JSON/);
  const badJson = parseActionResponse({ok: true, status: 200, text: 'not json'});
  assert.equal(badJson.ok, false);
  const notOk = parseActionResponse({ok: true, status: 200, text: JSON.stringify({ok: false, message: '设备忙'})});
  assert.equal(notOk.ok, false);
  assert.match(notOk.message, /设备忙/);
  const textSuccess = parseActionResponse({
    ok: true,
    status: 200,
    text: JSON.stringify({ok: true, action: 'text', textLength: 3, clear: false, targeted: true}),
  });
  assert.equal(textSuccess.ok, true);
  assert.equal(textSuccess.payload.textLength, 3);
});

test('redactSensitiveText removes echoed user input from error messages', () => {
  assert.equal(redactSensitiveText('无法输入 secret123 到输入框', 'secret123'), '无法输入 ••• 到输入框');
  assert.equal(redactSensitiveText('a.b a.b', 'a.b'), '••• •••');
  assert.equal(redactSensitiveText('nothing to redact', ''), 'nothing to redact');
  assert.equal(redactSensitiveText('', 'x'), '');
  assert.equal(redactSensitiveText(null, 'x'), '');
  assert.equal(redactSensitiveText('保留原文', null), '保留原文');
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
/* Live interaction responsiveness                                     */
/* ------------------------------------------------------------------ */

test('hashScreenshotBytes fingerprints bytes deterministically without crypto.subtle', () => {
  const first = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const same = new Uint8Array(first);
  const changed = new Uint8Array(first);
  changed[changed.length - 1] = 0xff;
  assert.equal(hashScreenshotBytes(first), hashScreenshotBytes(same));
  assert.notEqual(hashScreenshotBytes(first), hashScreenshotBytes(changed));
  assert.notEqual(hashScreenshotBytes(new Uint8Array([1, 2, 3])), hashScreenshotBytes(new Uint8Array([1, 2, 3, 0])));
  assert.equal(hashScreenshotBytes(first.buffer), hashScreenshotBytes(first));
  const offsetView = new Uint8Array(first.buffer, 1, 5);
  assert.equal(hashScreenshotBytes(offsetView), hashScreenshotBytes(new Uint8Array([...offsetView])));
  assert.equal(hashScreenshotBytes(null), '');
  assert.equal(hashScreenshotBytes('png'), '');
  assert.match(hashScreenshotBytes(first), /^\d+:[0-9a-f]{8}:[0-9a-f]{8}$/);
});

test('hashBase64Image matches hashScreenshotBytes for the same PNG bytes', () => {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 250, 251, 252, 253]);
  const base64 = Buffer.from(bytes).toString('base64');
  assert.equal(hashBase64Image(base64), hashScreenshotBytes(bytes));
  assert.notEqual(hashBase64Image(base64), hashScreenshotBytes(new Uint8Array([1, 2, 3])));
  assert.equal(hashBase64Image(''), '');
  assert.equal(hashBase64Image('not base64 !!!'), '');
  assert.equal(hashBase64Image(null), '');
});

test('shouldStopLivePreview stops on failure, stable frames, no-change grace, and hard limits', () => {
  assert.equal(shouldStopLivePreview({startedAt: 100, now: 1000}), false);
  assert.equal(shouldStopLivePreview({startedAt: 0, now: 4500}), true);
  assert.equal(shouldStopLivePreview({startedAt: NaN, now: 0}), true);
  assert.equal(shouldStopLivePreview({startedAt: 0, now: 100, postDone: true, postSucceeded: false}), true);
  // Wait for two identical frames after a visual change before stopping.
  assert.equal(shouldStopLivePreview({startedAt: 0, now: 1000, postDone: true, postSucceeded: true, postDoneAt: 900, changed: true, stableFrames: 1}), false);
  assert.equal(shouldStopLivePreview({startedAt: 0, now: 1200, postDone: true, postSucceeded: true, postDoneAt: 900, changed: true, stableFrames: 2}), true);
  // No visual change: leave a short grace window after the POST, then stop.
  assert.equal(shouldStopLivePreview({startedAt: 0, now: 1100, postDone: true, postSucceeded: true, postDoneAt: 900, changed: false, stableFrames: 5}), false);
  assert.equal(shouldStopLivePreview({startedAt: 0, now: 1200, postDone: true, postSucceeded: true, postDoneAt: 900, changed: false, stableFrames: 5}), true);
  // A continuously changing screen cannot keep the watcher alive forever.
  assert.equal(shouldStopLivePreview({startedAt: 0, now: 2600, postDone: true, postSucceeded: true, postDoneAt: 900, changed: true, stableFrames: 0}), false);
  assert.equal(shouldStopLivePreview({startedAt: 0, now: 2700, postDone: true, postSucceeded: true, postDoneAt: 900, changed: true, stableFrames: 0}), true);
  assert.equal(shouldStopLivePreview({startedAt: 0, now: 1000, postDone: true, postSucceeded: true, postDoneAt: null, changed: true, stableFrames: 2}), true);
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
    // Inherit stdio so the check also works in sandboxes that block piped child processes.
    {stdio: 'inherit'}
  );
  assert.equal(result.status, 0, result.error ? result.error.message : 'build-inspector-assets.mjs --check failed');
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

test('inspector HTML exposes the mode switch and compact action controls', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const {fileURLToPath} = await import('node:url');
  const inspectorDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'WebDriverAgentLib', 'Inspector');
  const html = fs.readFileSync(path.join(inspectorDir, 'index.html'), 'utf8');
  const requiredIds = [
    'stage-panel',
    'mode-inspect',
    'mode-operate',
    'text-action-form',
    'action-text',
    'action-clear',
    'action-send-text',
    'key-home',
    'key-volume-up',
    'key-volume-down',
    'key-enter',
    'key-delete',
    'action-target',
    'action-status',
    'stage-hint',
    'stage-mode-badge',
    'stage-busy',
    'gesture-origin',
    'gesture-line',
    'screenshot-overlay',
  ];
  for (const id of requiredIds) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  }
  // Inspection is the default mode; both mode buttons expose their state.
  assert.match(html, /id="stage-panel"[^>]*data-mode="inspect"/);
  assert.match(html, /id="mode-inspect"[^>]*aria-pressed="true"[^>]*>[\s\S]*?<span>查看<\/span>/);
  assert.match(html, /id="mode-operate"[^>]*aria-pressed="false"[^>]*>[\s\S]*?<span>交互<\/span>/);
  // The viewing mode and the interaction mode are labelled separately.
  assert.match(html, /class="mode-switch"[^>]*aria-label="查看或交互模式"/);
  assert.match(html, /id="stage-mode-badge"[\s\S]*?交互模式 · 手势将发送到设备/);
  assert.match(html, /id="mode-inspect"[^>]*title="查看模式：/);
  assert.match(html, /id="mode-operate"[^>]*title="交互模式：/);
  // Action controls start disabled: viewing mode is read-only until the user
  // switches to interaction mode (and a usable snapshot exists).
  assert.match(html, /id="action-text"[^>]*disabled/);
  assert.match(html, /id="action-clear"[^>]*disabled/);
  assert.match(html, /id="action-send-text"[^>]*disabled/);
  assert.match(html, /id="action-text"[^>]*maxlength="4096"/);
  // Key buttons use the five contract IDs and canonical keys.
  const keys = [
    ['key-home', 'home'],
    ['key-volume-up', 'volume_up'],
    ['key-volume-down', 'volume_down'],
    ['key-enter', 'enter'],
    ['key-delete', 'delete'],
  ];
  for (const [id, key] of keys) {
    assert.match(html, new RegExp(`id="${id}"[^>]*data-action-key="${key}"[^>]*disabled`), `${id} must map to ${key} and start disabled`);
  }
});

test('inspector JS uses the contract action endpoints and no unsafe HTML sinks', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const {fileURLToPath} = await import('node:url');
  const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'WebDriverAgentLib', 'Inspector', 'inspector.js');
  const source = fs.readFileSync(scriptPath, 'utf8');
  for (const endpoint of Object.values(ACTION_ENDPOINTS)) {
    assert.ok(source.includes(endpoint), `inspector.js must use ${endpoint}`);
  }
  assert.ok(source.includes(SCREENSHOT_ENDPOINT), 'inspector.js must use the live screenshot endpoint');
  assert.ok(
    source.includes('fetchImpl(`${SCREENSHOT_ENDPOINT}?ts=${Date.now()}`'),
    'live preview must fetch the screenshot endpoint',
  );
  assert.match(source, /requestPreviewScreenshot/);
  assert.match(source, /watchLiveScreenshots/);
  assert.match(source, /shouldStopLivePreview/);
  assert.match(source, /setActiveImageLayer/);
  assert.match(source, /screenshotOverlay/);
  assert.match(source, /\.decode\(\)/);
  assert.match(source, /HOME_REFRESH_DELAY_MS/);
  assert.match(source, /startActionRefresh/);
  assert.match(source, /watchDone/);
  assert.doesNotMatch(source, /ACTION_SETTLE_MS/, 'actions must not wait for a fixed settle before refreshing');
  assert.match(source, /method:\s*'POST'/);
  assert.match(source, /Content-Type':\s*'application\/json'/);
  assert.match(source, /setPointerCapture/);
  assert.match(source, /releasePointerCapture/);
  assert.match(source, /contextmenu/);
  // Viewing mode is read-only: the UI gate helper and handler-level guards are both present.
  assert.match(source, /canUseActionControls\(\{mode: state\.mode, usable, busy\}\)/);
  assert.ok((source.match(/state\.mode !== 'operate'/g) || []).length >= 4, 'text/key/gesture handlers must guard interaction mode');
  assert.match(source, /查看模式（只读）/);
  assert.doesNotMatch(source, /\.innerHTML\s*=/);
  assert.doesNotMatch(source, /\.outerHTML\s*=/);
  assert.doesNotMatch(source, /insertAdjacentHTML\s*\(|document\.write\s*\(/);
});

test('WDA backend registers the exact inspector action routes without requiring a session', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const {fileURLToPath} = await import('node:url');
  const commandsPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'WebDriverAgentLib',
    'Commands',
    'FBDebugCommands.m',
  );
  const source = fs.readFileSync(commandsPath, 'utf8');
  const handlers = {
    '/inspector/api/tap': 'handleInspectorTap:',
    '/inspector/api/longPress': 'handleInspectorLongPress:',
    '/inspector/api/swipe': 'handleInspectorSwipe:',
    '/inspector/api/text': 'handleInspectorText:',
    '/inspector/api/key': 'handleInspectorKey:',
  };
  for (const [endpoint, handler] of Object.entries(handlers)) {
    assert.ok(
      source.includes(`POST:@"${endpoint}"].withoutSession`),
      `backend must register POST ${endpoint} as a session-less route`,
    );
    assert.ok(source.includes(handler), `backend must implement ${handler}`);
  }
  assert.equal(
    Object.keys(handlers).sort().join(','),
    Object.values(ACTION_ENDPOINTS).sort().join(','),
    'frontend and backend endpoint lists must stay in sync',
  );
  assert.ok(source.includes('[application fb_inspectorTree]'), 'inspector snapshot must use the fast inspector tree');
  assert.ok(
    source.includes('result = [application fb_tree:excludedAttributes];'),
    '/source must keep using the generic fb_tree path',
  );
});
