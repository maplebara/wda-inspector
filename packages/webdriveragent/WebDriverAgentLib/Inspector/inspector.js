/**
 * WDA Inspector — browser-side UI logic.
 *
 * The module has two layers:
 *   1. Pure, DOM-free helpers (normalisation, flattening, search, hit testing, …)
 *      exported for unit tests and for reuse by other tooling.
 *   2. A dependency-free DOM application that is initialised only when a
 *      `document` exists and the inspector markup is present.
 *
 * Security notes:
 *   - API data is only ever written with textContent / DOM APIs. Nothing from
 *     the snapshot (or a WDA error) is passed to innerHTML / insertAdjacentHTML.
 *   - Overlay geometry is applied through CSSOM (`el.style.left = …`), not via
 *     inline style attributes, so a `style-src 'self'` CSP is respected.
 *   - Screenshot data is validated (whitelisted MIME type, Base64 charset) before
 *     being used in a data: URL.
 */

export const SNAPSHOT_ENDPOINT = '/inspector/api/snapshot';
export const SCREENSHOT_ENDPOINT = '/inspector/api/screenshot.png';
export const REQUEST_TIMEOUT_MS = 35000;

const MAX_TREE_NODES = 50000;
const MAX_TREE_DEPTH = 512;
const MAX_EXTRA_DEPTH = 12;
const MAX_EXTRA_ARRAY = 200;
const MAX_MESSAGE_LENGTH = 800;
const DEFAULT_EXPAND_DEPTH = 3;

const TREE_ROW_HEIGHT = 30;
const TREE_OVERSCAN = 6;
// Trees up to this many visible rows are rendered in full so every row is in
// the DOM (predictable scrolling, focus and testability). Larger trees switch
// to windowed rendering to stay responsive with thousands of nodes.
const FULL_RENDER_LIMIT = 400;
const STAGE_PAD_X = 50;
const STAGE_PAD_Y = 58;
const MAX_FIT_SCALE = 1.5;
const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5];
const DRAGON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const OWN = Object.prototype.hasOwnProperty;

const SEARCH_FIELDS = ['type', 'label', 'name', 'value', 'rawIdentifier'];
const SUMMARY_FIELDS = ['label', 'name', 'value', 'rawIdentifier'];
const DETAIL_KEY_ORDER = [
  'type',
  'rawIdentifier',
  'identifier',
  'label',
  'name',
  'value',
  'placeholderValue',
  'traits',
  'nativeFrame',
  'minValue',
  'maxValue',
  'customActions',
  'isVisible',
  'isEnabled',
  'isFocused',
  'isAccessible',
  'isSelected',
  'isNativeAccessibilityElement',
];

const BOOLEAN_FIELD_KEYS = new Set([
  'isVisible',
  'isEnabled',
  'isFocused',
  'isAccessible',
  'isSelected',
  'isNativeAccessibilityElement',
  'isHittable',
  'enabled',
  'visible',
  'focused',
  'accessible',
  'selected',
]);

const FIELD_LABELS = {
  type: '类型',
  rawIdentifier: '原始标识',
  identifier: '标识符',
  label: '标签',
  name: '名称',
  value: '值',
  placeholderValue: '占位文本',
  traits: '特征',
  nativeFrame: '原生边框',
  minValue: '最小值',
  maxValue: '最大值',
  customActions: '自定义操作',
  isVisible: '是否可见',
  isEnabled: '是否启用',
  isFocused: '是否聚焦',
  isAccessible: '是否可访问',
  isSelected: '是否选中',
  isNativeAccessibilityElement: '原生可访问元素',
  isHittable: '是否可命中',
  enabled: '启用',
  visible: '可见',
  focused: '聚焦',
  accessible: '可访问',
  selected: '选中',
};

const TYPE_TONE_MAP = {
  button: 'action',
  switch: 'action',
  link: 'action',
  slider: 'action',
  stepper: 'action',
  segmentedcontrol: 'action',
  picker: 'action',
  pickerwheel: 'action',
  menuitem: 'action',
  menubutton: 'action',
  tab: 'action',
  radiobutton: 'action',
  checkbox: 'action',
  toggle: 'action',
  statictext: 'text',
  textfield: 'text',
  securetextfield: 'text',
  searchfield: 'text',
  textview: 'text',
  combobox: 'text',
  image: 'media',
  icon: 'media',
  map: 'media',
  video: 'media',
  webview: 'media',
  drawing: 'media',
  application: 'system',
  window: 'system',
  alert: 'system',
  sheet: 'system',
  popover: 'system',
  other: 'container',
  cell: 'container',
  table: 'container',
  collectionview: 'container',
  scrollview: 'container',
  tablecell: 'container',
  collectionviewcell: 'container',
  toolbar: 'container',
  navigationbar: 'container',
  tabbar: 'container',
  statusbar: 'container',
};

const BACKGROUND_TYPES = new Set(['application', 'window', 'other']);

const MIME_TYPES = {
  'image/png': 'image/png',
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/webp': 'image/webp',
  'image/gif': 'image/gif',
};

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export class SnapshotError extends Error {
  constructor(message, code = 'SNAPSHOT_INVALID') {
    super(message);
    this.name = 'SnapshotError';
    this.code = code;
  }
}

class InspectorRequestError extends Error {
  constructor(message, {code = 'REQUEST_FAILED', status = null} = {}) {
    super(message);
    this.name = 'InspectorRequestError';
    this.code = code;
    this.status = status;
  }
}

/* -------------------------------------------------------------------------- */
/* Small pure helpers                                                         */
/* -------------------------------------------------------------------------- */

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toFiniteNumber(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function primitiveText(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return String(value);
  return '';
}

function isEmptyValue(value) {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  if (isRecord(value)) return Object.keys(value).length === 0;
  return false;
}

function normalizeTypeName(type) {
  let text = typeof type === 'string' ? type.trim() : '';
  if (!text) return '';
  text = text.replace(/^XCUIElementType/i, '');
  return text.toLowerCase();
}

/* -------------------------------------------------------------------------- */
/* Node interpretation                                                        */
/* -------------------------------------------------------------------------- */

/**
 * WDA omits flags on some nodes and may encode booleans as either "true"/"false"
 * or "1"/"0" strings (the real `fb_tree` output uses the latter). Treat both
 * encodings and real booleans/numbers consistently. A missing `isVisible` is
 * treated as visible so partial trees remain inspectable.
 */
const TRUE_FLAG_STRINGS = new Set(['true', '1', 'yes', 'on']);
const FALSE_FLAG_STRINGS = new Set(['false', '0', 'no', 'off']);

export function isNodeVisible(node) {
  if (!isRecord(node)) return false;
  const value = node.isVisible;
  if (value === undefined || value === null || value === '') return true;
  return !flagIsFalse(value);
}

function flagIsTrue(value) {
  if (value === true) return true;
  if (typeof value === 'number') return Number.isFinite(value) && value !== 0;
  if (typeof value === 'string') return TRUE_FLAG_STRINGS.has(value.trim().toLowerCase());
  return false;
}

function flagIsFalse(value) {
  if (value === false) return true;
  if (typeof value === 'number') return value === 0;
  if (typeof value === 'string') return FALSE_FLAG_STRINGS.has(value.trim().toLowerCase());
  return false;
}

/** True for WDA accessibility flags encoded as "true"/"1" or boolean/number truthy values. */
export function isNodeAccessible(node) {
  return isRecord(node) && flagIsTrue(node.isAccessible);
}

/** Application / Window are only selected when nothing else contains the point. */
export function isContainerNode(node) {
  if (!isRecord(node)) return false;
  return normalizeTypeName(node.type) === 'application' || normalizeTypeName(node.type) === 'window';
}

/**
 * UI-only notion of "blank" for pointer interaction on the screenshot. A
 * non-accessible Application / Window / Other wrapper is structural chrome, not
 * a control: hovering it shows no box and clicking it clears the selection.
 * Such nodes remain fully selectable from the tree and `hitTest()` still
 * returns them as a last-resort candidate, as required by the hit-test contract.
 */
export function isBackgroundNode(node) {
  if (!isRecord(node)) return true;
  if (isNodeAccessible(node)) return false;
  return BACKGROUND_TYPES.has(normalizeTypeName(node.type));
}

/** `XCUIElementTypeButton` → `Button` (the raw type stays visible on hover/title/details). */
export function getDisplayType(type) {
  if (typeof type !== 'string') return 'Unknown';
  const trimmed = type.trim();
  if (!trimmed) return 'Unknown';
  const stripped = trimmed.replace(/^XCUIElementType/i, '').trim();
  return stripped || 'Unknown';
}

export function getTypeTone(type) {
  return TYPE_TONE_MAP[normalizeTypeName(type)] || 'neutral';
}

function formatMatchedField(field, text) {
  if (field === 'rawIdentifier') return `id: ${text}`;
  if (field === 'placeholderValue') return `hint: ${text}`;
  return text;
}

/**
 * Compact one-line row/tag summary. During a search, the first matching field
 * (label → name → value → rawIdentifier) is preferred so the reason for the
 * match is visible in the row.
 */
export function getNodeSummary(node, query = '') {
  if (!isRecord(node)) return '';
  const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (q) {
    for (const field of SUMMARY_FIELDS) {
      const text = primitiveText(node[field]);
      if (text && text.toLowerCase().includes(q)) return formatMatchedField(field, text);
    }
  }
  for (const field of ['label', 'name', 'value']) {
    const text = primitiveText(node[field]);
    if (text) return text;
  }
  const identifier = primitiveText(node.rawIdentifier);
  if (identifier) return formatMatchedField('rawIdentifier', identifier);
  const placeholder = primitiveText(node.placeholderValue);
  if (placeholder) return formatMatchedField('placeholderValue', placeholder);
  return '';
}

/** Title for the details panel; falls back to a neutral placeholder. */
export function getNodeTitle(node) {
  if (!isRecord(node)) return '未命名控件';
  for (const field of ['label', 'name', 'value', 'rawIdentifier']) {
    const text = primitiveText(node[field]);
    if (text) return text;
  }
  return '未命名控件';
}

export function nodeMatchesQuery(node, query) {
  if (!isRecord(node)) return false;
  const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!q) return false;
  for (const field of SEARCH_FIELDS) {
    const text = primitiveText(node[field]);
    if (text && text.toLowerCase().includes(q)) return true;
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* Paths, flattening & statistics                                             */
/* -------------------------------------------------------------------------- */

/** Dot-separated child-index path, e.g. root "0" → child "0.1" → "0.1.3". */
export function getAncestorPaths(path) {
  if (typeof path !== 'string' || !path) return [];
  const parts = path.split('.');
  const ancestors = [];
  for (let length = 1; length < parts.length; length += 1) {
    ancestors.push(parts.slice(0, length).join('.'));
  }
  return ancestors;
}

export function getParentPath(path) {
  if (typeof path !== 'string') return null;
  const dot = path.lastIndexOf('.');
  return dot === -1 ? null : path.slice(0, dot);
}

/**
 * Pre-order flattening into stable, serialisable records.
 * @returns {Array<{path:string,parentPath:string|null,depth:number,index:number,order:number,node:object,childCount:number}>}
 */
export function flattenTree(tree) {
  const flat = [];
  if (!isRecord(tree)) return flat;
  const stack = [{node: tree, path: '0', parentPath: null, depth: 0, index: 0}];
  while (stack.length > 0) {
    const entry = stack.pop();
    const children = Array.isArray(entry.node.children) ? entry.node.children : [];
    flat.push({
      path: entry.path,
      parentPath: entry.parentPath,
      depth: entry.depth,
      index: entry.index,
      order: flat.length,
      node: entry.node,
      childCount: children.length,
    });
    for (let childIndex = children.length - 1; childIndex >= 0; childIndex -= 1) {
      const child = children[childIndex];
      if (!isRecord(child)) continue;
      stack.push({
        node: child,
        path: `${entry.path}.${childIndex}`,
        parentPath: entry.path,
        depth: entry.depth + 1,
        index: childIndex,
      });
    }
  }
  return flat;
}

/** Counts nodes, visible nodes and max depth (root = depth 0). */
export function computeStats(tree) {
  if (!isRecord(tree)) return {nodes: 0, visible: 0, maxDepth: 0};
  let nodes = 0;
  let visible = 0;
  let maxDepth = 0;
  const stack = [{node: tree, depth: 0}];
  while (stack.length > 0) {
    const entry = stack.pop();
    const node = entry.node;
    if (!isRecord(node)) continue;
    nodes += 1;
    if (isNodeVisible(node)) visible += 1;
    if (entry.depth > maxDepth) maxDepth = entry.depth;
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) {
      if (isRecord(child)) stack.push({node: child, depth: entry.depth + 1});
    }
  }
  return {nodes, visible, maxDepth};
}

/* -------------------------------------------------------------------------- */
/* Search & tree view                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Case-insensitive substring search over type / label / name / value /
 * rawIdentifier, in document order. Empty queries return [].
 * @param {ReturnType<typeof flattenTree>} flatNodes
 * @param {string} query
 * @param {{includeInvisible?: boolean}} [options]
 */
export function searchNodes(flatNodes, query, options = {}) {
  if (!Array.isArray(flatNodes)) return [];
  const q = typeof query === 'string' ? query.trim() : '';
  if (!q) return [];
  const includeInvisible = options.includeInvisible !== false;
  const results = [];
  for (const flat of flatNodes) {
    if (!flat || !isRecord(flat.node)) continue;
    if (!includeInvisible && !isNodeVisible(flat.node)) continue;
    if (nodeMatchesQuery(flat.node, q)) results.push(flat);
  }
  return results;
}

/** Paths that should start expanded: nodes at depth 0..maxDepth (children visible through depth maxDepth+1). */
export function getDefaultExpandedPaths(flatNodes, maxDepth = DEFAULT_EXPAND_DEPTH) {
  const expanded = new Set();
  if (!Array.isArray(flatNodes)) return expanded;
  for (const flat of flatNodes) {
    if (flat && flat.childCount > 0 && flat.depth <= maxDepth) expanded.add(flat.path);
  }
  return expanded;
}

/**
 * Rows visible in the tree for the current view state.
 *
 *  - normal: every node whose ancestors are expanded; invisible nodes are
 *    removed when hideInvisible=true (their visible descendants stay reachable).
 *  - search: only matching nodes plus all of their ancestors, in document
 *    order. Ancestors are retained (and treated as expanded by the renderer)
 *    regardless of their own visibility so the matches stay reachable.
 *
 * @param {ReturnType<typeof flattenTree>} flatNodes
 * @param {{expanded?: Set<string>, query?: string, hideInvisible?: boolean}} [view]
 */
export function buildTreeRows(flatNodes, view = {}) {
  if (!Array.isArray(flatNodes)) return [];
  const query = typeof view.query === 'string' ? view.query.trim() : '';
  const hideInvisible = view.hideInvisible === true;
  if (query) {
    const matches = searchNodes(flatNodes, query, {includeInvisible: !hideInvisible});
    const keep = new Set();
    for (const match of matches) {
      keep.add(match.path);
      for (const ancestor of getAncestorPaths(match.path)) keep.add(ancestor);
    }
    return flatNodes.filter((flat) => flat && keep.has(flat.path));
  }
  const expanded = view.expanded instanceof Set ? view.expanded : new Set(Array.isArray(view.expanded) ? view.expanded : []);
  const reachable = new Set();
  const rows = [];
  for (const flat of flatNodes) {
    if (!flat) continue;
    const parentReachable = flat.parentPath === null || (reachable.has(flat.parentPath) && expanded.has(flat.parentPath));
    if (!parentReachable) continue;
    reachable.add(flat.path);
    if (hideInvisible && !isNodeVisible(flat.node)) continue;
    rows.push(flat);
  }
  return rows;
}

/* -------------------------------------------------------------------------- */
/* Geometry & hit testing                                                     */
/* -------------------------------------------------------------------------- */

/** Intersection of a logical rect with the logical screen; null when nothing is visible. */
export function clipRectToScreen(rect, screen) {
  if (!isRecord(rect) || !isRecord(screen)) return null;
  const sw = toFiniteNumber(screen.width);
  const sh = toFiniteNumber(screen.height);
  if (sw === null || sh === null || sw <= 0 || sh <= 0) return null;
  const x = toFiniteNumber(rect.x);
  const y = toFiniteNumber(rect.y);
  const width = toFiniteNumber(rect.width);
  const height = toFiniteNumber(rect.height);
  if (x === null || y === null || width === null || height === null) return null;
  if (width <= 0 || height <= 0) return null;
  const left = Math.max(0, x);
  const top = Math.max(0, y);
  const right = Math.min(sw, x + width);
  const bottom = Math.min(sh, y + height);
  if (right <= left || bottom <= top) return null;
  return {x: left, y: top, width: right - left, height: bottom - top};
}

function compareHitCandidates(a, b, areas) {
  if (a.depth !== b.depth) return b.depth - a.depth; // deeper first
  const areaA = areas.get(a);
  const areaB = areas.get(b);
  if (areaA !== areaB) return areaA - areaB; // smaller area first
  return b.order - a.order; // later in document order first
}

/**
 * Hit test in iOS logical points.
 *
 * Layering (documented so it can be asserted in unit tests):
 *   1. Candidate = visible node with a positive-size rect containing the point
 *      (left/top inclusive, right/bottom exclusive) inside the logical screen.
 *   2. Application / Window are fallback-only: if any non-container candidate
 *      exists, containers are removed from the pool entirely.
 *   3. Inside the pool, nodes with `isAccessible === "true"` are preferred; if
 *      none exist, every visible candidate in the pool is eligible (decorative
 *      StaticText / Image and similar fallbacks).
 *   4. Among the remaining candidates: deeper depth, then smaller area, then
 *      later document order.
 *
 * Note: the browser UI additionally treats non-accessible Other wrappers as
 * "blank" for pointer interaction (see isBackgroundNode); that is a UI choice
 * on top of this pure function. `hitTest` itself returns such a node when it is
 * the best available candidate.
 *
 * @param {ReturnType<typeof flattenTree>} flatNodes
 * @param {{width:number,height:number}} screen logical screen size
 * @param {number} x logical point x
 * @param {number} y logical point y
 */
export function hitTest(flatNodes, screen, x, y) {
  if (!Array.isArray(flatNodes) || !isRecord(screen)) return null;
  const sw = toFiniteNumber(screen.width);
  const sh = toFiniteNumber(screen.height);
  if (sw === null || sh === null || sw <= 0 || sh <= 0) return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  // The pointer must be on the screenshot. Right/bottom edges are exclusive.
  if (x < 0 || y < 0 || x >= sw || y >= sh) return null;

  const all = [];
  const nonContainers = [];
  const areas = new Map();
  for (const flat of flatNodes) {
    if (!flat || !isRecord(flat.node)) continue;
    const node = flat.node;
    if (!isNodeVisible(node)) continue;
    const rect = node.rect;
    if (!isRecord(rect)) continue;
    const rx = toFiniteNumber(rect.x);
    const ry = toFiniteNumber(rect.y);
    const rw = toFiniteNumber(rect.width);
    const rh = toFiniteNumber(rect.height);
    if (rx === null || ry === null || rw === null || rh === null) continue;
    if (rw <= 0 || rh <= 0) continue;
    if (!(x >= rx && x < rx + rw && y >= ry && y < ry + rh)) continue;
    all.push(flat);
    areas.set(flat, rw * rh);
    if (!isContainerNode(node)) nonContainers.push(flat);
  }
  const pool = nonContainers.length > 0 ? nonContainers : all;
  if (pool.length === 0) return null;
  const accessible = pool.filter((flat) => isNodeAccessible(flat.node));
  const finalPool = accessible.length > 0 ? accessible : pool;
  let best = null;
  for (const flat of finalPool) {
    if (best === null || compareHitCandidates(flat, best, areas) < 0) best = flat;
  }
  return best;
}

/* -------------------------------------------------------------------------- */
/* Copy payload                                                               */
/* -------------------------------------------------------------------------- */

/**
 * JSON-friendly copy payload for a flat node: all own attributes except
 * `children`, augmented with `path`, `depth` and `childrenCount`.
 */
export function buildCopyPayload(flatNode) {
  const payload = {};
  const node = flatNode && isRecord(flatNode.node) ? flatNode.node : {};
  for (const key of Object.keys(node)) {
    if (key === 'children' || DRAGON_KEYS.has(key)) continue;
    payload[key] = node[key];
  }
  payload.path = flatNode ? flatNode.path : null;
  payload.depth = flatNode ? flatNode.depth : null;
  payload.childrenCount = flatNode ? flatNode.childCount : 0;
  return payload;
}

export function serializeNodeJson(flatNode) {
  return JSON.stringify(buildCopyPayload(flatNode), null, 2);
}

/* -------------------------------------------------------------------------- */
/* Error extraction & snapshot normalisation                                  */
/* -------------------------------------------------------------------------- */

function cleanMessage(value) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/\r\n?/g, '\n').trim();
  if (!text) return '';
  return text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH)}…` : text;
}

/**
 * Extracts a human-readable message from a WDA error payload, e.g.
 * `{value:{error:"unknown error",message:"…",traceback:"…"}}` → "…".
 * Falls back to payload.message / payload.error and finally `fallback`.
 */
export function extractErrorMessage(payload, fallback = '请求失败') {
  if (isRecord(payload)) {
    const candidates = [];
    if (isRecord(payload.value)) {
      candidates.push(payload.value.message, payload.value.error);
    } else if (typeof payload.value === 'string') {
      candidates.push(payload.value);
    }
    candidates.push(payload.message);
    if (typeof payload.error === 'string') candidates.push(payload.error);
    else if (isRecord(payload.error)) candidates.push(payload.error.message, payload.error.error);
    for (const candidate of candidates) {
      const message = cleanMessage(candidate);
      if (message) return message;
    }
  }
  return fallback;
}

function cloneExtraValue(value, depth = 0) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') return Number.isFinite(value) ? value : null;
  if (type !== 'object') return undefined;
  if (depth >= MAX_EXTRA_DEPTH) return undefined;
  if (Array.isArray(value)) {
    const result = [];
    const limit = Math.min(value.length, MAX_EXTRA_ARRAY);
    for (let index = 0; index < limit; index += 1) {
      const cloned = cloneExtraValue(value[index], depth + 1);
      if (cloned !== undefined) result.push(cloned);
    }
    return result;
  }
  if (!isRecord(value)) return undefined;
  const result = {};
  for (const key of Object.keys(value)) {
    if (DRAGON_KEYS.has(key)) continue;
    const cloned = cloneExtraValue(value[key], depth + 1);
    if (cloned !== undefined) result[key] = cloned;
  }
  return result;
}

function normalizeRect(rawRect) {
  if (!isRecord(rawRect)) return null;
  return {
    x: toFiniteNumber(rawRect.x) ?? 0,
    y: toFiniteNumber(rawRect.y) ?? 0,
    width: toFiniteNumber(rawRect.width) ?? 0,
    height: toFiniteNumber(rawRect.height) ?? 0,
  };
}

function normalizeTree(rawTree) {
  if (!isRecord(rawTree)) return null;
  let count = 0;
  const visiting = new WeakSet();

  function makeNode(raw, depth) {
    if (!isRecord(raw)) return null;
    if (visiting.has(raw)) throw new SnapshotError('控件树包含循环引用，无法显示', 'TREE_CYCLE');
    if (depth > MAX_TREE_DEPTH) throw new SnapshotError('控件树层级过深，无法显示', 'TREE_TOO_DEEP');
    if (count >= MAX_TREE_NODES) throw new SnapshotError(`控件树节点数量超过上限（${MAX_TREE_NODES}），无法显示`, 'TREE_TOO_LARGE');
    visiting.add(raw);
    count += 1;
    const node = {};
    for (const key of Object.keys(raw)) {
      if (key === 'children' || DRAGON_KEYS.has(key)) continue;
      if (key === 'rect') {
        const rect = normalizeRect(raw.rect);
        if (rect) node.rect = rect;
        continue;
      }
      if (key === 'type') {
        node.type = typeof raw.type === 'string' && raw.type.trim() !== '' ? raw.type : 'Unknown';
        continue;
      }
      const cloned = cloneExtraValue(raw[key]);
      if (cloned !== undefined) node[key] = cloned;
    }
    if (typeof node.type !== 'string' || node.type.trim() === '') node.type = 'Unknown';
    const rawChildren = Array.isArray(raw.children) ? raw.children : [];
    const children = [];
    for (const rawChild of rawChildren) {
      const child = makeNode(rawChild, depth + 1);
      if (child) children.push(child);
    }
    node.children = children;
    visiting.delete(raw);
    return node;
  }

  return makeNode(rawTree, 0);
}

function normalizeScreenshot(rawScreenshot) {
  if (!isRecord(rawScreenshot)) return {screenshot: null, invalid: false};
  const rawBase64 = typeof rawScreenshot.base64 === 'string' ? rawScreenshot.base64.trim() : '';
  if (!rawBase64) return {screenshot: null, invalid: false};
  const base64 = rawBase64.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').replace(/\s+/g, '');
  if (!base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4 === 1) {
    return {screenshot: null, invalid: true};
  }
  const rawMime = typeof rawScreenshot.mimeType === 'string' ? rawScreenshot.mimeType.trim().toLowerCase() : '';
  const mimeType = MIME_TYPES[rawMime] || 'image/png';
  const width = toFiniteNumber(rawScreenshot.width);
  const height = toFiniteNumber(rawScreenshot.height);
  return {
    screenshot: {
      mimeType,
      width: width !== null && width > 0 ? width : 0,
      height: height !== null && height > 0 ? height : 0,
      base64,
    },
    invalid: false,
  };
}

function normalizeApplication(rawApp) {
  if (!isRecord(rawApp)) return {name: null, bundleId: null, pid: null};
  const name = typeof rawApp.name === 'string' && rawApp.name.trim() !== '' ? rawApp.name : null;
  const bundleId = typeof rawApp.bundleId === 'string' && rawApp.bundleId.trim() !== '' ? rawApp.bundleId : null;
  const pidValue = toFiniteNumber(rawApp.pid);
  return {
    name,
    bundleId,
    pid: pidValue !== null ? pidValue : null,
  };
}

/**
 * Validates and normalises a parsed `/inspector/api/snapshot` payload.
 *
 * The normalised shape is:
 *   {
 *     ok: true, version, generatedAt, generatedAtMs, sessionId,
 *     application: {name, bundleId, pid},
 *     screen: {width, height, scale},
 *     screenshot: {mimeType, width, height, base64} | null,
 *     screenshotInvalid: boolean,
 *     tree: normalisedNode | null,
 *     stats: {nodes, visible, maxDepth}   // recomputed from the tree
 *   }
 * Unknown node attributes are preserved (JSON-safe deep clone); `children` is
 * always an array; dangerous keys are dropped. `stats` is recomputed so the
 * header always agrees with the tree that is actually rendered.
 *
 * `screen` falls back to the root Application's rect when the explicit screen
 * block is missing/invalid; otherwise width/height are 0 and the UI explains
 * that mapping is unavailable. Screenshot pixels are never mistaken for
 * logical points.
 */
export function normalizeSnapshot(raw) {
  if (!isRecord(raw)) throw new SnapshotError('快照响应格式无效（需要 JSON 对象）', 'INVALID_SNAPSHOT');
  if (raw.ok !== true) {
    throw new SnapshotError(extractErrorMessage(raw, '快照请求未成功（ok 不为 true）'), 'SNAPSHOT_NOT_OK');
  }
  const application = normalizeApplication(raw.application);
  const {screenshot, invalid: screenshotInvalid} = normalizeScreenshot(raw.screenshot);
  let screenWidth = toFiniteNumber(raw.screen ? raw.screen.width : null) ?? 0;
  let screenHeight = toFiniteNumber(raw.screen ? raw.screen.height : null) ?? 0;
  if (screenWidth <= 0 || screenHeight <= 0) {
    const rootRect = raw.tree && isRecord(raw.tree.rect) ? raw.tree.rect : null;
    if (rootRect) {
      const rootWidth = toFiniteNumber(rootRect.width);
      const rootHeight = toFiniteNumber(rootRect.height);
      if (screenWidth <= 0 && rootWidth !== null && rootWidth > 0) screenWidth = rootWidth;
      if (screenHeight <= 0 && rootHeight !== null && rootHeight > 0) screenHeight = rootHeight;
    }
  }
  const screenScale = toFiniteNumber(raw.screen ? raw.screen.scale : null);
  const tree = normalizeTree(raw.tree);
  const stats = computeStats(tree);
  let generatedAtMs = toFiniteNumber(raw.generatedAtMs);
  if (generatedAtMs === null || generatedAtMs <= 0) {
    const parsed = typeof raw.generatedAt === 'string' ? Date.parse(raw.generatedAt) : NaN;
    generatedAtMs = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  const version = toFiniteNumber(raw.version);
  return {
    ok: true,
    version: version !== null ? version : 1,
    generatedAt: typeof raw.generatedAt === 'string' && raw.generatedAt.trim() !== '' ? raw.generatedAt : null,
    generatedAtMs,
    sessionId: typeof raw.sessionId === 'string' && raw.sessionId.trim() !== '' ? raw.sessionId : null,
    application,
    screen: {
      width: screenWidth > 0 ? screenWidth : 0,
      height: screenHeight > 0 ? screenHeight : 0,
      scale: screenScale !== null && screenScale > 0 ? screenScale : 1,
    },
    screenshot,
    screenshotInvalid,
    tree,
    stats,
  };
}

/** Parses snapshot response text and normalises it. Throws SnapshotError. */
export function parseSnapshot(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new SnapshotError('快照响应为空', 'EMPTY_RESPONSE');
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('快照响应不是有效的 JSON', 'INVALID_JSON');
  }
  return normalizeSnapshot(raw);
}

/* ========================================================================== */
/* Device action helpers (pure)                                               */
/* ========================================================================== */

export const ACTION_ENDPOINTS = Object.freeze({
  tap: '/inspector/api/tap',
  longPress: '/inspector/api/longPress',
  swipe: '/inspector/api/swipe',
  text: '/inspector/api/text',
  key: '/inspector/api/key',
});

export const ACTION_TEXT_MAX_LENGTH = 4096;
export const TEXT_INPUT_TYPES = Object.freeze(['TextField', 'SecureTextField', 'SearchField', 'TextView', 'ComboBox']);
export const GESTURE_HOLD_MS = 600;
export const GESTURE_RIGHT_CLICK_HOLD_MS = 800;
export const GESTURE_DRAG_THRESHOLD_PX = 8;
export const MIN_SWIPE_DISTANCE_POINTS = 1;

const TEXT_INPUT_TYPE_KEYS = new Map(TEXT_INPUT_TYPES.map((name) => [name.toLowerCase(), name]));

function isScreenUsable(screen) {
  return !!screen && Number.isFinite(screen.width) && Number.isFinite(screen.height) && screen.width > 0 && screen.height > 0;
}

function roundActionCoordinate(value) {
  return Math.round(value * 100) / 100;
}

function clampActionDuration(seconds, min, max, fallback) {
  const value = Number.isFinite(seconds) ? seconds : fallback;
  const clamped = Math.min(Math.max(value, min), max);
  return Math.round(clamped * 100) / 100;
}

/** Returns the canonical editable text-input type for a node, or null. */
export function getTextInputType(node) {
  if (!isRecord(node)) return null;
  return TEXT_INPUT_TYPE_KEYS.get(normalizeTypeName(node.type)) || null;
}

/** True when the node is a visible editable text-input element. */
export function isTextInputNode(node) {
  return getTextInputType(node) !== null && isNodeVisible(node);
}

/** Centre of a node rect (or a plain rect) in logical points; null when unusable. */
export function getNodeCenter(node) {
  const rect = isRecord(node) && isRecord(node.rect) ? node.rect : node;
  if (!isRecord(rect)) return null;
  const {x, y, width, height} = rect;
  if (![x, y, width, height].every((value) => typeof value === 'number' && Number.isFinite(value))) return null;
  if (width <= 0 || height <= 0) return null;
  return {x: x + width / 2, y: y + height / 2};
}

const EMPTY_TEXT_TARGET = Object.freeze({path: null, type: null, x: null, y: null});

/**
 * Resolve the text target for the current selection: the selected node itself
 * when it is a visible editable text input, otherwise its nearest editable
 * ancestor. A target is only usable when its centre lies inside the screen.
 */
export function resolveTextTarget(flatByPath, selectedPath, screen) {
  let lookup = null;
  if (flatByPath instanceof Map) lookup = flatByPath;
  else if (Array.isArray(flatByPath)) lookup = new Map(flatByPath.map((flat) => [flat.path, flat]));
  if (!lookup || typeof selectedPath !== 'string' || !selectedPath || !isScreenUsable(screen)) return {...EMPTY_TEXT_TARGET};
  let path = selectedPath;
  const seen = new Set();
  while (path && !seen.has(path)) {
    seen.add(path);
    const flat = lookup.get(path);
    if (!flat) break;
    const node = flat.node || flat;
    if (isTextInputNode(node)) {
      const center = getNodeCenter(node);
      if (center && center.x >= 0 && center.y >= 0 && center.x < screen.width && center.y < screen.height) {
        return {path, type: getTextInputType(node), x: center.x, y: center.y};
      }
    }
    const parentPath = typeof flat.parentPath === 'string' ? flat.parentPath : getParentPath(path);
    if (!parentPath) break;
    path = parentPath;
  }
  return {...EMPTY_TEXT_TARGET};
}

/** Map a client-pixel point over the screenshot to logical screen points. */
export function clientPointToScreen(rect, screen, clientX, clientY) {
  if (!isRecord(rect) || !isScreenUsable(screen)) return null;
  const {left, top, width, height} = rect;
  if (![left, top, width, height, clientX, clientY].every((value) => typeof value === 'number' && Number.isFinite(value))) return null;
  if (width <= 0 || height <= 0) return null;
  const x = ((clientX - left) / width) * screen.width;
  const y = ((clientY - top) / height) * screen.height;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {x, y};
}

/** Clamp a logical point into the screen, optionally inset by `margin` points. */
export function clampPointToScreen(point, screen, margin = 0) {
  if (!isRecord(point) || !Number.isFinite(point.x) || !Number.isFinite(point.y) || !isScreenUsable(screen)) return null;
  const inset = Number.isFinite(margin) ? Math.max(0, margin) : 0;
  const marginX = Math.min(inset, screen.width / 2);
  const marginY = Math.min(inset, screen.height / 2);
  return {
    x: Math.min(Math.max(point.x, marginX), screen.width - marginX),
    y: Math.min(Math.max(point.y, marginY), screen.height - marginY),
  };
}

/**
 * Classify a completed left pointer gesture.
 *  - moved past the drag threshold with a real swipe distance → "swipe"
 *  - moved past the threshold but ended at (almost) the start → "none"
 *  - held long enough without moving → "longPress"
 *  - otherwise → "tap"
 * Non-left buttons and already-fired holds never produce a release gesture.
 */
export function classifyPointerGesture({
  button = 0,
  movementPx = 0,
  durationMs = 0,
  holdFired = false,
  swipeDistancePoints = 0,
  dragThresholdPx = GESTURE_DRAG_THRESHOLD_PX,
} = {}) {
  if (button !== 0 || holdFired) return 'none';
  if (![movementPx, durationMs, swipeDistancePoints, dragThresholdPx].every((value) => typeof value === 'number' && Number.isFinite(value))) return 'none';
  const moved = Math.max(0, movementPx);
  const elapsed = Math.max(0, durationMs);
  if (moved >= Math.max(1, dragThresholdPx)) {
    return swipeDistancePoints >= MIN_SWIPE_DISTANCE_POINTS ? 'swipe' : 'none';
  }
  return elapsed >= GESTURE_HOLD_MS ? 'longPress' : 'tap';
}

/**
 * Build the exact request for a tap / long press / swipe in logical points.
 * Returns null when the payload would violate the backend contract.
 */
export function buildGestureRequest(kind, {start, end = null, durationMs = null, screen = null} = {}) {
  if (!isRecord(start) || typeof start.x !== 'number' || typeof start.y !== 'number' || !Number.isFinite(start.x) || !Number.isFinite(start.y)) return null;
  const sx = roundActionCoordinate(start.x);
  const sy = roundActionCoordinate(start.y);
  const hasScreen = isScreenUsable(screen);
  if (sx < 0 || sy < 0 || (hasScreen && (sx >= screen.width || sy >= screen.height))) return null;
  if (kind === 'tap') {
    return {kind, endpoint: ACTION_ENDPOINTS.tap, body: {x: sx, y: sy}, label: '点按'};
  }
  if (kind === 'longPress') {
    const ms = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : GESTURE_HOLD_MS;
    const duration = clampActionDuration(ms / 1000, 0.1, 10, GESTURE_HOLD_MS / 1000);
    return {kind, endpoint: ACTION_ENDPOINTS.longPress, body: {x: sx, y: sy, duration}, label: '长按'};
  }
  if (kind === 'swipe') {
    if (!isRecord(end) || typeof end.x !== 'number' || typeof end.y !== 'number' || !Number.isFinite(end.x) || !Number.isFinite(end.y)) return null;
    const ex = roundActionCoordinate(end.x);
    const ey = roundActionCoordinate(end.y);
    if (ex < 0 || ey < 0 || (hasScreen && (ex >= screen.width || ey >= screen.height))) return null;
    const distance = Math.hypot(ex - sx, ey - sy);
    if (distance < MIN_SWIPE_DISTANCE_POINTS) return null;
    let duration;
    if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0) {
      duration = clampActionDuration(durationMs / 1000, 0.05, 10, 0.3);
    } else {
      duration = clampActionDuration(distance / 600, 0.2, 1.2, 0.3);
    }
    return {kind, endpoint: ACTION_ENDPOINTS.swipe, body: {fromX: sx, fromY: sy, toX: ex, toY: ey, duration}, label: '滑动'};
  }
  return null;
}

const ACTION_KEY_ALIASES = new Map([
  ['home', 'home'],
  ['volumeup', 'volume_up'],
  ['volumedown', 'volume_down'],
  ['action', 'action'],
  ['camera', 'camera'],
  ['lock', 'lock'],
  ['power', 'lock'],
  ['unlock', 'unlock'],
  ['enter', 'enter'],
  ['return', 'enter'],
  ['delete', 'delete'],
  ['del', 'delete'],
  ['backspace', 'delete'],
  ['tab', 'tab'],
  ['escape', 'escape'],
  ['esc', 'escape'],
]);

const ACTION_KEY_LABELS = Object.freeze({
  home: 'Home',
  volume_up: '音量 +',
  volume_down: '音量 −',
  enter: '回车',
  delete: '删除',
  action: '操作键',
  camera: '相机键',
  lock: '锁屏',
  unlock: '解锁',
  tab: 'Tab',
  escape: 'Esc',
});

/** Normalise a key name or alias to the backend's canonical form. */
export function normalizeActionKey(key) {
  if (typeof key !== 'string') return null;
  const compact = key.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (!compact) return null;
  return ACTION_KEY_ALIASES.get(compact) || null;
}

/** Build the /key request for a key name or alias. */
export function buildKeyAction(key) {
  const canonical = normalizeActionKey(key);
  if (!canonical) {
    return {
      ok: false,
      error: '不支持的按键；支持：home、volume_up / volume_down、enter、delete（以及 tab、escape、lock、unlock、action、camera）',
    };
  }
  return {ok: true, endpoint: ACTION_ENDPOINTS.key, body: {key: canonical}, label: ACTION_KEY_LABELS[canonical] || canonical};
}

/** Validate and build the /text request body for the current UI values. */
export function validateTextAction({text, clear = false, target = null, screen = null} = {}) {
  if (typeof text !== 'string') return {ok: false, error: '文本必须是字符串'};
  if (typeof clear !== 'boolean') return {ok: false, error: '“先清空”选项必须是布尔值'};
  if (text.length > ACTION_TEXT_MAX_LENGTH) return {ok: false, error: `文本过长（最多 ${ACTION_TEXT_MAX_LENGTH} 个 UTF-16 码元）`};
  if (text.length === 0 && !clear) return {ok: false, error: '请输入要发送的文本；仅勾选“先清空”时可以发送空文本'};
  const body = {text, clear};
  let targeted = false;
  if (target !== null && target !== undefined) {
    if (!isRecord(target)) return {ok: false, error: '文本目标无效'};
    const hasX = target.x !== null && target.x !== undefined;
    const hasY = target.y !== null && target.y !== undefined;
    if (hasX !== hasY) return {ok: false, error: '文本目标坐标必须同时提供 x 和 y'};
    if (hasX) {
      if (typeof target.x !== 'number' || typeof target.y !== 'number' || !Number.isFinite(target.x) || !Number.isFinite(target.y)) {
        return {ok: false, error: '文本目标坐标必须是有限数字'};
      }
      if (!isScreenUsable(screen)) return {ok: false, error: '缺少有效的屏幕尺寸，无法定位文本目标'};
      const x = roundActionCoordinate(target.x);
      const y = roundActionCoordinate(target.y);
      if (x < 0 || y < 0 || x >= screen.width || y >= screen.height) return {ok: false, error: '文本目标超出屏幕范围'};
      body.x = x;
      body.y = y;
      targeted = true;
    }
  }
  return {ok: true, body, targeted};
}

/**
 * Parse a POST /inspector/api/* response the same way the snapshot loader
 * does: success needs HTTP ok + JSON `ok:true`; WDA error payloads are
 * unwrapped; non-JSON HTTP failures never echo the response body.
 */
export function parseActionResponse({ok = false, status = 0, statusText = '', text = '', fallback = '操作失败'} = {}) {
  let payload = null;
  let parsed = false;
  if (typeof text === 'string' && text.trim() !== '') {
    try {
      payload = JSON.parse(text);
      parsed = true;
    } catch {
      parsed = false;
    }
  }
  if (ok !== true) {
    const description = typeof status === 'number' && status > 0
      ? `HTTP ${status}${typeof statusText === 'string' && statusText.trim() !== '' ? ` ${statusText.trim()}` : ''}`
      : '';
    const base = description ? `${fallback}（${description}）` : fallback;
    return {ok: false, message: parsed ? extractErrorMessage(payload, base) : base};
  }
  if (!parsed) return {ok: false, message: '操作响应不是有效的 JSON'};
  if (!isRecord(payload) || payload.ok !== true) {
    return {ok: false, message: extractErrorMessage(payload, `${fallback}：服务未确认操作成功`)};
  }
  return {ok: true, payload};
}

/** Remove echoed user input (if any) from an error message before display. */
export function redactSensitiveText(message, sensitive) {
  const text = typeof message === 'string' ? message : '';
  if (!text || typeof sensitive !== 'string' || sensitive.length === 0) return text;
  return text.split(sensitive).join('•••');
}

/**
 * Device action controls (text, clear, send, keys) are only usable in
 * interaction mode, with a usable snapshot and no action in flight. Viewing
 * mode is strictly read-only.
 */
export function canUseActionControls({mode, usable, busy = false} = {}) {
  return mode === 'operate' && usable === true && busy !== true;
}

/* ========================================================================== */
/* DOM application                                                            */
/* ========================================================================== */

const ICON_NS = 'http://www.w3.org/2000/svg';
let els = null;
let fetchImpl = null;
let requestTimeoutMs = REQUEST_TIMEOUT_MS;
let inFlight = false;
let refreshQueued = false;
let requestSequence = 0;
let autoTimer = null;
let treeWindowFrame = 0;
let stageLayoutFrame = 0;
// Monotonic action epoch: incremented when a device action starts. A snapshot
// belongs to the epoch captured when its request was issued; snapshots from an
// older epoch are ignored so a pre-action response can never overwrite live
// post-action preview frames or a newer tree.
let actionEpoch = 0;
let actionSync = null;

const state = {
  initialized: false,
  snapshot: null,
  flatNodes: [],
  flatByPath: new Map(),
  rows: [],
  rowEls: new Map(),
  treeMatchSet: new Set(),
  treeChildInView: new Set(),
  treeRenderStart: 0,
  treeRenderEnd: 0,
  expanded: new Set(),
  selectedPath: null,
  hoverPath: null,
  hoverSource: null,
  activeTreePath: null,
  pointer: {x: null, y: null, inBounds: false},
  searchQuery: '',
  hideInvisible: false,
  zoom: {mode: 'fit', level: 1},
  fitScale: 1,
  effectiveScale: 0,
  imageStatus: 'idle',
  imageSrc: null,
  imageToken: 0,
  loading: false,
  error: null,
  lastUpdated: null,
  autoRefreshMs: 0,
  lastDetailsKey: null,
  lastDetailsPath: null,
  copyResetTimer: null,
  toastTimer: null,
  mode: 'inspect',
  action: {inFlight: null, last: null},
  gesture: null,
  syncing: false,
  syncPhase: 'idle',
  previewUpdated: false,
  treeStale: false,
  imageHash: null,
  activeImageLayer: 'primary',
};

const ELEMENT_IDS = {
  appName: 'app-name',
  appPid: 'app-pid',
  appBundle: 'app-bundle',
  sessionPill: 'session-pill',
  sessionText: 'session-text',
  statNodes: 'stat-nodes',
  statVisible: 'stat-visible',
  lastUpdated: 'last-updated',
  autoControl: 'auto-control',
  autoRefresh: 'auto-refresh',
  refreshBtn: 'refresh-btn',
  refreshText: 'refresh-text',
  topProgress: 'top-progress',
  errorBanner: 'error-banner',
  errorTitle: 'error-title',
  errorCode: 'error-code',
  errorMessage: 'error-message',
  errorNote: 'error-note',
  errorRetry: 'error-retry',
  errorRetryText: 'error-retry-text',
  errorDismiss: 'error-dismiss',
  expandAll: 'expand-all',
  collapseAll: 'collapse-all',
  treeSearch: 'tree-search',
  searchKbd: 'search-kbd',
  searchClear: 'search-clear',
  hideInvisible: 'hide-invisible',
  invisibleCount: 'invisible-count',
  searchStatus: 'search-status',
  searchStatusText: 'search-status-text',
  searchStatusClear: 'search-status-clear',
  treeScroll: 'tree-scroll',
  treeSkeleton: 'tree-skeleton',
  treeEmpty: 'tree-empty',
  treeEmptyUse: 'tree-empty-use',
  treeEmptyTitle: 'tree-empty-title',
  treeEmptyText: 'tree-empty-text',
  treeEmptyClear: 'tree-empty-clear',
  treeSpacer: 'tree-spacer',
  treeRows: 'tree-rows',
  stagePanel: 'stage-panel',
  stageMeta: 'stage-meta',
  pointerCoords: 'pointer-coords',
  zoomOut: 'zoom-out',
  zoomFit: 'zoom-fit',
  zoomValue: 'zoom-value',
  zoomIn: 'zoom-in',
  stageScroll: 'stage-scroll',
  stageCanvas: 'stage-canvas',
  screenWrap: 'screen-wrap',
  screenshot: 'screenshot',
  screenshotOverlay: 'screenshot-overlay',
  overlay: 'overlay',
  hoverHighlight: 'hover-highlight',
  hoverTag: 'hover-tag',
  selectedHighlight: 'selected-highlight',
  selectedTag: 'selected-tag',
  stageState: 'stage-state',
  stageStateArt: 'stage-state-art',
  stageStateTitle: 'stage-state-title',
  stageStateText: 'stage-state-text',
  stageRetry: 'stage-retry',
  stageNote: 'stage-note',
  stageHint: 'stage-hint',
  stageModeBadge: 'stage-mode-badge',
  stageBusy: 'stage-busy',
  stageBusyText: 'stage-busy-text',
  gestureOrigin: 'gesture-origin',
  gestureLine: 'gesture-line',
  actionBar: 'action-bar',
  modeInspect: 'mode-inspect',
  modeOperate: 'mode-operate',
  actionText: 'action-text',
  actionClear: 'action-clear',
  actionSendText: 'action-send-text',
  actionSendIcon: 'action-send-icon',
  actionSendLabel: 'action-send-label',
  actionTarget: 'action-target',
  actionStatus: 'action-status',
  actionStatusText: 'action-status-text',
  textActionForm: 'text-action-form',
  keyHome: 'key-home',
  keyVolumeUp: 'key-volume-up',
  keyVolumeDown: 'key-volume-down',
  keyEnter: 'key-enter',
  keyDelete: 'key-delete',
  copyBtn: 'copy-json',
  copyLabel: 'copy-label',
  copyIconUse: 'copy-icon-use',
  detailsBody: 'details-body',
  detailsEmpty: 'details-empty',
  detailsEmptyTitle: 'details-empty-title',
  detailsEmptyText: 'details-empty-text',
  detailsEmptyHints: 'details-empty-hints',
  detailsContent: 'details-content',
  toast: 'toast',
};

/* -------------------------------------------------------------------------- */
/* DOM helpers                                                                */
/* -------------------------------------------------------------------------- */

function collectElements() {
  const map = {};
  for (const [key, id] of Object.entries(ELEMENT_IDS)) {
    const node = document.getElementById(id);
    if (!node) throw new Error(`页面缺少必需的节点 #${id}`);
    map[key] = node;
  }
  return map;
}

function appear(value) {
  if (value === undefined || value === null) return '—';
  return String(value);
}

function createEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function createIcon(name, className) {
  const svg = document.createElementNS(ICON_NS, 'svg');
  svg.setAttribute('class', className ? `icon ${className}` : 'icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const use = document.createElementNS(ICON_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.appendChild(use);
  return svg;
}

function formatNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function formatClockTime(ms) {
  if (!Number.isFinite(ms)) return '—';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '—';
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function formatDateTime(ms) {
  if (!Number.isFinite(ms)) return '—';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${formatClockTime(ms)}`;
}

/* -------------------------------------------------------------------------- */
/* Public lifecycle                                                           */
/* -------------------------------------------------------------------------- */

function getPublicApi() {
  return {
    refresh: () => refresh({reason: 'api'}),
    getSnapshot: () => state.snapshot,
    getSelectedPath: () => state.selectedPath,
    getMode: () => state.mode,
    setMode: (mode) => setMode(mode),
    getTextTarget: () => currentTextTarget(),
    getActionState: () => ({
      mode: state.mode,
      busy: isActionBusy(),
      inFlight: state.action.inFlight ? {...state.action.inFlight} : null,
      last: state.action.last ? {...state.action.last} : null,
    }),
  };
}

/**
 * Initialises the inspector in the current document.
 * @param {{fetchImpl?: typeof fetch, timeoutMs?: number}} [options]
 */
export function initInspector(options = {}) {
  if (typeof document === 'undefined') throw new Error('initInspector() 只能在浏览器环境中调用');
  if (state.initialized) return getPublicApi();
  fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : (url, init) => fetch(url, init);
  requestTimeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : REQUEST_TIMEOUT_MS;
  els = collectElements();
  els.keyButtons = [els.keyHome, els.keyVolumeUp, els.keyVolumeDown, els.keyEnter, els.keyDelete];
  state.initialized = true;
  state.autoRefreshMs = Number(els.autoRefresh.value) || 0;
  state.hideInvisible = els.hideInvisible.checked === true;
  syncSearchControls();
  applyModeUI();
  bindEvents();
  setupResizeObservers();
  updateActionUI();
  refresh({reason: 'initial'});
  return getPublicApi();
}

/* -------------------------------------------------------------------------- */
/* Toast & copy                                                               */
/* -------------------------------------------------------------------------- */

function showToast(message, tone = 'info', duration = 2800) {
  if (!els || !els.toast) return;
  if (state.toastTimer !== null) clearTimeout(state.toastTimer);
  els.toast.textContent = String(message);
  els.toast.dataset.tone = tone;
  els.toast.classList.add('is-visible');
  state.toastTimer = setTimeout(() => {
    state.toastTimer = null;
    if (els && els.toast) els.toast.classList.remove('is-visible');
  }, duration);
}

async function writeClipboardText(text) {
  // Preferred path: async Clipboard API (available in secure contexts).
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied, insecure context, or an unfocused document: fall through.
  }
  // Fallback for plain-HTTP LAN origins (where navigator.clipboard is usually absent).
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.setAttribute('aria-hidden', 'true');
    area.setAttribute('tabindex', '-1');
    area.style.position = 'fixed';
    area.style.top = '0';
    area.style.left = '-9999px';
    area.style.width = '1px';
    area.style.height = '1px';
    area.style.opacity = '0';
    area.style.pointerEvents = 'none';
    const previousFocus = document.activeElement;
    document.body.appendChild(area);
    area.focus({preventScroll: true});
    area.select();
    area.setSelectionRange(0, text.length);
    const copied = document.execCommand('copy');
    area.remove();
    if (previousFocus && typeof previousFocus.focus === 'function') {
      try {
        previousFocus.focus({preventScroll: true});
      } catch {
        // ignore focus restoration problems
      }
    }
    return copied === true;
  } catch {
    return false;
  }
}

function resetCopyButton() {
  if (!els || !els.copyBtn) return;
  if (state.copyResetTimer !== null) {
    clearTimeout(state.copyResetTimer);
    state.copyResetTimer = null;
  }
  els.copyBtn.classList.remove('is-copied');
  els.copyLabel.textContent = '复制 JSON';
  els.copyIconUse.setAttribute('href', '#i-copy');
  els.copyBtn.setAttribute('aria-label', '复制选中控件 JSON');
}

function flashCopyButton() {
  if (!els || !els.copyBtn) return;
  if (state.copyResetTimer !== null) clearTimeout(state.copyResetTimer);
  els.copyBtn.classList.add('is-copied');
  els.copyLabel.textContent = '已复制';
  els.copyIconUse.setAttribute('href', '#i-check');
  els.copyBtn.setAttribute('aria-label', '已复制选中控件 JSON');
  state.copyResetTimer = setTimeout(() => {
    state.copyResetTimer = null;
    resetCopyButton();
  }, 1600);
}

async function handleCopyClick() {
  const flat = state.selectedPath ? state.flatByPath.get(state.selectedPath) : null;
  if (!flat) {
    showToast('请先选择一个控件', 'info');
    return;
  }
  let text;
  try {
    text = serializeNodeJson(flat);
  } catch {
    showToast('无法生成选中控件的 JSON，请重试', 'error', 3600);
    return;
  }
  let copied = false;
  try {
    copied = await writeClipboardText(text);
  } catch {
    copied = false;
  }
  if (copied) {
    showToast('已复制选中控件 JSON', 'success', 2400);
    flashCopyButton();
  } else {
    showToast('复制失败：请允许剪贴板权限，或手动选择文本后复制', 'error', 4200);
  }
}

/* -------------------------------------------------------------------------- */
/* Network                                                                    */
/* -------------------------------------------------------------------------- */

async function requestSnapshot() {
  const controller = new AbortController();
  let timer = null;
  const seconds = Math.round(requestTimeoutMs / 1000);
  const timeoutMessage = `请求超时（${seconds} 秒），WebDriverAgent 可能正忙或已断开`;
  const work = (async () => {
    let response;
    try {
      response = await fetchImpl(`${SNAPSHOT_ENDPOINT}?ts=${Date.now()}`, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {Accept: 'application/json'},
        signal: controller.signal,
      });
    } catch {
      if (controller.signal.aborted) throw new InspectorRequestError(timeoutMessage, {code: 'TIMEOUT'});
      throw new InspectorRequestError('无法连接到 WebDriverAgent，请检查 iPad 与当前网络是否可达', {code: 'NETWORK'});
    }
    let text;
    try {
      text = await response.text();
    } catch {
      if (controller.signal.aborted) throw new InspectorRequestError(timeoutMessage, {code: 'TIMEOUT'});
      throw new InspectorRequestError('读取快照响应失败，连接可能已中断', {code: 'NETWORK'});
    }
    let payload;
    let parsed = false;
    if (typeof text === 'string' && text.trim() !== '') {
      try {
        payload = JSON.parse(text);
        parsed = true;
      } catch {
        parsed = false;
      }
    }
    if (!response.ok) {
      const fallback = `请求失败（HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}）`;
      const message = parsed ? extractErrorMessage(payload, fallback) : fallback;
      throw new InspectorRequestError(message, {code: 'HTTP', status: response.status});
    }
    if (!parsed) {
      throw new InspectorRequestError(
        text && text.trim() !== '' ? '快照响应不是有效的 JSON' : '服务返回了空的快照响应',
        {code: 'INVALID_RESPONSE'},
      );
    }
    try {
      return normalizeSnapshot(payload);
    } catch (error) {
      if (error instanceof SnapshotError) throw new InspectorRequestError(error.message, {code: error.code});
      throw error;
    }
  })();
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        controller.abort();
      } catch {
        // ignore abort failures
      }
      reject(new InspectorRequestError(timeoutMessage, {code: 'TIMEOUT'}));
    }, requestTimeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function describeFailure(error) {
  if (error instanceof InspectorRequestError) {
    let detail = '请求失败';
    if (error.status) detail = `HTTP ${error.status}`;
    else if (error.code === 'TIMEOUT') detail = '请求超时';
    else if (error.code === 'NETWORK') detail = '网络错误';
    else if (error.code === 'INVALID_RESPONSE') detail = '响应格式错误';
    else if (error.code === 'SNAPSHOT_NOT_OK') detail = '快照未就绪';
    return {message: error.message, detail};
  }
  if (error instanceof SnapshotError) return {message: error.message, detail: '快照格式错误'};
  return {message: '处理快照时发生未知错误，请重试', detail: '内部错误'};
}

async function refresh({reason = 'manual'} = {}) {
  // Regular refreshes stay out of the way while an action is in flight. The
  // action pipeline issues its own snapshot as soon as the action succeeds and
  // reuses any queued refresh so the newest epoch wins.
  if (state.action.inFlight && reason !== 'action') return;
  if (inFlight) {
    // A request is already running. Remember that another snapshot is wanted so
    // a fresh one is fetched as soon as the current request settles (this is how
    // a post-action refresh survives concurrent manual/auto refreshes).
    refreshQueued = true;
    return;
  }
  inFlight = true;
  refreshQueued = false;
  state.loading = true;
  const sequence = ++requestSequence;
  const requestEpoch = actionEpoch;
  updateLoadingUI();
  renderTopbar();
  renderErrorBanner();
  renderStageState();
  if (!state.snapshot) {
    renderTree();
    renderDetails();
  }
  try {
    const snapshot = await requestSnapshot();
    if (sequence !== requestSequence) return;
    // A newer action started while this snapshot was being captured. Its own
    // pipeline will fetch a fresh snapshot; never apply this pre-action result
    // over the live preview.
    if (requestEpoch !== actionEpoch) return;
    finishActionSyncForEpoch(requestEpoch, {stale: false});
    state.loading = false;
    applySnapshot(snapshot, Date.now());
  } catch (error) {
    if (sequence !== requestSequence) return;
    if (requestEpoch !== actionEpoch) return;
    // A failed refresh normally keeps the previous tree/screenshot pair usable.
    // Only an action refresh (or retrying one) leaves a live preview ahead of
    // the tree, in which case the stale state and preview must be preserved.
    const keepStale = state.treeStale || !!(actionSync && actionSync.epoch === requestEpoch);
    finishActionSyncForEpoch(requestEpoch, {stale: keepStale, keepPreview: keepStale});
    state.loading = false;
    applyFailure(error);
  } finally {
    if (sequence === requestSequence) {
      inFlight = false;
      state.loading = false;
      updateLoadingUI();
      renderTopbar();
      renderErrorBanner();
      renderStageState();
      updateActionUI();
      if (refreshQueued) {
        refreshQueued = false;
        void refresh({reason: 'queued'});
      }
    }
  }
}

function applyFailure(error) {
  const info = describeFailure(error);
  state.error = {message: info.message, detail: info.detail, at: Date.now()};
  renderAll();
}

function computeLastUpdated(snapshot, receivedAt) {
  let ms = null;
  let source = 'server';
  if (Number.isFinite(snapshot.generatedAtMs) && snapshot.generatedAtMs > 0) {
    ms = snapshot.generatedAtMs;
  } else if (snapshot.generatedAt) {
    const parsed = Date.parse(snapshot.generatedAt);
    if (Number.isFinite(parsed) && parsed > 0) ms = parsed;
  }
  if (ms === null) {
    ms = receivedAt;
    source = 'client';
  }
  return {ms, source};
}

function applySnapshot(snapshot, receivedAt) {
  const previousSelected = state.selectedPath;
  const previousHover = state.hoverPath;
  const previousHoverSource = state.hoverSource;
  const firstLoad = state.snapshot === null;

  state.snapshot = snapshot;
  state.flatNodes = flattenTree(snapshot.tree);
  state.flatByPath = new Map(state.flatNodes.map((flat) => [flat.path, flat]));

  if (firstLoad) {
    state.expanded = getDefaultExpandedPaths(state.flatNodes, DEFAULT_EXPAND_DEPTH);
    state.activeTreePath = state.flatNodes.length > 0 ? state.flatNodes[0].path : null;
  } else {
    for (const path of Array.from(state.expanded)) {
      if (!state.flatByPath.has(path)) state.expanded.delete(path);
    }
  }

  let selectionLost = false;
  if (previousSelected && state.flatByPath.has(previousSelected)) {
    state.selectedPath = previousSelected;
  } else {
    if (previousSelected) selectionLost = true;
    state.selectedPath = null;
    state.lastDetailsKey = null;
    state.lastDetailsPath = null;
  }

  let nextHover = null;
  let nextHoverSource = null;
  if (previousHoverSource === 'tree' && previousHover && state.flatByPath.has(previousHover)) {
    nextHover = previousHover;
    nextHoverSource = 'tree';
  } else if (previousHoverSource === 'canvas' && state.pointer.inBounds && state.pointer.x !== null && state.pointer.y !== null) {
    const hit = findCanvasControl(state.pointer.x, state.pointer.y, snapshot.screen);
    if (hit) {
      nextHover = hit.path;
      nextHoverSource = 'canvas';
    }
  }
  state.hoverPath = nextHover;
  state.hoverSource = nextHoverSource;

  if (!state.activeTreePath || !state.flatByPath.has(state.activeTreePath)) {
    state.activeTreePath = state.selectedPath && state.flatByPath.has(state.selectedPath)
      ? state.selectedPath
      : (state.flatNodes.length > 0 ? state.flatNodes[0].path : null);
  }

  state.error = null;
  state.lastUpdated = computeLastUpdated(snapshot, receivedAt);
  syncScreenshot();
  renderAll();

  if (selectionLost) showToast('原选中控件已不存在，已清空选择', 'info', 3200);
}

/* -------------------------------------------------------------------------- */
/* Stage geometry, zoom & screenshot                                          */
/* -------------------------------------------------------------------------- */

function isStageReady() {
  return !!(state.snapshot && isScreenUsable(state.snapshot.screen) && state.imageStatus === 'ready');
}

function currentZoomValue() {
  return state.zoom.mode === 'fit' ? state.fitScale : state.zoom.level;
}

function adjacentZoomStep(current, direction) {
  if (direction > 0) return ZOOM_STEPS.find((value) => value > current + 0.0001);
  for (let index = ZOOM_STEPS.length - 1; index >= 0; index -= 1) {
    if (ZOOM_STEPS[index] < current - 0.0001) return ZOOM_STEPS[index];
  }
  return undefined;
}

function computeFitScale() {
  const screen = state.snapshot.screen;
  const availableWidth = Math.max(60, els.stageScroll.clientWidth - STAGE_PAD_X);
  const availableHeight = Math.max(60, els.stageScroll.clientHeight - STAGE_PAD_Y);
  const fit = Math.min(availableWidth / screen.width, availableHeight / screen.height, MAX_FIT_SCALE);
  return Math.max(0.02, fit);
}

function updateZoomUI() {
  if (!els) return;
  const ready = isStageReady();
  els.zoomFit.disabled = !ready;
  els.zoomFit.setAttribute('aria-pressed', state.zoom.mode === 'fit' ? 'true' : 'false');
  if (!ready) {
    els.zoomIn.disabled = true;
    els.zoomOut.disabled = true;
    els.zoomValue.textContent = '—';
    els.zoomValue.title = '截图不可用';
    return;
  }
  const current = currentZoomValue();
  els.zoomIn.disabled = adjacentZoomStep(current, 1) === undefined;
  els.zoomOut.disabled = adjacentZoomStep(current, -1) === undefined;
  const percentage = Math.round(state.effectiveScale * 100);
  els.zoomValue.textContent = `${percentage}%`;
  els.zoomValue.title = state.zoom.mode === 'fit' ? `适应窗口 · ${percentage}%` : `缩放 ${percentage}%`;
}

function applyScreenshotLayout() {
  if (!els) return;
  const ready = isStageReady();
  if (!ready) {
    state.effectiveScale = 0;
    els.screenWrap.hidden = true;
    updateZoomUI();
    return;
  }
  const screen = state.snapshot.screen;
  state.fitScale = computeFitScale();
  const scale = state.zoom.mode === 'fit' ? state.fitScale : state.zoom.level;
  state.effectiveScale = scale;
  els.screenWrap.hidden = false;
  els.screenWrap.style.width = `${Math.max(1, screen.width * scale).toFixed(2)}px`;
  els.screenWrap.style.height = `${Math.max(1, screen.height * scale).toFixed(2)}px`;
  updateZoomUI();
}

function captureViewCenter() {
  if (!isStageReady()) return null;
  const wrapRect = els.screenWrap.getBoundingClientRect();
  if (!(wrapRect.width > 0 && wrapRect.height > 0)) return null;
  const scrollRect = els.stageScroll.getBoundingClientRect();
  const centerX = scrollRect.left + els.stageScroll.clientWidth / 2;
  const centerY = scrollRect.top + els.stageScroll.clientHeight / 2;
  return {
    fx: (centerX - wrapRect.left) / wrapRect.width,
    fy: (centerY - wrapRect.top) / wrapRect.height,
  };
}

function restoreViewCenter(center) {
  if (!center || !isStageReady()) return;
  const wrapRect = els.screenWrap.getBoundingClientRect();
  const scrollRect = els.stageScroll.getBoundingClientRect();
  const centerX = scrollRect.left + els.stageScroll.clientWidth / 2;
  const centerY = scrollRect.top + els.stageScroll.clientHeight / 2;
  const targetX = wrapRect.left + center.fx * wrapRect.width;
  const targetY = wrapRect.top + center.fy * wrapRect.height;
  els.stageScroll.scrollLeft += targetX - centerX;
  els.stageScroll.scrollTop += targetY - centerY;
}

function setZoom(nextZoom) {
  if (!isStageReady()) return;
  if (nextZoom.mode === 'fit' && state.zoom.mode === 'fit') return;
  const center = captureViewCenter();
  state.zoom = nextZoom;
  applyScreenshotLayout();
  updateOverlay();
  restoreViewCenter(center);
  positionVisibleTags();
}

function zoomIn() {
  if (!isStageReady()) return;
  const next = adjacentZoomStep(currentZoomValue(), 1);
  if (next !== undefined) setZoom({mode: 'custom', level: next});
}

function zoomOut() {
  if (!isStageReady()) return;
  const next = adjacentZoomStep(currentZoomValue(), -1);
  if (next !== undefined) setZoom({mode: 'custom', level: next});
}

function zoomFit() {
  if (!isStageReady() || state.zoom.mode === 'fit') return;
  setZoom({mode: 'fit', level: state.zoom.level});
}

/**
 * Cheap, dependency-free fingerprint for PNG bytes. Used to detect live screen
 * changes without relying on crypto.subtle (the inspector may be opened from a
 * plain-HTTP LAN origin, which is not a secure context).
 */
export function hashScreenshotBytes(input) {
  let bytes;
  if (input instanceof Uint8Array) bytes = input;
  else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
  else if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  else return '';
  let fnv = 0x811c9dc5;
  let mix = 0x9e3779b9;
  for (let index = 0; index < bytes.length; index += 1) {
    const value = bytes[index];
    fnv = Math.imul(fnv ^ value, 16777619);
    mix = (Math.imul(mix, 33) ^ value) >>> 0;
  }
  return `${bytes.length}:${(fnv >>> 0).toString(16).padStart(8, '0')}:${mix.toString(16).padStart(8, '0')}`;
}

/** Fingerprint of a base64 PNG, matching `hashScreenshotBytes` for the same bytes. */
export function hashBase64Image(base64) {
  if (typeof base64 !== 'string' || base64.length === 0 || typeof atob !== 'function') return '';
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return hashScreenshotBytes(bytes);
  } catch {
    return '';
  }
}

function revokeBlobUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('blob:')) return;
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // The browser may have already released this URL.
  }
}

function imageLayerElement(layer) {
  return layer === 'buffer' ? els.screenshotOverlay : els.screenshot;
}

function imageLayerOf(element) {
  return element === els.screenshotOverlay ? 'buffer' : 'primary';
}

function setActiveImageLayer(layer) {
  const next = layer === 'buffer' ? 'buffer' : 'primary';
  state.activeImageLayer = next;
  if (els.screenshot) els.screenshot.classList.toggle('is-active', next === 'primary');
  if (els.screenshotOverlay) els.screenshotOverlay.classList.toggle('is-active', next === 'buffer');
}

/**
 * Double-buffered screenshot swap. The new frame always loads in the hidden
 * layer; the old visible layer stays on screen until the new frame has loaded,
 * so replacing `src` never exposes a blank/black frame mid-animation.
 */
function applyImageSource(src, {hash = null} = {}) {
  if (!els || !els.screenshot || !els.screenshotOverlay) return;
  const previous = state.imageSrc;
  if (previous === src && (state.imageStatus === 'ready' || state.imageStatus === 'loading')) return;
  const ready = state.imageStatus === 'ready' && !!previous;
  const targetLayer = ready
    ? (state.activeImageLayer === 'primary' ? 'buffer' : 'primary')
    : state.activeImageLayer;
  const target = imageLayerElement(targetLayer);
  if (ready) {
    // The target is hidden, so its previous blob URL is no longer needed.
    const oldTargetSrc = target.getAttribute('src') || '';
    if (oldTargetSrc && oldTargetSrc !== src) revokeBlobUrl(oldTargetSrc);
  }
  state.imageToken += 1;
  const token = state.imageToken;
  state.imageSrc = src;
  state.imageHash = hash || null;
  if (!ready) {
    state.imageStatus = 'loading';
    setActiveImageLayer(targetLayer);
  }
  target.dataset.loadToken = String(token);
  target.src = src;
}

function syncScreenshot() {
  const shot = state.snapshot ? state.snapshot.screenshot : null;
  if (!shot || !shot.base64) {
    state.imageToken += 1;
    state.imageSrc = null;
    state.imageHash = null;
    state.imageStatus = 'idle';
    for (const layer of [els.screenshot, els.screenshotOverlay]) {
      if (!layer) continue;
      const oldSrc = layer.getAttribute('src') || '';
      if (oldSrc) revokeBlobUrl(oldSrc);
      layer.removeAttribute('src');
      layer.removeAttribute('data-load-token');
    }
    setActiveImageLayer('primary');
    return;
  }
  applyImageSource(`data:${shot.mimeType};base64,${shot.base64}`, {hash: hashBase64Image(shot.base64)});
}

function handleScreenshotLoad(event) {
  const target = event && event.currentTarget && event.currentTarget.nodeType === 1 ? event.currentTarget : null;
  if (!target) return;
  const token = Number(target.dataset.loadToken || '0');
  if (token !== state.imageToken) return;
  if (state.imageStatus !== 'loading' && state.imageStatus !== 'ready') return;
  const layer = imageLayerOf(target);
  const activate = () => {
    if (token !== state.imageToken) return;
    if (state.imageStatus !== 'loading' && state.imageStatus !== 'ready') return;
    // The hidden layer is decoded: make it visible and keep the old layer
    // loaded underneath as the next hidden buffer.
    setActiveImageLayer(layer);
    state.imageStatus = 'ready';
    applyScreenshotLayout();
    renderStageState();
    updateOverlay();
    updatePointerCoords();
  };
  // `load` can fire just before the bitmap is ready to paint. Waiting for
  // decode() before flipping visibility avoids a one-frame blank on the new layer.
  if (typeof target.decode === 'function') {
    target.decode().then(activate, activate);
  } else {
    activate();
  }
}

function handleScreenshotError(event) {
  const target = event && event.currentTarget && event.currentTarget.nodeType === 1 ? event.currentTarget : null;
  if (!target) return;
  const token = Number(target.dataset.loadToken || '0');
  if (token !== state.imageToken) return;
  if (state.imageStatus !== 'loading' && state.imageStatus !== 'ready') return;
  // A failed hidden-buffer load must not blank an already visible frame.
  if (imageLayerOf(target) !== state.activeImageLayer && state.imageStatus === 'ready') return;
  state.imageStatus = 'error';
  applyScreenshotLayout();
  renderStageState();
  updateOverlay();
  updatePointerCoords();
}

/* -------------------------------------------------------------------------- */
/* Overlay rendering                                                          */
/* -------------------------------------------------------------------------- */

function percentOf(value, total) {
  const clamped = Math.max(0, Math.min(total, value));
  return `${((clamped / total) * 100).toFixed(4)}%`;
}

function applyHighlightBox(target, clipped, screen) {
  target.style.left = percentOf(clipped.x, screen.width);
  target.style.top = percentOf(clipped.y, screen.height);
  target.style.width = percentOf(clipped.width, screen.width);
  target.style.height = percentOf(clipped.height, screen.height);
}

function highlightLabel(flat, prefix) {
  if (!flat || !flat.node) return prefix || '';
  const type = getDisplayType(flat.node.type);
  const summary = getNodeSummary(flat.node);
  const base = summary ? `${type} · ${summary}` : type;
  return prefix ? `${prefix} · ${base}` : base;
}

function positionTag(boxEl, tagEl, overlayRect) {
  const maxWidth = Math.max(60, Math.floor(overlayRect.width - 8));
  if (tagEl.style.maxWidth !== `${maxWidth}px`) tagEl.style.maxWidth = `${maxWidth}px`;
  tagEl.classList.remove('is-inside');
  tagEl.style.marginLeft = '0px';
  let tagRect = tagEl.getBoundingClientRect();
  const pad = 4;
  if (tagRect.top < overlayRect.top + pad) {
    tagEl.classList.add('is-inside');
    tagRect = tagEl.getBoundingClientRect();
  }
  let shift = 0;
  if (tagRect.left < overlayRect.left + pad) shift = (overlayRect.left + pad) - tagRect.left;
  else if (tagRect.right > overlayRect.right - pad) shift = (overlayRect.right - pad) - tagRect.right;
  if (Math.abs(shift) > 0.5) tagEl.style.marginLeft = `${Math.round(shift * 10) / 10}px`;
}

function positionVisibleTags() {
  if (!els || !els.overlay) return;
  const overlayRect = els.overlay.getBoundingClientRect();
  if (!(overlayRect.width > 0 && overlayRect.height > 0)) return;
  if (!els.selectedHighlight.hidden) positionTag(els.selectedHighlight, els.selectedTag, overlayRect);
  if (!els.hoverHighlight.hidden) positionTag(els.hoverHighlight, els.hoverTag, overlayRect);
}

function updateOverlay() {
  if (!els) return;
  const screen = state.snapshot ? state.snapshot.screen : null;
  // While the screenshot is ahead of the tree there is no trustworthy geometry
  // to draw; keep the fresh screen visible but hide stale highlights until the
  // matching snapshot arrives.
  const ready = isStageReady() && !state.treeStale && isScreenUsable(screen);
  const selectedFlat = state.selectedPath ? state.flatByPath.get(state.selectedPath) : null;
  const hoverFlat = state.hoverPath && state.hoverPath !== state.selectedPath
    ? state.flatByPath.get(state.hoverPath)
    : null;

  let selectedShown = false;
  if (ready && selectedFlat) {
    const clipped = clipRectToScreen(selectedFlat.node.rect, screen);
    if (clipped) {
      applyHighlightBox(els.selectedHighlight, clipped, screen);
      els.selectedTag.textContent = highlightLabel(selectedFlat, '选中');
      els.selectedHighlight.hidden = false;
      selectedShown = true;
    } else {
      els.selectedHighlight.hidden = true;
    }
  } else {
    els.selectedHighlight.hidden = true;
  }

  let hoverShown = false;
  if (ready && hoverFlat) {
    const clipped = clipRectToScreen(hoverFlat.node.rect, screen);
    if (clipped) {
      applyHighlightBox(els.hoverHighlight, clipped, screen);
      els.hoverTag.textContent = highlightLabel(hoverFlat, '');
      els.hoverHighlight.hidden = false;
      hoverShown = true;
    } else {
      els.hoverHighlight.hidden = true;
    }
  } else {
    els.hoverHighlight.hidden = true;
  }

  els.stageNote.hidden = !(ready && selectedFlat && !selectedShown);
  if (!selectedShown && !hoverShown) {
    // nothing visible to measure
  }
  positionVisibleTags();
}

/* -------------------------------------------------------------------------- */
/* Top bar, loading & error states                                            */
/* -------------------------------------------------------------------------- */

function updateLoadingUI() {
  if (!els) return;
  const loading = state.loading;
  const syncing = state.syncing === true;
  const busy = loading || syncing;
  els.refreshBtn.disabled = busy;
  els.refreshBtn.classList.toggle('is-loading', busy);
  els.refreshBtn.setAttribute('aria-busy', busy ? 'true' : 'false');
  els.refreshBtn.title = loading ? '正在获取最新快照…' : (syncing ? '正在同步最新画面与控件树…' : '刷新快照 (F5)');
  els.refreshText.textContent = loading ? (state.snapshot ? '刷新中' : '连接中') : (syncing ? '同步中' : '刷新');
  els.topProgress.hidden = !loading;
  els.errorRetry.disabled = busy;
  els.errorRetryText.textContent = loading ? '重试中…' : (syncing ? '同步中…' : '重试');
  els.stageRetry.disabled = busy;
}

function renderTopbar() {
  if (!els) return;
  const snapshot = state.snapshot;
  const app = snapshot ? snapshot.application : null;
  const appName = app ? (app.name || app.bundleId || '未知应用') : (state.loading ? '正在读取…' : '尚未获取应用');
  const bundle = app ? (app.bundleId || app.name || '—') : (state.loading ? '连接 WebDriverAgent…' : '等待快照');
  els.appName.textContent = appName;
  els.appName.title = appName;
  els.appBundle.textContent = bundle;
  els.appBundle.title = bundle;
  if (app && app.pid !== null && Number.isFinite(app.pid)) {
    els.appPid.textContent = `PID ${app.pid}`;
    els.appPid.title = `进程 ID ${app.pid}`;
    els.appPid.hidden = false;
  } else {
    els.appPid.hidden = true;
    els.appPid.textContent = '';
    els.appPid.removeAttribute('title');
  }

  let pillState = 'idle';
  let pillText = '等待连接';
  let pillTitle = '尚未连接 WebDriverAgent';
  if (snapshot) {
    if (snapshot.sessionId) {
      pillState = 'active';
      pillText = '活跃会话';
      pillTitle = `活跃 WebDriver 会话：${snapshot.sessionId}`;
    } else {
      pillState = 'foreground';
      pillText = '当前前台应用';
      pillTitle = '当前没有活跃 WebDriver 会话，展示当前前台应用';
    }
  } else if (state.loading) {
    pillState = 'idle';
    pillText = '连接中';
    pillTitle = '正在连接 WebDriverAgent';
  } else if (state.error) {
    pillState = 'offline';
    pillText = '未连接';
    pillTitle = state.error.message;
  }
  els.sessionPill.dataset.state = pillState;
  els.sessionPill.title = pillTitle;
  els.sessionText.textContent = pillText;

  els.statNodes.textContent = snapshot ? String(snapshot.stats.nodes) : '—';
  els.statVisible.textContent = snapshot ? String(snapshot.stats.visible) : '—';

  if (state.lastUpdated) {
    const updated = state.lastUpdated;
    els.lastUpdated.textContent = formatClockTime(updated.ms);
    els.lastUpdated.dateTime = new Date(updated.ms).toISOString();
    els.lastUpdated.title = updated.source === 'server'
      ? `快照生成时间：${formatDateTime(updated.ms)}`
      : `客户端获取时间：${formatDateTime(updated.ms)}`;
  } else {
    els.lastUpdated.textContent = state.loading ? '获取中…' : '—';
    els.lastUpdated.removeAttribute('datetime');
    els.lastUpdated.title = state.loading ? '正在获取快照' : '尚未获取快照';
  }

  els.autoControl.dataset.active = state.autoRefreshMs > 0 ? 'true' : 'false';
  const autoValue = String(state.autoRefreshMs);
  if (els.autoRefresh.value !== autoValue) els.autoRefresh.value = autoValue;

  document.title = snapshot ? `${appName} · WDA Inspector` : 'WDA Inspector · iOS 界面检查器';
}

function renderErrorBanner() {
  if (!els) return;
  const error = state.error;
  if (!error) {
    els.errorBanner.hidden = true;
    return;
  }
  els.errorBanner.hidden = false;
  els.errorTitle.textContent = state.snapshot ? '刷新失败' : '加载失败';
  els.errorCode.textContent = error.detail || '错误';
  els.errorCode.hidden = !error.detail;
  els.errorMessage.textContent = error.message;
  if (state.snapshot) {
    els.errorNote.hidden = false;
    if (state.treeStale && state.previewUpdated) {
      els.errorNote.textContent = state.lastUpdated
        ? `屏幕预览已更新，但控件树仍停留在 ${formatClockTime(state.lastUpdated.ms)} 的快照；可重试同步。`
        : '屏幕预览已更新，但控件树尚未同步；可重试同步。';
    } else if (state.treeStale) {
      els.errorNote.textContent = '控件树尚未同步，屏幕仍为上次成功快照；可重试同步。';
    } else {
      els.errorNote.textContent = state.lastUpdated
        ? `已保留 ${formatClockTime(state.lastUpdated.ms)} 获取的上次成功快照，界面仍可继续检查。`
        : '已保留上次成功获取的快照，界面仍可继续检查。';
    }
  } else {
    els.errorNote.hidden = true;
    els.errorNote.textContent = '';
  }
  const busy = state.loading || state.syncing;
  els.errorRetry.disabled = busy;
  els.errorRetryText.textContent = state.loading ? '重试中…' : (state.syncing ? '同步中…' : '重试');
}

function renderStageMeta() {
  if (!els) return;
  const snapshot = state.snapshot;
  if (!snapshot) {
    els.stageMeta.textContent = state.loading ? '正在读取屏幕信息…' : (state.error ? '屏幕信息不可用' : '等待快照');
    els.stageMeta.removeAttribute('title');
    return;
  }
  if (!isScreenUsable(snapshot.screen)) {
    els.stageMeta.textContent = '屏幕尺寸无效';
    els.stageMeta.title = '快照缺少有效的 screen.width / screen.height';
    return;
  }
  let text = `${formatNumber(snapshot.screen.width)} × ${formatNumber(snapshot.screen.height)} pt`;
  if (Number.isFinite(snapshot.screen.scale) && snapshot.screen.scale > 0) text += ` · @${formatNumber(snapshot.screen.scale)}x`;
  els.stageMeta.textContent = text;
  const shot = snapshot.screenshot;
  els.stageMeta.title = shot
    ? `逻辑屏幕 ${formatNumber(snapshot.screen.width)} × ${formatNumber(snapshot.screen.height)} pt · 截图 ${formatNumber(shot.width)} × ${formatNumber(shot.height)} px`
    : '当前快照没有截图';
}

function renderStageState() {
  if (!els) return;
  const snapshot = state.snapshot;
  const screenOk = !!snapshot && isScreenUsable(snapshot.screen);
  let kind = null;
  let iconName = 'device';
  let title = '';
  let text = '';
  let showRetry = false;

  if (!snapshot && state.loading) {
    kind = 'loading';
    title = '正在读取界面快照';
    text = '连接 WebDriverAgent，正在截取屏幕并采集控件树…';
  } else if (!snapshot && state.error) {
    kind = 'error';
    iconName = 'alert';
    title = '快照加载失败';
    text = '无法获取当前界面信息，请查看上方错误提示后重试。';
    showRetry = true;
  } else if (!snapshot) {
    kind = 'empty';
    iconName = 'device';
    title = '等待获取快照';
    text = '点击下方按钮或顶栏“刷新”，读取当前设备界面。';
    showRetry = true;
  } else if (!screenOk) {
    kind = 'error';
    iconName = 'alert';
    title = '快照缺少有效屏幕尺寸';
    text = '无法建立逻辑点坐标映射，截图与控件边界暂不可用；层级树仍可浏览。';
    showRetry = true;
  } else if (!snapshot.screenshot) {
    kind = 'empty';
    iconName = 'image';
    if (snapshot.screenshotInvalid) {
      title = '截图数据无效';
      text = '快照中的截图不是有效的 Base64 图像；仍可浏览层级树与控件属性，重新获取可能解决问题。';
    } else {
      title = '暂无截图';
      text = '当前快照未包含设备截图；仍可浏览层级树与控件属性。';
    }
    showRetry = true;
  } else if (state.imageStatus === 'error') {
    kind = 'error';
    iconName = 'image';
    title = '截图无法显示';
    text = '图像数据可能已损坏或格式不受支持；层级树与控件属性仍可查看。';
    showRetry = true;
  } else if (state.imageStatus !== 'ready') {
    kind = 'loading';
    title = '正在解码截图';
    text = '正在准备设备屏幕…';
  }

  if (kind === null) {
    els.stageState.hidden = true;
    return;
  }
  els.stageState.hidden = false;
  els.stageState.dataset.kind = kind;
  els.stageStateArt.replaceChildren();
  if (kind === 'loading') {
    const spinner = createEl('span', 'spinner');
    spinner.setAttribute('aria-hidden', 'true');
    els.stageStateArt.appendChild(spinner);
  } else {
    els.stageStateArt.appendChild(createIcon(iconName, 'state-icon'));
  }
  els.stageStateTitle.textContent = title;
  els.stageStateText.textContent = text;
  els.stageRetry.hidden = !showRetry;
  els.stageRetry.disabled = state.loading;
  els.stageRetry.textContent = kind === 'error' ? '重试' : '重新获取快照';
  els.stageRetry.title = kind === 'error' ? '重试获取快照' : '重新获取当前界面快照';
}

/* -------------------------------------------------------------------------- */
/* Tree rendering                                                             */
/* -------------------------------------------------------------------------- */

function appendHighlightedText(parent, text, query) {
  const source = String(text);
  const q = query ? query.toLowerCase() : '';
  if (!q) {
    parent.textContent = source;
    return;
  }
  const lower = source.toLowerCase();
  let start = 0;
  let index = lower.indexOf(q);
  if (index === -1) {
    parent.textContent = source;
    return;
  }
  while (index !== -1) {
    if (index > start) parent.appendChild(document.createTextNode(source.slice(start, index)));
    const mark = document.createElement('mark');
    mark.textContent = source.slice(index, index + q.length);
    parent.appendChild(mark);
    start = index + q.length;
    index = lower.indexOf(q, start);
  }
  if (start < source.length) parent.appendChild(document.createTextNode(source.slice(start)));
}

function createTreeRow(flat, tabbablePath) {
  const node = flat.node;
  const q = state.searchQuery.trim();
  const searching = q.length > 0 && !!state.snapshot;
  const row = document.createElement('div');
  row.className = 'tree-row';
  row.setAttribute('role', 'treeitem');
  row.dataset.path = flat.path;
  row.dataset.tone = getTypeTone(node.type);
  row.tabIndex = flat.path === tabbablePath ? 0 : -1;
  row.setAttribute('aria-level', String(flat.depth + 1));

  const selected = state.selectedPath === flat.path;
  row.setAttribute('aria-selected', selected ? 'true' : 'false');
  const visible = isNodeVisible(node);
  const hasChildren = flat.childCount > 0;
  const childInView = searching ? state.treeChildInView.has(flat.path) : hasChildren;

  if (searching) {
    if (!state.treeMatchSet.has(flat.path) && childInView) row.classList.add('is-ancestor');
  }
  if (!visible) row.classList.add('is-invisible');

  if (childInView) {
    const expanded = searching ? true : state.expanded.has(flat.path);
    const twisty = document.createElement('span');
    twisty.className = 'tree-twisty';
    twisty.dataset.mode = searching ? 'static' : 'toggle';
    twisty.dataset.expanded = expanded ? 'true' : 'false';
    twisty.setAttribute('aria-hidden', 'true');
    twisty.title = searching ? '' : (expanded ? '折叠' : '展开');
    twisty.appendChild(createIcon('chevron'));
    row.appendChild(twisty);
    row.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  } else if (hasChildren) {
    // A search result whose descendants are filtered out: no interactive twisty.
    row.setAttribute('aria-expanded', 'false');
    const leaf = createEl('span', 'tree-leaf');
    leaf.setAttribute('aria-hidden', 'true');
    row.appendChild(leaf);
  } else {
    const leaf = createEl('span', 'tree-leaf');
    leaf.setAttribute('aria-hidden', 'true');
    row.appendChild(leaf);
  }

  const typeEl = createEl('span', 'tree-type');
  typeEl.title = node.type || 'Unknown';
  appendHighlightedText(typeEl, getDisplayType(node.type), searching ? q : '');
  row.appendChild(typeEl);

  const summary = getNodeSummary(node, searching ? q : '');
  if (summary) {
    const summaryEl = createEl('span', 'tree-summary');
    appendHighlightedText(summaryEl, summary, searching ? q : '');
    row.appendChild(summaryEl);
  }

  if (!visible) {
    const eye = createIcon('eye-off', 'tree-invisible');
    row.appendChild(eye);
  }

  row.title = `${node.type || 'Unknown'}${summary ? ` · ${summary}` : ''}${visible ? '' : ' · 不可见'}`;
  return row;
}

function renderTreeWindow() {
  if (!els) return;
  const rows = state.rows;
  const total = rows.length;
  const scroll = els.treeScroll;
  if (total === 0) {
    state.rowEls = new Map();
    els.treeRows.replaceChildren();
    els.treeSpacer.style.height = '0px';
    return;
  }
  const focusedRow = document.activeElement && typeof document.activeElement.closest === 'function'
    ? document.activeElement.closest('.tree-row')
    : null;
  const focusedPath = focusedRow && els.treeRows.contains(focusedRow) ? focusedRow.dataset.path : null;

  els.treeSpacer.style.height = `${total * TREE_ROW_HEIGHT + 8}px`;
  const viewportHeight = scroll.clientHeight || 600;
  let start = 0;
  let end = total;
  if (total > FULL_RENDER_LIMIT) {
    const maxScroll = Math.max(0, total * TREE_ROW_HEIGHT + 8 - viewportHeight);
    const scrollTop = Math.min(Math.max(0, scroll.scrollTop), maxScroll);
    start = Math.max(0, Math.floor(scrollTop / TREE_ROW_HEIGHT) - TREE_OVERSCAN);
    end = Math.min(total, Math.ceil((scrollTop + viewportHeight) / TREE_ROW_HEIGHT) + TREE_OVERSCAN);
    if (end <= start) end = Math.min(total, start + 1);
  }
  state.treeRenderStart = start;
  state.treeRenderEnd = end;
  els.treeRows.style.top = `${start * TREE_ROW_HEIGHT}px`;

  const windowRows = rows.slice(start, end);
  let tabbable = state.activeTreePath;
  if (!windowRows.some((flat) => flat.path === tabbable)) {
    const selected = state.selectedPath ? windowRows.find((flat) => flat.path === state.selectedPath) : null;
    tabbable = selected ? selected.path : (windowRows[0] ? windowRows[0].path : null);
  }
  const fragment = document.createDocumentFragment();
  const rowEls = new Map();
  for (const flat of windowRows) {
    const rowEl = createTreeRow(flat, tabbable);
    rowEls.set(flat.path, rowEl);
    fragment.appendChild(rowEl);
  }
  els.treeRows.replaceChildren(fragment);
  state.rowEls = rowEls;
  if (focusedPath && rowEls.has(focusedPath)) {
    const rowEl = rowEls.get(focusedPath);
    try {
      rowEl.focus({preventScroll: true});
    } catch {
      rowEl.focus();
    }
  }
}

function renderTree() {
  if (!els || !state.initialized) return;
  const q = state.searchQuery.trim();
  const snapshot = state.snapshot;
  const hasSnapshot = !!snapshot;
  const searching = hasSnapshot && q.length > 0;

  const matches = searching ? searchNodes(state.flatNodes, q, {includeInvisible: !state.hideInvisible}) : [];
  const rows = hasSnapshot ? buildTreeRows(state.flatNodes, {expanded: state.expanded, query: q, hideInvisible: state.hideInvisible}) : [];
  state.rows = rows;
  state.treeMatchSet = new Set(matches.map((flat) => flat.path));
  state.treeChildInView = new Set();
  if (searching) {
    for (const flat of rows) {
      if (flat.parentPath !== null) state.treeChildInView.add(flat.parentPath);
    }
  }

  const rowPaths = new Set(rows.map((flat) => flat.path));
  if (state.hoverSource === 'tree' && state.hoverPath && !rowPaths.has(state.hoverPath)) {
    state.hoverPath = null;
    state.hoverSource = null;
  }
  if (!state.activeTreePath || !rowPaths.has(state.activeTreePath)) {
    const fallback = state.selectedPath && rowPaths.has(state.selectedPath) ? state.selectedPath : (rows[0] ? rows[0].path : null);
    state.activeTreePath = fallback;
  }

  const hiddenCount = snapshot ? Math.max(0, snapshot.stats.nodes - snapshot.stats.visible) : 0;
  els.invisibleCount.textContent = snapshot ? (hiddenCount > 0 ? `${state.hideInvisible ? '已隐藏' : '不可见'} ${hiddenCount}` : '全部可见') : '—';
  els.invisibleCount.title = snapshot ? `快照中共有 ${hiddenCount} 个不可见节点（isVisible=false）` : '暂无快照';

  const noTree = !snapshot || state.flatNodes.length === 0;
  els.expandAll.disabled = searching || noTree;
  els.collapseAll.disabled = searching || noTree;
  els.expandAll.title = searching ? '搜索时自动展开匹配节点的祖先' : '展开全部节点';
  els.collapseAll.title = searching ? '搜索时自动展开匹配节点的祖先' : '折叠全部节点';

  els.searchStatus.hidden = !searching;
  if (searching) {
    let statusText;
    if (matches.length > 0) {
      statusText = `找到 ${matches.length} 个匹配`;
    } else {
      statusText = '无匹配';
      if (state.hideInvisible) {
        const allMatches = searchNodes(state.flatNodes, q, {includeInvisible: true});
        if (allMatches.length > 0) statusText += ` · ${allMatches.length} 个位于不可见节点`;
      }
    }
    els.searchStatusText.textContent = statusText;
  }

  const showSkeleton = !snapshot && state.loading;
  const showEmpty = !showSkeleton && rows.length === 0;
  els.treeSkeleton.hidden = !showSkeleton;
  els.treeEmpty.hidden = !showEmpty;

  if (showEmpty) {
    let iconName = 'layers';
    let title = '';
    let text = '';
    let showClear = false;
    if (!snapshot) {
      if (state.error) {
        iconName = 'alert';
        title = '无法加载控件层级';
        text = '请查看上方错误提示并重试获取快照。';
      } else {
        iconName = 'layers';
        title = '尚未加载控件层级';
        text = '点击顶栏的刷新按钮获取当前界面快照。';
      }
    } else if (searching) {
      iconName = 'search';
      title = '无匹配控件';
      showClear = true;
      if (state.hideInvisible) {
        const allMatches = searchNodes(state.flatNodes, q, {includeInvisible: true});
        if (allMatches.length > 0) {
          text = `已隐藏不可见节点；关闭“隐藏不可见”可查看 ${allMatches.length} 个匹配。`;
        } else {
          text = `未找到包含“${q}”的类型、标签、名称、值或标识符。`;
        }
      } else {
        text = `未找到包含“${q}”的类型、标签、名称、值或标识符。`;
      }
    } else if (state.flatNodes.length === 0) {
      iconName = 'layers';
      title = '控件树为空';
      text = '当前快照没有可显示的控件节点。';
    } else if (state.hideInvisible) {
      iconName = 'eye-off';
      title = '没有可见控件';
      text = '所有节点都被标记为不可见；关闭“隐藏不可见”可查看全部节点。';
    } else {
      iconName = 'tree';
      title = '暂无可显示的控件';
      text = '当前快照的控件层级中没有可显示的节点。';
    }
    els.treeEmptyUse.setAttribute('href', `#i-${iconName}`);
    els.treeEmptyTitle.textContent = title;
    els.treeEmptyText.textContent = text;
    els.treeEmptyClear.hidden = !showClear;
  }

  if (rows.length === 0) {
    state.rowEls = new Map();
    els.treeRows.replaceChildren();
    els.treeSpacer.style.height = '0px';
  } else {
    renderTreeWindow();
  }
  updateOverlay();
}

/* -------------------------------------------------------------------------- */
/* Details rendering                                                          */
/* -------------------------------------------------------------------------- */

function isBooleanFieldKey(key) {
  return BOOLEAN_FIELD_KEYS.has(key) || /^(?:is|has|should|can)[A-Z]/.test(key);
}

function booleanLabel(value) {
  if (flagIsTrue(value)) return true;
  if (flagIsFalse(value)) return false;
  return null;
}

function getDetailEntries(node) {
  const present = new Set(
    Object.keys(node).filter((key) => key !== 'children' && key !== 'rect' && !DRAGON_KEYS.has(key) && !isEmptyValue(node[key])),
  );
  const ordered = [];
  for (const key of DETAIL_KEY_ORDER) {
    if (present.has(key)) {
      ordered.push(key);
      present.delete(key);
    }
  }
  for (const key of Object.keys(node)) {
    if (present.has(key)) {
      ordered.push(key);
      present.delete(key);
    }
  }
  return ordered.map((key) => ({key, value: node[key]}));
}

function buildPropRow(key, value) {
  const row = createEl('div', 'prop-row');
  const structured = isRecord(value) || Array.isArray(value);
  const textValue = typeof value === 'string' ? value : null;
  if (structured || (textValue !== null && (textValue.length > 44 || textValue.includes('\n')))) {
    row.classList.add('prop-row--stack');
  }
  const keyBox = createEl('div', 'prop-key');
  keyBox.appendChild(createEl('code', 'prop-key-code', key));
  const zh = FIELD_LABELS[key];
  if (zh) keyBox.appendChild(createEl('span', 'prop-key-zh', zh));

  const valBox = createEl('div', 'prop-val');
  let boolValue = null;
  if (typeof value === 'boolean' || isBooleanFieldKey(key)) boolValue = booleanLabel(value);
  if (boolValue !== null) {
    const chip = createEl('span', `bool-chip bool-chip--${boolValue ? 'yes' : 'no'}`);
    chip.appendChild(createEl('i', 'bool-dot'));
    chip.appendChild(document.createTextNode(boolValue ? '是' : '否'));
    valBox.appendChild(chip);
  } else if (structured) {
    let serialized;
    try {
      serialized = JSON.stringify(value, null, 2);
    } catch {
      serialized = String(value);
    }
    if (serialized === undefined) serialized = String(value);
    valBox.appendChild(createEl('pre', 'prop-json', serialized));
  } else if (typeof value === 'number') {
    valBox.appendChild(createEl('span', 'prop-number', String(value)));
  } else if (typeof value === 'string') {
    valBox.appendChild(createEl('span', 'prop-text', value));
  } else {
    valBox.appendChild(createEl('span', 'prop-text', String(value)));
  }
  row.appendChild(keyBox);
  row.appendChild(valBox);
  return row;
}

function describeRectPlacement(rect, screen) {
  if (!isRecord(rect) || !isScreenUsable(screen)) return null;
  const x = toFiniteNumber(rect.x) ?? 0;
  const y = toFiniteNumber(rect.y) ?? 0;
  const width = toFiniteNumber(rect.width) ?? 0;
  const height = toFiniteNumber(rect.height) ?? 0;
  if (!(width > 0) || !(height > 0)) return {label: '零尺寸', tone: 'warn'};
  if (x >= 0 && y >= 0 && x + width <= screen.width && y + height <= screen.height) return {label: '屏幕内', tone: 'ok'};
  const disjoint = x >= screen.width || y >= screen.height || x + width <= 0 || y + height <= 0;
  return disjoint ? {label: '屏幕外', tone: 'danger'} : {label: '部分在屏幕外', tone: 'warn'};
}

function createFlagChips(node) {
  const chips = [];
  if (OWN.call(node, 'isVisible')) {
    if (isNodeVisible(node)) chips.push(['可见', 'ok']);
    else chips.push(['不可见', 'warn']);
  }
  if (OWN.call(node, 'isEnabled') && flagIsFalse(node.isEnabled)) chips.push(['已禁用', 'danger']);
  if (flagIsTrue(node.isFocused)) chips.push(['聚焦中', 'focus']);
  if (flagIsTrue(node.isSelected)) chips.push(['已选中', 'focus']);
  if (OWN.call(node, 'isAccessible') && isNodeAccessible(node)) chips.push(['可访问', 'ok']);
  if (chips.length === 0) return null;
  const wrap = createEl('div', 'detail-flags');
  for (const [label, tone] of chips) wrap.appendChild(createEl('span', `flag-chip flag-chip--${tone}`, label));
  return wrap;
}

function createSection(title, meta, content) {
  const section = createEl('section', 'detail-section');
  const head = createEl('div', 'section-head');
  head.appendChild(createEl('h4', 'section-title', title));
  if (meta) head.appendChild(createEl('span', 'section-meta', meta));
  section.appendChild(head);
  if (content) section.appendChild(content);
  return section;
}

function buildDetailsContent(flat) {
  const fragment = document.createDocumentFragment();
  const node = flat.node;
  const screen = state.snapshot ? state.snapshot.screen : {width: 0, height: 0, scale: 1};

  // Hero: type, index path, human title, status flags.
  const hero = createEl('div', 'detail-hero');
  const kicker = createEl('div', 'detail-kicker');
  const typeChip = createEl('span', 'type-chip');
  typeChip.dataset.tone = getTypeTone(node.type);
  typeChip.appendChild(createEl('span', 'type-dot'));
  typeChip.appendChild(document.createTextNode(node.type || 'Unknown'));
  const pathCode = createEl('code', 'detail-path', `#${flat.path}`);
  pathCode.title = '节点路径（按子节点索引；刷新后用于保持选中）';
  kicker.append(typeChip, pathCode);
  const titleText = getNodeTitle(node);
  const title = createEl('h3', 'detail-title', titleText);
  title.title = titleText;
  hero.append(kicker, title);
  const flags = createFlagChips(node);
  if (flags) hero.appendChild(flags);
  fragment.appendChild(hero);

  // Hierarchy: clickable ancestors + current node.
  const chain = getAncestorPaths(flat.path)
    .map((path) => state.flatByPath.get(path))
    .filter(Boolean)
    .concat([flat]);
  const lineage = createEl('nav', 'lineage');
  lineage.setAttribute('aria-label', '控件层级路径');
  chain.forEach((item, index) => {
    if (index > 0) {
      const separator = createEl('span', 'crumb-sep', '›');
      separator.setAttribute('aria-hidden', 'true');
      lineage.appendChild(separator);
    }
    const itemType = getDisplayType(item.node.type);
    const itemSummary = getNodeSummary(item.node);
    if (index === chain.length - 1) {
      const current = createEl('span', 'crumb crumb--current', itemType);
      current.setAttribute('aria-current', 'location');
      current.title = `${item.node.type || 'Unknown'}${itemSummary ? ` · ${itemSummary}` : ''}`;
      lineage.appendChild(current);
    } else {
      const button = createEl('button', 'crumb', itemType);
      button.type = 'button';
      button.title = `选中父级：${item.node.type || 'Unknown'}${itemSummary ? ` · ${itemSummary}` : ''}`;
      button.setAttribute('aria-label', `选中父级 ${itemType}`);
      button.addEventListener('click', () => selectNode(item.path, {source: 'lineage'}));
      lineage.appendChild(button);
    }
  });
  fragment.appendChild(createSection('层级路径', `${chain.length} 层`, lineage));

  // Geometry: logical points, x/y/w/h, centre, placement & screen size.
  const geometry = createEl('div', 'geometry');
  const rect = isRecord(node.rect) ? node.rect : null;
  if (rect) {
    const x = toFiniteNumber(rect.x) ?? 0;
    const y = toFiniteNumber(rect.y) ?? 0;
    const width = toFiniteNumber(rect.width) ?? 0;
    const height = toFiniteNumber(rect.height) ?? 0;
    const grid = createEl('div', 'geo-grid');
    for (const [key, value] of [['x', x], ['y', y], ['width', width], ['height', height]]) {
      const cell = createEl('div', 'geo-cell');
      cell.title = `${key} = ${formatNumber(value)} pt`;
      cell.append(createEl('span', 'geo-key', key), createEl('span', 'geo-val', formatNumber(value)));
      grid.appendChild(cell);
    }
    geometry.appendChild(grid);
    const foot = createEl('div', 'geo-foot');
    foot.append(
      createEl('span', 'geo-center-label', '中心坐标'),
      createEl('span', 'geo-center-value', `(${formatNumber(x + width / 2)}, ${formatNumber(y + height / 2)})`),
    );
    const placement = describeRectPlacement(rect, screen);
    if (placement) foot.appendChild(createEl('span', `geo-status geo-status--${placement.tone}`, placement.label));
    geometry.appendChild(foot);
    const scaleText = Number.isFinite(screen.scale) && screen.scale > 0 ? ` · @${formatNumber(screen.scale)}x` : '';
    geometry.appendChild(createEl(
      'div',
      'geo-screen',
      isScreenUsable(screen) ? `屏幕 ${formatNumber(screen.width)} × ${formatNumber(screen.height)} pt${scaleText}` : '屏幕尺寸不可用',
    ));
  } else {
    geometry.appendChild(createEl('div', 'geometry-empty', '该节点未提供 rect 边界数据。'));
  }
  fragment.appendChild(createSection('几何边界', 'rect · 逻辑点 pt', geometry));

  // Every present and non-empty attribute (rect/children are handled elsewhere).
  const entries = getDetailEntries(node);
  const props = createEl('div', 'props');
  if (entries.length === 0) props.appendChild(createEl('div', 'props-empty', '该控件没有其它可显示的属性。'));
  else for (const entry of entries) props.appendChild(buildPropRow(entry.key, entry.value));
  fragment.appendChild(createSection('属性', `${entries.length} 项`, props));

  return fragment;
}

function buildDetailsKey(flat) {
  const ancestors = getAncestorPaths(flat.path).map((path) => {
    const parent = state.flatByPath.get(path);
    if (!parent) return null;
    return [parent.node.type, parent.node.label, parent.node.name, parent.node.rawIdentifier];
  });
  return JSON.stringify([flat.path, flat.node, ancestors, state.snapshot ? state.snapshot.screen : null]);
}

function renderDetails() {
  if (!els) return;
  const flat = state.selectedPath ? state.flatByPath.get(state.selectedPath) : null;
  if (!flat) {
    els.detailsContent.hidden = true;
    els.detailsEmpty.hidden = false;
    els.copyBtn.disabled = true;
    els.copyBtn.title = '选择控件后可复制 JSON';
    resetCopyButton();
    state.lastDetailsKey = null;
    state.lastDetailsPath = null;
    const snapshot = state.snapshot;
    let title = '尚未选择控件';
    let text = '将鼠标移到设备屏幕上预览并点击控件，固定选中后在此查看全部属性；也可以从左侧层级树选择。';
    let showHints = true;
    if (!snapshot && state.loading) {
      title = '正在读取界面快照';
      text = '控件属性会在快照加载完成后显示。';
      showHints = false;
    } else if (!snapshot && state.error) {
      title = '暂时无法查看属性';
      text = '快照加载失败，请查看顶部错误提示并重试。';
      showHints = false;
    } else if (!snapshot) {
      title = '尚未获取控件数据';
      text = '点击刷新按钮获取当前界面快照。';
      showHints = false;
    } else if (state.flatNodes.length === 0) {
      title = '当前没有可选控件';
      text = '当前快照的控件树为空，无法选择控件。';
      showHints = false;
    }
    els.detailsEmptyTitle.textContent = title;
    els.detailsEmptyText.textContent = text;
    els.detailsEmptyHints.hidden = !showHints;
    return;
  }

  els.detailsEmpty.hidden = true;
  els.detailsContent.hidden = false;
  els.copyBtn.disabled = false;
  els.copyBtn.title = '复制选中控件的属性 JSON（不含 children）';

  const key = buildDetailsKey(flat);
  if (key === state.lastDetailsKey) return;
  const samePath = state.lastDetailsPath === flat.path;
  const previousScroll = samePath ? els.detailsBody.scrollTop : 0;
  const fragment = buildDetailsContent(flat);
  els.detailsContent.replaceChildren(fragment);
  state.lastDetailsKey = key;
  state.lastDetailsPath = flat.path;
  els.detailsBody.scrollTop = samePath ? previousScroll : 0;
}

function renderAll() {
  if (!els) return;
  updateLoadingUI();
  renderTopbar();
  renderErrorBanner();
  renderStageMeta();
  applyScreenshotLayout();
  renderStageState();
  renderTree();
  renderDetails();
  updateOverlay();
  updatePointerCoords();
  updateActionUI();
}

/* -------------------------------------------------------------------------- */
/* Device actions: mode switch, action bar, gestures                          */
/* -------------------------------------------------------------------------- */

const ACTION_TIMEOUT_MS = 25000;
const TEXT_ACTION_TIMEOUT_MS = 90000;
// Live screenshots are polled while an action runs (and until the screen
// settles) so the browser can show the device's new frame before the action
// request itself finishes waiting for XCTest quiescence.
const LIVE_PREVIEW_INTERVAL_MS = 60;
const LIVE_PREVIEW_MAX_MS = 4500;
const LIVE_PREVIEW_MAX_AFTER_POST_MS = 1800;
const LIVE_PREVIEW_NO_CHANGE_GRACE_MS = 300;
const LIVE_PREVIEW_SETTLE_FRAMES = 2;
const LIVE_PREVIEW_MAX_FAILURES = 4;
// Home switches away from the inspected app. Give SpringBoard a moment to
// finish the transition before starting the inspector snapshot; an immediate
// snapshot can resolve the old application and stall in XCTest quiescence.
const HOME_REFRESH_DELAY_MS = 600;

/**
 * Decide when the live screenshot watcher can stop polling. Pure helper so the
 * timing rules are unit-testable without a DOM.
 */
export function shouldStopLivePreview({
  startedAt = 0,
  now = 0,
  postDone = false,
  postSucceeded = false,
  postDoneAt = null,
  changed = false,
  stableFrames = 0,
} = {}) {
  if (!Number.isFinite(startedAt) || !Number.isFinite(now)) return true;
  if (postDone) {
    if (!postSucceeded) return true;
    if (changed && stableFrames >= LIVE_PREVIEW_SETTLE_FRAMES) return true;
    if (postDoneAt !== null && Number.isFinite(postDoneAt)) {
      if (!changed && now - postDoneAt >= LIVE_PREVIEW_NO_CHANGE_GRACE_MS) return true;
      if (now - postDoneAt >= LIVE_PREVIEW_MAX_AFTER_POST_MS) return true;
    }
  }
  return now - startedAt >= LIVE_PREVIEW_MAX_MS;
}

function isSnapshotUsable() {
  return !!(state.snapshot && isScreenUsable(state.snapshot.screen));
}

function isActionBusy() {
  return !!(state.action && state.action.inFlight);
}

function currentTextTarget() {
  // The old tree's coordinates may no longer match the fresh preview. Fall
  // back to the device's current keyboard focus until the matching tree lands.
  if (state.treeStale) return {...EMPTY_TEXT_TARGET};
  return resolveTextTarget(state.flatByPath, state.selectedPath, state.snapshot ? state.snapshot.screen : null);
}

function applyModeUI() {
  if (!els) return;
  const operate = state.mode === 'operate';
  els.modeInspect.setAttribute('aria-pressed', operate ? 'false' : 'true');
  els.modeOperate.setAttribute('aria-pressed', operate ? 'true' : 'false');
  els.stagePanel.dataset.mode = state.mode;
  els.stageHint.textContent = operate
    ? '交互模式 · 单击点按 · 拖动滑动 · 长按 0.6s · 右键长按 0.8s'
    : '查看模式 · 悬停预览 · 点击选中 · 空白取消';
  els.stageModeBadge.hidden = !operate;
}

function setMode(nextMode, {announce = true} = {}) {
  const mode = nextMode === 'operate' ? 'operate' : 'inspect';
  if (mode === state.mode) return;
  cancelActiveGesture();
  state.mode = mode;
  state.action.last = null;
  if (mode === 'operate' && state.hoverSource === 'canvas') {
    state.hoverPath = null;
    state.hoverSource = null;
    updateOverlay();
  }
  applyModeUI();
  updateActionUI();
  if (announce) {
    showToast(mode === 'operate'
      ? '已进入交互模式：鼠标手势会发送到设备'
      : '已进入查看模式：仅浏览与选择控件', 'info', 2600);
  }
}

function updateActionTargetUI() {
  if (!els) return;
  const target = currentTextTarget();
  if (target.path) {
    const flat = state.flatByPath.get(target.path);
    const summary = flat && flat.node ? getNodeSummary(flat.node) : '';
    els.actionTarget.textContent = `文本目标：${target.type}${summary ? ` · ${summary}` : ''}（发送时点按控件中心）`;
    els.actionTarget.title = `已选中可输入控件 #${target.path}：发送文本前会先点按 ${target.type} 中心 (${formatNumber(target.x)}, ${formatNumber(target.y)})。`;
    els.actionTarget.dataset.targeted = 'true';
  } else {
    const syncing = state.treeStale;
    els.actionTarget.textContent = syncing ? '文本目标：当前焦点（控件树同步中）' : '文本目标：当前焦点（选中可输入控件可自动定位）';
    els.actionTarget.title = syncing
      ? '控件树仍在同步：为避免旧坐标误导，本次文本会直接发送到设备当前聚焦的输入框。'
      : '未选中可输入控件：文本会发送到设备当前聚焦的输入框。可在查看模式点击或从层级树选中 TextField / TextView 等可输入控件，发送时会先点按该控件中心。';
    els.actionTarget.dataset.targeted = 'false';
  }
}

function renderActionStatus() {
  if (!els) return;
  const active = state.action.inFlight;
  const last = state.action.last;
  let tone = 'idle';
  let text = '等待快照';
  if (active) {
    tone = 'busy';
    text = `正在${active.description}…`;
  } else if (state.mode !== 'operate') {
    tone = 'idle';
    text = '查看模式（只读）';
  } else if (last && last.message) {
    tone = last.tone || 'idle';
    text = last.message;
  } else if (isSnapshotUsable()) {
    tone = 'idle';
    text = '就绪';
  }
  els.actionStatus.dataset.tone = tone;
  els.actionStatusText.textContent = text;
  els.actionStatus.title = text;
}

function currentSyncStatus() {
  const preview = state.previewUpdated === true;
  if (state.syncing) {
    if (state.syncPhase === 'tree') {
      return {tone: 'sync', text: preview ? '屏幕已更新 · 控件树同步中…' : '正在同步控件树…'};
    }
    return {tone: 'sync', text: preview ? '屏幕已更新 · 正在同步…' : '正在更新屏幕画面…'};
  }
  if (state.treeStale) {
    if (state.error) {
      return {tone: 'error', text: preview ? '屏幕已更新 · 控件树未更新' : '画面未更新 · 请重试'};
    }
    return {tone: 'warn', text: '控件树可能已过期 · 请刷新'};
  }
  return null;
}

function updateActionUI() {
  if (!els) return;
  const usable = isSnapshotUsable();
  const busy = isActionBusy();
  const enabled = canUseActionControls({mode: state.mode, usable, busy});
  els.actionText.disabled = !enabled;
  els.actionClear.disabled = !enabled;
  els.actionSendText.disabled = !enabled;
  for (const button of els.keyButtons) button.disabled = !enabled;
  els.actionBar.dataset.enabled = enabled ? 'true' : 'false';
  els.actionBar.dataset.busy = busy ? 'true' : 'false';
  const active = state.action.inFlight;
  for (const button of [els.actionSendText, ...els.keyButtons]) {
    const activeButton = !!active && active.buttonId === button.id;
    button.classList.toggle('is-busy', activeButton);
    if (activeButton) button.setAttribute('aria-busy', 'true');
    else button.removeAttribute('aria-busy');
  }
  const sendBusy = !!active && active.buttonId === els.actionSendText.id;
  els.actionSendLabel.textContent = sendBusy ? '发送中…' : '发送';
  els.actionSendIcon.setAttribute('href', sendBusy ? '#i-refresh' : '#i-send');
  const sync = busy ? null : currentSyncStatus();
  els.stageBusy.hidden = !(busy || sync);
  els.stageBusy.dataset.tone = busy ? 'busy' : (sync ? sync.tone : '');
  els.stageBusyText.textContent = busy && active
    ? `正在${active.description}…${state.previewUpdated ? ' · 画面已更新' : ''}`
    : (sync ? sync.text : '正在操作…');
  els.stagePanel.dataset.busy = busy ? 'true' : 'false';
  updateActionTargetUI();
  renderActionStatus();
}

function reportActionValidationError(message) {
  state.action.last = {tone: 'error', message};
  updateActionUI();
  showToast(message, 'error', 4200);
}

async function postAction(endpoint, body, timeoutMs = ACTION_TIMEOUT_MS) {
  const controller = new AbortController();
  let timer = null;
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  const timeoutMessage = `操作超时（${seconds} 秒），设备可能正忙，请稍后重试`;
  const work = (async () => {
    let response;
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {'Content-Type': 'application/json', Accept: 'application/json'},
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch {
      if (controller.signal.aborted) return {ok: false, message: timeoutMessage};
      return {ok: false, message: '无法连接到 WebDriverAgent，请检查网络后重试'};
    }
    let text;
    try {
      text = await response.text();
    } catch {
      if (controller.signal.aborted) return {ok: false, message: timeoutMessage};
      return {ok: false, message: '读取操作响应失败，连接可能已中断'};
    }
    return parseActionResponse({
      ok: response.ok === true,
      status: response.status,
      statusText: response.statusText,
      text,
      fallback: '操作失败',
    });
  })();
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      try {
        controller.abort();
      } catch {
        // ignore abort failures
      }
      resolve({ok: false, message: timeoutMessage});
    }, timeoutMs);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function renderSyncUI() {
  if (!els) return;
  updateLoadingUI();
  updateActionUI();
  updateOverlay();
}

async function requestPreviewScreenshot(signal) {
  const response = await fetchImpl(`${SCREENSHOT_ENDPOINT}?ts=${Date.now()}`, {
    method: 'GET',
    cache: 'no-store',
    credentials: 'same-origin',
    headers: {Accept: 'image/png'},
    signal,
  });
  if (!response.ok) throw new Error(`screenshot HTTP ${response.status}`);
  const blob = await response.blob();
  if (!blob || blob.size === 0) throw new Error('empty screenshot');
  if (blob.type && !blob.type.toLowerCase().startsWith('image/')) throw new Error('unexpected screenshot type');
  const buffer = await blob.arrayBuffer();
  return {blob, hash: hashScreenshotBytes(buffer)};
}

function applyLivePreviewBlob(blob, hash) {
  if (!els || !els.screenshot) return;
  let url;
  try {
    url = URL.createObjectURL(blob);
  } catch {
    return;
  }
  applyImageSource(url, {hash});
  state.previewUpdated = true;
  state.treeStale = true;
  renderSyncUI();
  renderStageState();
}

async function watchLiveScreenshots(sync) {
  // Seed the comparison with the image already on screen. Otherwise a change
  // that is visible on the very first poll would be mistaken for a baseline
  // and never previewed (or resynced after an action error).
  let lastHash = sync.baselineHash || null;
  let stableFrames = 0;
  let consecutiveFailures = 0;
  try {
    while (!sync.stopped && actionSync === sync && actionEpoch === sync.epoch) {
      let frame;
      try {
        frame = await requestPreviewScreenshot(sync.abort.signal);
        consecutiveFailures = 0;
      } catch {
        if (sync.stopped || actionSync !== sync || actionEpoch !== sync.epoch) return;
        // Screenshot polling is best-effort: retry a transient capture failure a
        // few times, then let the full snapshot take over.
        consecutiveFailures += 1;
        if (consecutiveFailures >= LIVE_PREVIEW_MAX_FAILURES) return;
        await new Promise((resolve) => setTimeout(resolve, LIVE_PREVIEW_INTERVAL_MS));
        continue;
      }
      if (sync.stopped || actionSync !== sync || actionEpoch !== sync.epoch) return;
      if (lastHash === null) {
        lastHash = frame.hash;
        stableFrames = 0;
        sync.changed = true;
        applyLivePreviewBlob(frame.blob, frame.hash);
      } else if (frame.hash !== lastHash) {
        lastHash = frame.hash;
        stableFrames = 0;
        sync.changed = true;
        applyLivePreviewBlob(frame.blob, frame.hash);
      } else {
        stableFrames += 1;
      }
      if (shouldStopLivePreview({
        startedAt: sync.startedAt,
        now: nowMs(),
        postDone: sync.postDone,
        postSucceeded: sync.postSucceeded,
        postDoneAt: sync.postDoneAt,
        changed: sync.changed,
        stableFrames,
      })) return;
      await new Promise((resolve) => setTimeout(resolve, LIVE_PREVIEW_INTERVAL_MS));
    }
  } finally {
    sync.watchDone = true;
    // Starting the tree snapshot only after the preview has settled avoids
    // capturing transitional hierarchies (e.g. 323 nodes mid-navigation) that
    // would immediately become stale once the animation finishes.
    if (!sync.stopped && actionSync === sync && sync.epoch === actionEpoch
        && sync.postDone && sync.postSucceeded) {
      startActionRefresh(sync);
    }
  }
}

function beginActionSync(refreshDelayMs = 0) {
  if (actionSync) {
    actionSync.stopped = true;
    if (actionSync.refreshTimer !== null && actionSync.refreshTimer !== undefined) {
      clearTimeout(actionSync.refreshTimer);
      actionSync.refreshTimer = null;
    }
    try {
      actionSync.abort.abort();
    } catch {
      // ignore abort failures
    }
  }
  actionEpoch += 1;
  const hadStaleView = state.treeStale === true;
  const hadPreview = state.previewUpdated === true;
  const baselineHash = typeof state.imageHash === 'string' && state.imageHash ? state.imageHash : null;
  const sync = {
    epoch: actionEpoch,
    startedAt: nowMs(),
    postDone: false,
    postSucceeded: false,
    postDoneAt: null,
    stopped: false,
    changed: false,
    watchDone: false,
    refreshScheduled: false,
    hadStaleView,
    baselineHash,
    refreshDelayMs: Number.isFinite(refreshDelayMs) && refreshDelayMs > 0 ? refreshDelayMs : 0,
    refreshTimer: null,
    abort: new AbortController(),
  };
  actionSync = sync;
  state.syncing = true;
  state.syncPhase = 'screenshot';
  // A previous action's live preview stays on screen while the next action is
  // in flight, so do not pretend the display matches the old tree again.
  state.previewUpdated = hadStaleView && hadPreview;
  state.treeStale = true;
  if (state.hoverSource === 'canvas' || state.hoverSource === 'tree') {
    state.hoverPath = null;
    state.hoverSource = null;
  }
  renderSyncUI();
  void watchLiveScreenshots(sync);
  return sync;
}

function finishActionSyncForEpoch(epoch, {stale = false, keepPreview = false} = {}) {
  if (epoch !== actionEpoch) return;
  if (actionSync && actionSync.refreshTimer !== null && actionSync.refreshTimer !== undefined) {
    clearTimeout(actionSync.refreshTimer);
    actionSync.refreshTimer = null;
  }
  if (actionSync) {
    actionSync.stopped = true;
    try {
      actionSync.abort.abort();
    } catch {
      // ignore abort failures
    }
    actionSync = null;
  }
  state.syncing = false;
  state.syncPhase = 'idle';
  state.treeStale = stale;
  if (!keepPreview) state.previewUpdated = false;
}

function startActionRefresh(sync) {
  if (!sync || actionSync !== sync || sync.epoch !== actionEpoch) return;
  if (sync.refreshScheduled) return;
  sync.refreshScheduled = true;
  const run = () => {
    sync.refreshTimer = null;
    if (actionSync !== sync || sync.epoch !== actionEpoch) return;
    void refresh({reason: 'action'});
  };
  if (sync.refreshDelayMs > 0) {
    sync.refreshTimer = setTimeout(run, sync.refreshDelayMs);
  } else {
    run();
  }
}

function markActionSyncPostSuccess(sync) {
  if (!sync || actionSync !== sync || sync.epoch !== actionEpoch) return;
  sync.postDone = true;
  sync.postSucceeded = true;
  sync.postDoneAt = nowMs();
  state.syncPhase = 'tree';
  renderSyncUI();
  // If the screenshot watcher already stopped (long action or settled before
  // the response arrived), start the snapshot now; otherwise its finally block
  // starts it once the preview has stabilized.
  if (sync.watchDone) startActionRefresh(sync);
}

function handleActionSyncFailure(sync) {
  if (!sync || actionSync !== sync || sync.epoch !== actionEpoch) return;
  sync.postDone = true;
  sync.postSucceeded = false;
  sync.postDoneAt = nowMs();
  sync.stopped = true;
  try {
    sync.abort.abort();
  } catch {
    // ignore abort failures
  }
  if (state.previewUpdated || sync.hadStaleView) {
    // Either this action changed the screen even though its request reported an
    // error (for example a timeout after the tap was already delivered), or an
    // earlier action's preview was still ahead of the tree. Keep the live frame
    // and resync the tree in the background.
    state.syncing = true;
    state.syncPhase = 'tree';
    state.treeStale = true;
    renderSyncUI();
    startActionRefresh(sync);
    return;
  }
  actionSync = null;
  state.syncing = false;
  state.syncPhase = 'idle';
  state.treeStale = false;
  state.previewUpdated = false;
  renderSyncUI();
}

async function executeAction({
  kind,
  description,
  buttonId = null,
  endpoint,
  body,
  timeoutMs = ACTION_TIMEOUT_MS,
  successMessage,
  onSuccess = null,
  sensitive = '',
  refreshDelayMs = 0,
}) {
  if (state.mode !== 'operate' || state.action.inFlight) return false;
  state.action.inFlight = {kind, description, buttonId};
  state.action.last = null;
  updateActionUI();
  const sync = beginActionSync(refreshDelayMs);
  let succeeded = false;
  try {
    const result = await postAction(endpoint, body, timeoutMs);
    if (!result.ok) throw new Error(result.message || '操作失败，请重试');
    if (onSuccess) onSuccess(result.payload);
    const message = typeof successMessage === 'function' ? successMessage(result.payload) : (successMessage || '操作成功');
    state.action.last = {tone: 'success', message};
    showToast(message, 'success', 2800);
    succeeded = true;
  } catch (error) {
    let message = error && typeof error.message === 'string' && error.message.trim() !== '' ? error.message : '操作失败，请重试';
    message = redactSensitiveText(message, sensitive);
    state.action.last = {tone: 'error', message};
    showToast(`操作失败：${message}`, 'error', 5200);
  } finally {
    state.action.inFlight = null;
    updateActionUI();
  }
  if (sync && actionSync === sync && sync.epoch === actionEpoch) {
    if (succeeded) markActionSyncPostSuccess(sync);
    else handleActionSyncFailure(sync);
  }
  return succeeded;
}

function performGesture(request) {
  if (state.mode !== 'operate' || !request || state.action.inFlight) return;
  const body = request.body;
  let description = request.label;
  let successMessage = `已${request.label}`;
  if (request.kind === 'tap') {
    description = `点按 (${formatNumber(body.x)}, ${formatNumber(body.y)})`;
    successMessage = `已点按 (${formatNumber(body.x)}, ${formatNumber(body.y)})`;
  } else if (request.kind === 'longPress') {
    description = `长按 (${formatNumber(body.x)}, ${formatNumber(body.y)})`;
    successMessage = `已长按 (${formatNumber(body.x)}, ${formatNumber(body.y)})`;
  } else if (request.kind === 'swipe') {
    description = '滑动';
    successMessage = `已滑动 (${formatNumber(body.fromX)}, ${formatNumber(body.fromY)}) → (${formatNumber(body.toX)}, ${formatNumber(body.toY)})`;
  }
  void executeAction({kind: request.kind, description, endpoint: request.endpoint, body, successMessage});
}

function handleKeyClick(event) {
  const button = event.currentTarget;
  if (!button || !(button instanceof Element)) return;
  if (state.mode !== 'operate') {
    showToast('当前为查看模式（只读），请切换到交互模式后再发送按键', 'info', 2600);
    return;
  }
  if (state.action.inFlight) return;
  if (!isSnapshotUsable()) {
    showToast('快照尚未就绪，暂不能发送按键', 'info', 2400);
    return;
  }
  const request = buildKeyAction(button.dataset.actionKey || '');
  if (!request.ok) {
    reportActionValidationError(request.error);
    return;
  }
  void executeAction({
    kind: 'key',
    description: `发送按键 ${request.label}`,
    buttonId: button.id,
    endpoint: request.endpoint,
    body: request.body,
    successMessage: `已发送按键：${request.label}`,
    refreshDelayMs: request.body.key === 'home' ? HOME_REFRESH_DELAY_MS : 0,
  });
}

function handleTextSubmit(event) {
  if (event) event.preventDefault();
  if (state.mode !== 'operate') {
    showToast('当前为查看模式（只读），请切换到交互模式后再发送文本', 'info', 2600);
    return;
  }
  if (state.action.inFlight) return;
  if (!isSnapshotUsable()) {
    showToast('快照尚未就绪，暂不能发送文本', 'info', 2400);
    return;
  }
  const text = els.actionText.value;
  const clear = els.actionClear.checked === true;
  const target = currentTextTarget();
  const screen = state.snapshot.screen;
  const validation = validateTextAction({
    text,
    clear,
    target: target.path ? {x: target.x, y: target.y} : null,
    screen,
  });
  if (!validation.ok) {
    reportActionValidationError(validation.error);
    try {
      els.actionText.focus({preventScroll: true});
    } catch {
      // ignore focus problems
    }
    return;
  }
  const characterCount = text.length;
  const targetType = target.path ? target.type : null;
  const formHadFocus = document.activeElement === els.actionText
    || document.activeElement === els.actionSendText
    || document.activeElement === els.actionClear;
  void executeAction({
    kind: 'text',
    description: '发送文本',
    buttonId: els.actionSendText.id,
    endpoint: ACTION_ENDPOINTS.text,
    body: validation.body,
    timeoutMs: TEXT_ACTION_TIMEOUT_MS,
    sensitive: text,
    successMessage: (payload) => {
      const length = payload && Number.isFinite(payload.textLength) ? payload.textLength : characterCount;
      const clearApplied = payload && typeof payload.clear === 'boolean' ? payload.clear : clear;
      let message;
      if (clearApplied) message = length > 0 ? `已清空并输入 ${length} 个字符` : '已清空输入框';
      else message = `已输入 ${length} 个字符`;
      if (targetType) message += ` · 目标 ${targetType}`;
      return message;
    },
    onSuccess: () => {
      els.actionText.value = '';
    },
  }).then(() => {
    if (!formHadFocus || !els || els.actionText.disabled) return;
    const activeNow = document.activeElement;
    if (activeNow && activeNow !== document.body && activeNow !== els.actionText) return;
    try {
      els.actionText.focus({preventScroll: true});
    } catch {
      // ignore focus problems
    }
  });
}

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
}

function hideGestureGhost() {
  if (!els) return;
  els.gestureOrigin.hidden = true;
  els.gestureLine.hidden = true;
  els.gestureOrigin.style.left = '';
  els.gestureOrigin.style.top = '';
  els.gestureLine.style.left = '';
  els.gestureLine.style.top = '';
  els.gestureLine.style.width = '0px';
  els.gestureLine.style.transform = '';
}

function showGestureOrigin(event) {
  if (!els) return;
  const overlayRect = els.overlay.getBoundingClientRect();
  if (!(overlayRect.width > 0 && overlayRect.height > 0)) return;
  els.gestureOrigin.style.left = `${event.clientX - overlayRect.left}px`;
  els.gestureOrigin.style.top = `${event.clientY - overlayRect.top}px`;
  els.gestureOrigin.hidden = false;
  els.gestureLine.hidden = true;
}

function updateGestureLine(event, gesture) {
  if (!els) return;
  const overlayRect = els.overlay.getBoundingClientRect();
  if (!(overlayRect.width > 0 && overlayRect.height > 0)) return;
  const startX = gesture.startClientX - overlayRect.left;
  const startY = gesture.startClientY - overlayRect.top;
  const endX = event.clientX - overlayRect.left;
  const endY = event.clientY - overlayRect.top;
  els.gestureLine.style.left = `${startX}px`;
  els.gestureLine.style.top = `${startY}px`;
  els.gestureLine.style.width = `${Math.max(0, Math.hypot(endX - startX, endY - startY))}px`;
  els.gestureLine.style.transform = `rotate(${Math.atan2(endY - startY, endX - startX)}rad)`;
  els.gestureLine.hidden = false;
  els.gestureOrigin.hidden = false;
}

function clearGestureTimer(gesture) {
  if (gesture && gesture.timer !== null) {
    clearTimeout(gesture.timer);
    gesture.timer = null;
  }
}

function releaseGestureCapture(gesture) {
  if (!gesture || !gesture.capture) return;
  gesture.capture = false;
  try {
    if (els.screenWrap.hasPointerCapture(gesture.pointerId)) els.screenWrap.releasePointerCapture(gesture.pointerId);
  } catch {
    // Pointer capture may already be gone (pointercancel / lostpointercapture).
  }
}

function cancelActiveGesture() {
  const gesture = state.gesture;
  state.gesture = null;
  if (gesture) {
    clearGestureTimer(gesture);
    releaseGestureCapture(gesture);
  }
  hideGestureGhost();
}

function handleGestureHold(gesture) {
  if (state.gesture !== gesture || gesture.holdFired) return;
  gesture.holdFired = true;
  clearGestureTimer(gesture);
  state.gesture = null;
  releaseGestureCapture(gesture);
  hideGestureGhost();
  if (state.mode !== 'operate' || !isStageReady() || state.action.inFlight) return;
  const screen = state.snapshot ? state.snapshot.screen : null;
  const request = buildGestureRequest('longPress', {start: gesture.start, durationMs: GESTURE_HOLD_MS, screen});
  if (request) performGesture(request);
}

function handleScreenPointerDown(event) {
  if (state.mode !== 'operate' || !isStageReady()) return;
  if (event.button === 2) {
    // Right click: long press for ~0.8s at the clicked logical point.
    event.preventDefault();
    if (state.action.inFlight || state.gesture) return;
    const point = eventToLogicalPoint(event);
    if (!point) return;
    const request = buildGestureRequest('longPress', {
      start: point,
      durationMs: GESTURE_RIGHT_CLICK_HOLD_MS,
      screen: state.snapshot.screen,
    });
    if (request) performGesture(request);
    return;
  }
  if (event.button !== 0 || event.isPrimary === false) return;
  if (state.action.inFlight || state.gesture) return;
  const point = eventToLogicalPoint(event);
  if (!point) return;
  event.preventDefault();
  const gesture = {
    pointerId: event.pointerId,
    start: point,
    startClientX: event.clientX,
    startClientY: event.clientY,
    startedAt: nowMs(),
    maxMovementPx: 0,
    holdFired: false,
    timer: null,
    capture: false,
  };
  state.gesture = gesture;
  try {
    els.screenWrap.setPointerCapture(event.pointerId);
    gesture.capture = true;
  } catch {
    gesture.capture = false;
  }
  showGestureOrigin(event);
  gesture.timer = setTimeout(() => handleGestureHold(gesture), GESTURE_HOLD_MS);
}

function handleScreenPointerMove(event) {
  const gesture = state.gesture;
  if (!gesture || gesture.pointerId !== event.pointerId || gesture.holdFired) return;
  const movementPx = Math.hypot(event.clientX - gesture.startClientX, event.clientY - gesture.startClientY);
  if (movementPx > gesture.maxMovementPx) gesture.maxMovementPx = movementPx;
  if (movementPx >= GESTURE_DRAG_THRESHOLD_PX) clearGestureTimer(gesture);
  if (gesture.maxMovementPx >= GESTURE_DRAG_THRESHOLD_PX) updateGestureLine(event, gesture);
}

function handleScreenPointerUp(event) {
  const gesture = state.gesture;
  if (!gesture || gesture.pointerId !== event.pointerId) return;
  state.gesture = null;
  clearGestureTimer(gesture);
  const elapsed = Math.max(0, nowMs() - gesture.startedAt);
  const screen = state.snapshot ? state.snapshot.screen : null;
  let end = null;
  if (isScreenUsable(screen)) {
    const rect = els.screenWrap.getBoundingClientRect();
    const rawEnd = clientPointToScreen(rect, screen, event.clientX, event.clientY);
    end = rawEnd ? clampPointToScreen(rawEnd, screen, 1) : null;
  }
  const swipeDistance = end ? Math.hypot(end.x - gesture.start.x, end.y - gesture.start.y) : 0;
  const kind = classifyPointerGesture({
    button: event.button,
    movementPx: gesture.maxMovementPx,
    durationMs: elapsed,
    holdFired: gesture.holdFired,
    swipeDistancePoints: swipeDistance,
  });
  releaseGestureCapture(gesture);
  hideGestureGhost();
  if (state.mode !== 'operate' || gesture.holdFired || kind === 'none' || state.action.inFlight) return;
  const request = buildGestureRequest(kind, {
    start: gesture.start,
    end: kind === 'swipe' ? end : null,
    durationMs: kind === 'longPress' ? GESTURE_HOLD_MS : elapsed,
    screen,
  });
  if (request) performGesture(request);
}

function handleScreenPointerCancel(event) {
  const gesture = state.gesture;
  if (!gesture) return;
  if (event && event.pointerId !== undefined && event.pointerId !== gesture.pointerId) return;
  cancelActiveGesture();
}

function handleScreenContextMenu(event) {
  if (state.mode === 'operate') event.preventDefault();
}

function handleWindowBlur() {
  if (state.gesture) cancelActiveGesture();
}

/* -------------------------------------------------------------------------- */
/* Pointer & coordinate display                                               */
/* -------------------------------------------------------------------------- */

function updatePointerCoords() {
  if (!els) return;
  if (state.pointer.inBounds && state.pointer.x !== null && state.pointer.y !== null) {
    els.pointerCoords.textContent = `x ${Math.round(state.pointer.x)} · y ${Math.round(state.pointer.y)}`;
  } else {
    els.pointerCoords.textContent = '—';
  }
}

function eventToLogicalPoint(event) {
  if (!state.snapshot || !isScreenUsable(state.snapshot.screen)) return null;
  const rect = els.screenWrap.getBoundingClientRect();
  const screen = state.snapshot.screen;
  const point = clientPointToScreen(rect, screen, event.clientX, event.clientY);
  if (!point) return null;
  if (point.x < 0 || point.y < 0 || point.x >= screen.width || point.y >= screen.height) return null;
  return point;
}

function findCanvasControl(x, y, screen) {
  const flat = hitTest(state.flatNodes, screen, x, y);
  if (!flat || isBackgroundNode(flat.node)) return null;
  return flat;
}

function handleScreenMouseMove(event) {
  if (!isStageReady()) return;
  const point = eventToLogicalPoint(event);
  if (!point) {
    state.pointer.inBounds = false;
    state.pointer.x = null;
    state.pointer.y = null;
    updatePointerCoords();
    if (state.hoverSource === 'canvas') {
      state.hoverPath = null;
      state.hoverSource = null;
      updateOverlay();
    }
    return;
  }
  state.pointer.x = point.x;
  state.pointer.y = point.y;
  state.pointer.inBounds = true;
  updatePointerCoords();
  if (state.treeStale) {
    // Hit testing against the old tree would point at the wrong controls now
    // that the screenshot is newer; keep showing live device coordinates.
    if (state.hoverSource === 'canvas') {
      state.hoverPath = null;
      state.hoverSource = null;
      updateOverlay();
    }
    return;
  }
  if (state.mode !== 'inspect') {
    // Operate mode keeps hover quiet: only the persistent selection highlight
    // stays visible while the pointer is used for device gestures.
    if (state.hoverSource === 'canvas') {
      state.hoverPath = null;
      state.hoverSource = null;
      updateOverlay();
    }
    return;
  }
  const hit = findCanvasControl(point.x, point.y, state.snapshot.screen);
  const nextPath = hit ? hit.path : null;
  const nextSource = hit ? 'canvas' : null;
  if (state.hoverPath !== nextPath || state.hoverSource !== nextSource) {
    state.hoverPath = nextPath;
    state.hoverSource = nextSource;
    updateOverlay();
  }
}

function handleScreenMouseLeave() {
  state.pointer.inBounds = false;
  state.pointer.x = null;
  state.pointer.y = null;
  updatePointerCoords();
  if (state.hoverSource === 'canvas') {
    state.hoverPath = null;
    state.hoverSource = null;
    updateOverlay();
  }
}

function clearSelection() {
  if (!state.selectedPath && !state.hoverPath && !state.hoverSource) return;
  state.selectedPath = null;
  state.hoverPath = null;
  state.hoverSource = null;
  state.lastDetailsKey = null;
  state.lastDetailsPath = null;
  renderTree();
  renderDetails();
  updateOverlay();
  updateActionUI();
}

function handleScreenClick(event) {
  if (state.mode !== 'inspect' || event.button !== 0 || !isStageReady() || state.treeStale) return;
  const point = eventToLogicalPoint(event);
  if (!point) return;
  const hit = findCanvasControl(point.x, point.y, state.snapshot.screen);
  if (hit) {
    selectNode(hit.path, {source: 'canvas', clearSearch: true});
  } else if (state.selectedPath || state.hoverPath) {
    clearSelection();
  }
}

function handleStageBackgroundClick(event) {
  if (event.target !== els.stageScroll && event.target !== els.stageCanvas) return;
  if (state.selectedPath || state.hoverPath) clearSelection();
}

/* -------------------------------------------------------------------------- */
/* Selection, hover & expansion                                               */
/* -------------------------------------------------------------------------- */

function setTreeHover(path) {
  if (!path || !state.flatByPath.has(path)) return;
  if (state.hoverPath === path && state.hoverSource === 'tree') return;
  state.hoverPath = path;
  state.hoverSource = 'tree';
  updateOverlay();
}

function clearTreeHover() {
  if (state.hoverSource !== 'tree') return;
  state.hoverPath = null;
  state.hoverSource = null;
  updateOverlay();
}

function scrollRowIndexIntoView(index) {
  const scroll = els.treeScroll;
  const top = index * TREE_ROW_HEIGHT;
  const bottom = top + TREE_ROW_HEIGHT;
  const viewTop = scroll.scrollTop;
  const viewHeight = scroll.clientHeight;
  const margin = 6;
  if (viewHeight <= 0) {
    scroll.scrollTop = Math.max(0, top - margin);
    return;
  }
  if (top - margin < viewTop) scroll.scrollTop = Math.max(0, top - margin);
  else if (bottom + margin > viewTop + viewHeight) scroll.scrollTop = Math.max(0, bottom - viewHeight + margin);
}

function scrollTreeToPath(path, {focus = false} = {}) {
  const index = state.rows.findIndex((flat) => flat.path === path);
  if (index === -1) return false;
  state.activeTreePath = path;
  scrollRowIndexIntoView(index);
  renderTreeWindow();
  if (focus) {
    const rowEl = state.rowEls.get(path);
    if (rowEl) {
      try {
        rowEl.focus({preventScroll: true});
      } catch {
        rowEl.focus();
      }
    }
  }
  return true;
}

function focusTreePath(path) {
  if (!state.flatByPath.has(path)) return;
  const index = state.rows.findIndex((flat) => flat.path === path);
  if (index === -1) return;
  state.activeTreePath = path;
  scrollRowIndexIntoView(index);
  renderTreeWindow();
  const rowEl = state.rowEls.get(path);
  if (rowEl) {
    try {
      rowEl.focus({preventScroll: true});
    } catch {
      rowEl.focus();
    }
  }
}

function selectNode(path, {source = 'tree', focusTree = false, clearSearch: shouldClearSearch = false} = {}) {
  const flat = state.flatByPath.get(path);
  if (!flat) return;
  if (shouldClearSearch && state.searchQuery) {
    applySearchQuery('', {resetScroll: false});
  }
  const changed = state.selectedPath !== path;
  state.selectedPath = path;
  state.activeTreePath = path;
  for (const ancestorPath of getAncestorPaths(path)) {
    const ancestor = state.flatByPath.get(ancestorPath);
    if (ancestor && ancestor.childCount > 0) state.expanded.add(ancestorPath);
  }
  state.hoverPath = null;
  state.hoverSource = null;
  if (changed) {
    state.lastDetailsKey = null;
    state.lastDetailsPath = null;
  }
  renderTree();
  renderDetails();
  updateOverlay();
  updateActionUI();
  scrollTreeToPath(path, {focus: focusTree});
}

function toggleExpanded(path) {
  const flat = state.flatByPath.get(path);
  if (!flat || flat.childCount === 0) return;
  if (state.searchQuery.trim()) return;
  state.activeTreePath = path;
  if (state.expanded.has(path)) state.expanded.delete(path);
  else state.expanded.add(path);
  renderTree();
}

function expandAll() {
  if (!state.snapshot || state.searchQuery.trim()) return;
  const next = new Set();
  for (const flat of state.flatNodes) {
    if (flat.childCount > 0) next.add(flat.path);
  }
  state.expanded = next;
  renderTree();
}

function collapseAll() {
  if (!state.snapshot || state.searchQuery.trim()) return;
  state.expanded = new Set();
  state.activeTreePath = state.flatNodes.length > 0 ? state.flatNodes[0].path : null;
  els.treeScroll.scrollTop = 0;
  renderTree();
}

/* -------------------------------------------------------------------------- */
/* Search                                                                     */
/* -------------------------------------------------------------------------- */

function syncSearchControls() {
  if (!els) return;
  const hasText = els.treeSearch.value.length > 0;
  els.searchKbd.hidden = hasText;
  els.searchClear.hidden = !hasText;
}

function applySearchQuery(value, {resetScroll = false} = {}) {
  state.searchQuery = typeof value === 'string' ? value : '';
  if (els.treeSearch.value !== state.searchQuery) els.treeSearch.value = state.searchQuery;
  syncSearchControls();
  if (resetScroll) els.treeScroll.scrollTop = 0;
}

function focusSearch() {
  try {
    els.treeSearch.focus({preventScroll: true});
  } catch {
    els.treeSearch.focus();
  }
  els.treeSearch.select();
}

function clearSearch({focus = false} = {}) {
  applySearchQuery('', {resetScroll: true});
  renderTree();
  if (focus) focusSearch();
}

function handleSearchInput() {
  applySearchQuery(els.treeSearch.value, {resetScroll: true});
  renderTree();
}

/* -------------------------------------------------------------------------- */
/* Event handlers                                                             */
/* -------------------------------------------------------------------------- */

function handleTreeClick(event) {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const row = target.closest('.tree-row');
  if (!row || !els.treeRows.contains(row)) return;
  const path = row.dataset.path || '';
  if (!state.flatByPath.has(path)) return;
  const twisty = target.closest('.tree-twisty');
  if (twisty && twisty.dataset.mode === 'toggle') {
    event.preventDefault();
    try {
      row.focus({preventScroll: true});
    } catch {
      row.focus();
    }
    state.activeTreePath = path;
    toggleExpanded(path);
    return;
  }
  event.preventDefault();
  selectNode(path, {source: 'tree', focusTree: true});
}

function handleTreeMouseOver(event) {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const row = target.closest('.tree-row');
  if (!row || !els.treeRows.contains(row)) return;
  const path = row.dataset.path || '';
  if (!state.flatByPath.has(path)) return;
  setTreeHover(path);
}

function handleTreeMouseLeave() {
  clearTreeHover();
}

function handleTreeKeyDown(event) {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
  if (state.rows.length === 0) return;
  const target = event.target;
  if (!(target instanceof Element)) return;
  const row = target.closest('.tree-row');
  if (!row || !els.treeRows.contains(row)) return;
  const path = row.dataset.path || '';
  const index = state.rows.findIndex((flat) => flat.path === path);
  if (index === -1) return;
  const currentFlat = state.flatByPath.get(path);
  const searching = state.searchQuery.trim().length > 0;
  let handled = true;

  if (event.key === 'ArrowDown') {
    focusTreePath(state.rows[Math.min(index + 1, state.rows.length - 1)].path);
  } else if (event.key === 'ArrowUp') {
    focusTreePath(state.rows[Math.max(index - 1, 0)].path);
  } else if (event.key === 'Home') {
    focusTreePath(state.rows[0].path);
  } else if (event.key === 'End') {
    focusTreePath(state.rows[state.rows.length - 1].path);
  } else if (event.key === 'ArrowRight') {
    const nextRow = index + 1 < state.rows.length ? state.rows[index + 1] : null;
    if (nextRow && nextRow.parentPath === path) {
      focusTreePath(nextRow.path);
    } else if (!searching && currentFlat && currentFlat.childCount > 0 && !state.expanded.has(path)) {
      state.expanded.add(path);
      state.activeTreePath = path;
      renderTree();
      focusTreePath(path);
    } else {
      handled = false;
    }
  } else if (event.key === 'ArrowLeft') {
    if (!searching && currentFlat && currentFlat.childCount > 0 && state.expanded.has(path)) {
      state.expanded.delete(path);
      state.activeTreePath = path;
      renderTree();
      focusTreePath(path);
    } else if (currentFlat && currentFlat.parentPath !== null && state.flatByPath.has(currentFlat.parentPath)) {
      focusTreePath(currentFlat.parentPath);
    } else {
      handled = false;
    }
  } else if (event.key === 'Enter' || event.key === ' ') {
    selectNode(path, {source: 'tree', focusTree: true});
  } else {
    handled = false;
  }

  if (handled) event.preventDefault();
}

function handleTreeScroll() {
  if (treeWindowFrame) return;
  treeWindowFrame = requestAnimationFrame(() => {
    treeWindowFrame = 0;
    if (!els || !state.initialized) return;
    if (state.hoverSource === 'tree') {
      state.hoverPath = null;
      state.hoverSource = null;
      updateOverlay();
    }
    const total = state.rows.length;
    if (total === 0) return;
    // Small trees are fully rendered: scrolling needs no DOM changes.
    if (total <= FULL_RENDER_LIMIT) return;
    const scroll = els.treeScroll;
    const viewportHeight = scroll.clientHeight || 600;
    const maxScroll = Math.max(0, total * TREE_ROW_HEIGHT + 8 - viewportHeight);
    const scrollTop = Math.min(Math.max(0, scroll.scrollTop), maxScroll);
    const start = Math.max(0, Math.floor(scrollTop / TREE_ROW_HEIGHT) - TREE_OVERSCAN);
    let end = Math.min(total, Math.ceil((scrollTop + viewportHeight) / TREE_ROW_HEIGHT) + TREE_OVERSCAN);
    if (end <= start) end = Math.min(total, start + 1);
    if (start !== state.treeRenderStart || end !== state.treeRenderEnd) renderTreeWindow();
  });
}

function isEditableElement(target) {
  if (!(target instanceof Element)) return false;
  return !!target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"]');
}

function handleGlobalKeyDown(event) {
  if (event.defaultPrevented) return;
  const target = event.target;

  if (event.key === 'F5') {
    event.preventDefault();
    if (!state.syncing) refresh({reason: 'shortcut'});
    return;
  }

  const modifier = event.ctrlKey || event.metaKey;
  if (modifier && !event.altKey && !event.shiftKey && (event.key === 'k' || event.key === 'K')) {
    event.preventDefault();
    focusSearch();
    return;
  }

  if (event.key === '/' && !modifier && !event.altKey && !isEditableElement(target)) {
    event.preventDefault();
    focusSearch();
    return;
  }

  if (event.key === 'Escape') {
    let handled = false;
    if (state.searchQuery) {
      applySearchQuery('', {resetScroll: true});
      renderTree();
      handled = true;
    }
    if (state.selectedPath || state.hoverPath || state.hoverSource) {
      clearSelection();
      handled = true;
    }
    if (!handled && isEditableElement(target) && typeof target.blur === 'function') {
      target.blur();
      handled = true;
    }
    if (handled) event.preventDefault();
    return;
  }

  if (isEditableElement(target)) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;

  if (event.key === '+' || event.key === '=') {
    if (isStageReady()) {
      event.preventDefault();
      zoomIn();
    }
    return;
  }
  if (event.key === '-' || event.key === '_') {
    if (isStageReady()) {
      event.preventDefault();
      zoomOut();
    }
    return;
  }
  if (event.key === '0') {
    if (isStageReady()) {
      event.preventDefault();
      zoomFit();
    }
  }
}

function scheduleStageResize() {
  if (stageLayoutFrame) return;
  stageLayoutFrame = requestAnimationFrame(() => {
    stageLayoutFrame = 0;
    if (!els || !state.initialized) return;
    applyScreenshotLayout();
    updateOverlay();
  });
}

function scheduleTreeResize() {
  if (treeWindowFrame) return;
  treeWindowFrame = requestAnimationFrame(() => {
    treeWindowFrame = 0;
    if (!els || !state.initialized) return;
    if (state.rows.length > FULL_RENDER_LIMIT) renderTreeWindow();
  });
}

function handleWindowResize() {
  scheduleStageResize();
  scheduleTreeResize();
}

function setupResizeObservers() {
  if (typeof ResizeObserver === 'undefined') return;
  const observer = new ResizeObserver((entries) => {
    let stageChanged = false;
    let treeChanged = false;
    for (const entry of entries) {
      if (entry.target === els.stageScroll) stageChanged = true;
      else if (entry.target === els.treeScroll) treeChanged = true;
    }
    if (stageChanged) scheduleStageResize();
    if (treeChanged) scheduleTreeResize();
  });
  observer.observe(els.stageScroll);
  observer.observe(els.treeScroll);
  state.resizeObserver = observer;
}

function updateAutoTimer() {
  if (autoTimer !== null) {
    clearInterval(autoTimer);
    autoTimer = null;
  }
  if (!state.autoRefreshMs) return;
  autoTimer = setInterval(() => {
    if (document.hidden || inFlight || state.syncing) return;
    refresh({reason: 'auto'});
  }, state.autoRefreshMs);
}

function bindEvents() {
  els.refreshBtn.addEventListener('click', () => {
    refresh({reason: 'manual'});
  });
  els.errorRetry.addEventListener('click', () => {
    refresh({reason: 'retry'});
  });
  els.errorDismiss.addEventListener('click', () => {
    state.error = null;
    renderAll();
  });
  els.stageRetry.addEventListener('click', () => {
    refresh({reason: 'retry'});
  });
  els.autoRefresh.addEventListener('change', () => {
    const parsed = Number(els.autoRefresh.value);
    state.autoRefreshMs = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    updateAutoTimer();
    renderTopbar();
  });
  els.copyBtn.addEventListener('click', handleCopyClick);
  els.expandAll.addEventListener('click', expandAll);
  els.collapseAll.addEventListener('click', collapseAll);
  els.treeSearch.addEventListener('input', handleSearchInput);
  els.searchClear.addEventListener('click', () => {
    clearSearch({focus: true});
  });
  els.searchStatusClear.addEventListener('click', () => {
    clearSearch({focus: true});
  });
  els.treeEmptyClear.addEventListener('click', () => {
    clearSearch({focus: true});
  });
  els.hideInvisible.addEventListener('change', () => {
    state.hideInvisible = els.hideInvisible.checked === true;
    els.treeScroll.scrollTop = 0;
    renderTree();
  });
  els.zoomOut.addEventListener('click', zoomOut);
  els.zoomIn.addEventListener('click', zoomIn);
  els.zoomFit.addEventListener('click', zoomFit);
  els.treeScroll.addEventListener('scroll', handleTreeScroll, {passive: true});
  els.treeRows.addEventListener('click', handleTreeClick);
  els.treeRows.addEventListener('mouseover', handleTreeMouseOver);
  els.treeRows.addEventListener('mouseleave', handleTreeMouseLeave);
  els.treeScroll.addEventListener('keydown', handleTreeKeyDown);
  els.screenWrap.addEventListener('mousemove', handleScreenMouseMove);
  els.screenWrap.addEventListener('mouseleave', handleScreenMouseLeave);
  els.screenWrap.addEventListener('click', handleScreenClick);
  els.screenWrap.addEventListener('pointerdown', handleScreenPointerDown);
  els.screenWrap.addEventListener('pointermove', handleScreenPointerMove);
  els.screenWrap.addEventListener('pointerup', handleScreenPointerUp);
  els.screenWrap.addEventListener('pointercancel', handleScreenPointerCancel);
  els.screenWrap.addEventListener('lostpointercapture', handleScreenPointerCancel);
  els.screenWrap.addEventListener('contextmenu', handleScreenContextMenu);
  els.modeInspect.addEventListener('click', () => setMode('inspect'));
  els.modeOperate.addEventListener('click', () => setMode('operate'));
  els.textActionForm.addEventListener('submit', handleTextSubmit);
  for (const button of els.keyButtons) {
    button.addEventListener('click', handleKeyClick);
  }
  els.stageScroll.addEventListener('click', handleStageBackgroundClick);
  els.screenshot.addEventListener('load', handleScreenshotLoad);
  els.screenshot.addEventListener('error', handleScreenshotError);
  els.screenshotOverlay.addEventListener('load', handleScreenshotLoad);
  els.screenshotOverlay.addEventListener('error', handleScreenshotError);
  document.addEventListener('keydown', handleGlobalKeyDown);
  window.addEventListener('resize', handleWindowResize);
  window.addEventListener('blur', handleWindowBlur);
}

/* -------------------------------------------------------------------------- */
/* Boot                                                                       */
/* -------------------------------------------------------------------------- */

if (typeof document !== 'undefined') {
  const boot = () => {
    try {
      if (!document.getElementById('tree-search')) return;
      initInspector();
    } catch (error) {
      if (typeof console !== 'undefined' && typeof console.error === 'function') {
        console.error('[WDA Inspector] 初始化失败', error);
      }
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, {once: true});
  } else {
    boot();
  }
}
