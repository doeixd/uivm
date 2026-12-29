/**
 * Zero-dependency shared WeakMap store for DOM node attribution.
 *
 * Shared cleanly between `@doeixd/uivm/dom` (`withDevtools`) and
 * `@doeixd/uivm/devtools` (`inspectDomNode`) without pulling DOM builder code
 * into `@doeixd/uivm/devtools`.
 */

export type DomBindingKind =
  | "element"
  | "text"
  | "attr"
  | "prop"
  | "class"
  | "style"
  | "child"
  | "list"
  | "branch"
  | "component";

export interface SourceSpan {
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
}

export interface DomBindingAttribution {
  readonly componentName: string | undefined;
  readonly bindingId: string;
  readonly kind: DomBindingKind;
  readonly tag?: string;
  readonly attrName?: string;
  readonly ownerId: string;
  readonly definitionId?: string;
  readonly sourceSpan?: SourceSpan;
  parentBindingId?: string;
  readCount: number;
  computeCount: number;
  domWriteCount: number;
  deps: readonly string[];
}

/**
 * Private WeakMap storing `Node -> DomBindingAttribution`.
 * DevTools NEVER holds a strong reference to any DOM node.
 */
export const nodeAttributionMap = new WeakMap<Node, DomBindingAttribution>();

/** Returns the direct attribution attached to `node`, without walking ancestors. */
export function getDirectNodeAttribution(
  node: Node | null | undefined,
): DomBindingAttribution | undefined {
  if (!node) return undefined;
  return nodeAttributionMap.get(node);
}

/**
 * Walks up the `parentNode` chain from `node` to find the nearest attributed
 * `DomBindingAttribution` (linking any DOM node back to its component/binding).
 */
export function getNodeAttribution(
  node: Node | null | undefined,
): DomBindingAttribution | undefined {
  let current: Node | null | undefined = node;
  while (current) {
    const attr = nodeAttributionMap.get(current);
    if (attr) return attr;
    current = current.parentNode;
  }
  return undefined;
}
