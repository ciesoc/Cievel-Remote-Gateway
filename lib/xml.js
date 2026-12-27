// Lightweight, zero-dependency XML utilities for UPnP description & SOAP parsing.

const XML_ENTITY_MAP = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

export function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function decodeXmlEntities(text) {
  return String(text ?? '').replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (full, entity) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return XML_ENTITY_MAP[entity] ?? full;
  });
}

function stripNamespace(name) {
  const idx = name.indexOf(':');
  return idx >= 0 ? name.slice(idx + 1) : name;
}

function parseAttributes(attrText) {
  const attrs = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = re.exec(attrText)) !== null) {
    attrs[match[1]] = decodeXmlEntities(match[2] ?? match[3] ?? '');
  }
  return attrs;
}

export function parseXml(source) {
  const input = String(source ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '');

  const root = { tag: '#root', local: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const tokenRe = /<!\[CDATA\[([\s\S]*?)\]\]>|<\/([A-Za-z_][\w:.-]*)\s*>|<([A-Za-z_][\w:.-]*)((?:\s+[A-Za-z_][\w:.-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;

  let match;
  while ((match = tokenRe.exec(input)) !== null) {
    const current = stack[stack.length - 1];
    if (match[1] !== undefined) {
      current.text += match[1];
    } else if (match[2] !== undefined) {
      const closeLocal = stripNamespace(match[2]).toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].local.toLowerCase() === closeLocal) {
          stack.length = i;
          break;
        }
      }
    } else if (match[3] !== undefined) {
      const tag = match[3];
      const node = {
        tag,
        local: stripNamespace(tag),
        attrs: parseAttributes(match[4] || ''),
        children: [],
        text: '',
      };
      current.children.push(node);
      if (!match[5]) {
        stack.push(node);
      }
    } else if (match[6] !== undefined) {
      current.text += decodeXmlEntities(match[6]);
    }
  }

  return root;
}

export function findChild(node, localName) {
  if (!node || !node.children) return null;
  const target = localName.toLowerCase();
  return node.children.find((child) => child.local.toLowerCase() === target) || null;
}

export function findChildren(node, localName) {
  if (!node || !node.children) return [];
  const target = localName.toLowerCase();
  return node.children.filter((child) => child.local.toLowerCase() === target);
}

export function findDescendant(node, localName) {
  if (!node || !node.children) return null;
  const target = localName.toLowerCase();
  for (const child of node.children) {
    if (child.local.toLowerCase() === target) return child;
    const found = findDescendant(child, localName);
    if (found) return found;
  }
  return null;
}

export function findDescendants(node, localName, result = []) {
  if (!node || !node.children) return result;
  const target = localName.toLowerCase();
  for (const child of node.children) {
    if (child.local.toLowerCase() === target) result.push(child);
    findDescendants(child, localName, result);
  }
  return result;
}

export function getChildText(node, localName, fallback = '') {
  const child = findChild(node, localName);
  return child ? child.text.trim() : fallback;
}

export function getDescendantText(node, localName, fallback = '') {
  const child = findDescendant(node, localName);
  return child ? child.text.trim() : fallback;
}
