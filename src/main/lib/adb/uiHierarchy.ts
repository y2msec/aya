// §6.7 — View hierarchy inspector.
//
// Wraps `uiautomator dump` + `screencap -p` into a single MCP tool that
// returns a structured node tree and (optionally) the matching screenshot.
//
// `aya_window_hierarchy` already exists and returns the raw XML — this new
// tool parses that XML into typed nodes so the UI can render bounds
// overlays without re-parsing in the renderer. We deliberately leave the
// raw tool alone for backwards compatibility.

import { DOMParser } from '@xmldom/xmldom'
import { assertValidDeviceId } from './inspector/validate'
import { deviceApi } from '../adb'

export interface IViewNode {
  class: string
  package?: string
  resourceId?: string
  text?: string
  contentDescription?: string
  bounds?: { left: number; top: number; right: number; bottom: number }
  clickable?: boolean
  focused?: boolean
  enabled?: boolean
  scrollable?: boolean
  selected?: boolean
  children: IViewNode[]
}

export interface IViewHierarchy {
  tree: IViewNode | null
  screenshot?: { mime: 'image/png'; base64: string }
}

// "[L,T][R,B]"
function parseBounds(s: string | undefined): IViewNode['bounds'] {
  if (!s) return undefined
  const m = /\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/.exec(s)
  if (!m) return undefined
  return {
    left: parseInt(m[1], 10),
    top: parseInt(m[2], 10),
    right: parseInt(m[3], 10),
    bottom: parseInt(m[4], 10),
  }
}

function attr(node: any, name: string): string | undefined {
  const v = node.getAttribute?.(name)
  return v && v.length ? v : undefined
}

function bool(node: any, name: string): boolean | undefined {
  const v = attr(node, name)
  if (v === undefined) return undefined
  return v === 'true'
}

/**
 * Walk a `uiautomator dump` XML node and convert it to our typed shape.
 * uiautomator2 emits `<node ...><node .../>...</node>` recursively under a
 * `<hierarchy>` root with one top-level `<node>` per visible window.
 */
export function parseUiHierarchyXml(xml: string): IViewNode | null {
  const doc = new DOMParser({
    locator: undefined,
    errorHandler: { warning: () => {}, error: () => {}, fatalError: () => {} },
  } as any).parseFromString(xml, 'text/xml')
  const hierarchy = doc.getElementsByTagName('hierarchy')[0]
  const root = (hierarchy || doc).getElementsByTagName('node')[0]
  if (!root) return null
  return convert(root)
}

function convert(node: any): IViewNode {
  const out: IViewNode = {
    class: attr(node, 'class') || '',
    children: [],
  }
  const pkg = attr(node, 'package'); if (pkg) out.package = pkg
  const rid = attr(node, 'resource-id'); if (rid) out.resourceId = rid
  const text = attr(node, 'text'); if (text) out.text = text
  const cd = attr(node, 'content-desc'); if (cd) out.contentDescription = cd
  const bounds = parseBounds(attr(node, 'bounds')); if (bounds) out.bounds = bounds
  const clickable = bool(node, 'clickable'); if (clickable !== undefined) out.clickable = clickable
  const focused = bool(node, 'focused'); if (focused !== undefined) out.focused = focused
  const enabled = bool(node, 'enabled'); if (enabled !== undefined) out.enabled = enabled
  const scrollable = bool(node, 'scrollable'); if (scrollable !== undefined) out.scrollable = scrollable
  const selected = bool(node, 'selected'); if (selected !== undefined) out.selected = selected

  const cn = node.childNodes
  if (cn && cn.length) {
    for (let i = 0; i < cn.length; i++) {
      const c = cn.item(i)
      if (c && c.nodeType === 1 && c.nodeName === 'node') {
        out.children.push(convert(c))
      }
    }
  }
  return out
}

export async function getViewHierarchy(
  deviceId: string,
  opts: { withScreenshot?: boolean } = {}
): Promise<IViewHierarchy> {
  assertValidDeviceId(deviceId)
  // Re-use the existing `aya_window_hierarchy` plumbing for the XML.
  const xml = await deviceApi.dumpWindowHierarchy(deviceId)
  const tree = parseUiHierarchyXml(xml)
  const result: IViewHierarchy = { tree }
  if (opts.withScreenshot) {
    const base64 = await deviceApi.screencap(deviceId)
    result.screenshot = { mime: 'image/png', base64 }
  }
  return result
}

export const uiHierarchyApi = {
  getViewHierarchy,
}
