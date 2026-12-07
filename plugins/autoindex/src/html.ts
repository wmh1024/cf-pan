/**
 * A small, lenient HTML parser producing a DOM-like tree, modelled on the tree that
 * golang.org/x/net/html builds (implied html/head/body, implied tbody/tr in tables,
 * implied end tags for p/li/dd/dt/option/td/tr…). Enough for XPath over directory listings.
 */

export type NodeType = "document" | "element" | "text" | "comment" | "attribute";

export interface HNode {
  type: NodeType;
  /** Lower-case tag name for elements, attribute name for attributes. */
  name: string;
  /** Text/comment content or attribute value. */
  data: string;
  parent: HNode | null;
  children: HNode[];
  attrs: HNode[];
  /** Document order. */
  order: number;
}

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "keygen", "link", "meta", "param", "source", "track", "wbr"]);
const RAW_TEXT = new Set(["script", "style", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext"]);
const RCDATA = new Set(["textarea", "title"]);
const HEAD_TAGS = new Set(["base", "basefont", "bgsound", "link", "meta", "noframes", "script", "style", "template", "title"]);
const CLOSES_P = new Set([
  "address", "article", "aside", "blockquote", "center", "details", "dialog", "dir", "div", "dl", "fieldset",
  "figcaption", "figure", "footer", "form", "header", "hgroup", "hr", "main", "menu", "nav", "ol", "p", "pre",
  "listing", "section", "summary", "table", "ul", "xmp", "h1", "h2", "h3", "h4", "h5", "h6", "li", "dd", "dt", "plaintext",
]);
const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const SPECIAL = new Set([
  "address", "applet", "area", "article", "aside", "base", "basefont", "bgsound", "blockquote", "body", "br", "button",
  "caption", "center", "col", "colgroup", "dd", "details", "dir", "div", "dl", "dt", "embed", "fieldset", "figcaption",
  "figure", "footer", "form", "frame", "frameset", "h1", "h2", "h3", "h4", "h5", "h6", "head", "header", "hgroup", "hr",
  "html", "iframe", "img", "input", "li", "link", "listing", "main", "marquee", "menu", "meta", "nav", "noembed",
  "noframes", "noscript", "object", "ol", "p", "param", "plaintext", "pre", "script", "section", "select", "source",
  "style", "summary", "table", "tbody", "td", "template", "textarea", "tfoot", "th", "thead", "title", "tr", "track",
  "ul", "wbr", "xmp",
]);
const TABLE_PARTS = new Set(["table", "tbody", "thead", "tfoot", "tr", "td", "th", "caption"]);
const SCOPE = new Set(["html", "table", "td", "th", "caption", "template", "applet", "marquee", "object"]);
const BUTTON_SCOPE = new Set([...SCOPE, "button"]);

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©", reg: "®", trade: "™",
  hellip: "…", mdash: "—", ndash: "–", laquo: "«", raquo: "»", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  middot: "·", times: "×", divide: "÷", deg: "°", plusmn: "±", sect: "§", para: "¶", bull: "•", euro: "€",
  pound: "£", yen: "¥", cent: "¢", iexcl: "¡", iquest: "¿", shy: "­", ensp: " ", emsp: " ",
  thinsp: " ", larr: "←", rarr: "→", uarr: "↑", darr: "↓", harr: "↔", auml: "ä", ouml: "ö", uuml: "ü",
  Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß", eacute: "é", egrave: "è", agrave: "à", aacute: "á", ccedil: "ç",
};

export function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);?/g, (m, e: string) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      if (!cp || cp > 0x10ffff) return "�";
      return String.fromCodePoint(cp);
    }
    return ENTITIES[e] ?? m;
  });
}

function mk(type: NodeType, name = "", data = ""): HNode {
  return { type, name, data, parent: null, children: [], attrs: [], order: 0 };
}

export function parseHTML(src: string): HNode {
  const doc = mk("document");
  let html: HNode | null = null;
  let head: HNode | null = null;
  let body: HNode | null = null;
  let stack: HNode[] = [doc];
  const cur = () => stack[stack.length - 1];

  const append = (parent: HNode, n: HNode) => {
    n.parent = parent;
    parent.children.push(n);
  };
  const ensureHtml = () => {
    if (!html) {
      html = mk("element", "html");
      append(doc, html);
      stack = [doc, html];
    }
    return html;
  };
  const ensureHead = () => {
    if (!head) {
      head = mk("element", "head");
      append(ensureHtml(), head);
    }
    return head;
  };
  const ensureBody = () => {
    if (!body) {
      ensureHead();
      body = mk("element", "body");
      append(html!, body);
      stack = [doc, html!, body];
    }
    return body;
  };
  const mergeAttrs = (el: HNode, attrs: [string, string][]) => {
    for (const [k, v] of attrs) {
      if (!el.attrs.some((a) => a.name === k)) {
        const a = mk("attribute", k, v);
        a.parent = el;
        el.attrs.push(a);
      }
    }
  };
  const addText = (text: string) => {
    if (!text) return;
    if (!body) {
      if (!/\S/.test(text)) {
        if (cur() === head) appendText(head!, text);
        return;
      }
      ensureBody();
    }
    appendText(cur(), text);
  };
  const appendText = (parent: HNode, text: string) => {
    const last = parent.children[parent.children.length - 1];
    if (last && last.type === "text") last.data += text;
    else append(parent, mk("text", "", text));
  };
  const inScope = (name: string, boundaries: Set<string>) => {
    for (let i = stack.length - 1; i > 0; i--) {
      const n = stack[i].name;
      if (n === name) return true;
      if (boundaries.has(n)) return false;
    }
    return false;
  };
  const popUntil = (name: string) => {
    while (stack.length > 1) {
      const n = stack.pop()!;
      if (n.name === name) break;
    }
  };
  const popWhile = (names: Set<string>) => {
    while (stack.length > 3 && names.has(cur().name)) stack.pop();
  };
  const openEl = (name: string, attrs: [string, string][]) => {
    const el = mk("element", name);
    mergeAttrs(el, attrs);
    append(cur(), el);
    stack.push(el);
    return el;
  };
  const inForeign = () => stack.some((n) => n.name === "svg" || n.name === "math");

  const startTag = (name: string, attrs: [string, string][], selfClosing: boolean): HNode | null => {
    if (name === "html") {
      mergeAttrs(ensureHtml(), attrs);
      return null;
    }
    if (!body) {
      if (name === "head") {
        mergeAttrs(ensureHead(), attrs);
        stack = [doc, html!, head!];
        return null;
      }
      if (HEAD_TAGS.has(name)) {
        const h = ensureHead();
        const el = mk("element", name);
        mergeAttrs(el, attrs);
        append(h, el);
        return el;
      }
      if (name === "body") {
        mergeAttrs(ensureBody(), attrs);
        return null;
      }
      ensureBody();
    } else if (name === "body") {
      mergeAttrs(body, attrs);
      return null;
    } else if (name === "head") {
      return null;
    }

    if (CLOSES_P.has(name) && inScope("p", BUTTON_SCOPE)) popUntil("p");
    if (HEADINGS.has(name) && HEADINGS.has(cur().name)) stack.pop();
    if (name === "li" || name === "dd" || name === "dt") {
      const group = name === "li" ? ["li"] : ["dd", "dt"];
      for (let i = stack.length - 1; i > 2; i--) {
        const n = stack[i].name;
        if (group.includes(n)) {
          popUntil(n);
          break;
        }
        if (SPECIAL.has(n) && n !== "address" && n !== "div" && n !== "p") break;
      }
    }
    if (name === "option" && cur().name === "option") stack.pop();
    if (name === "optgroup") popWhile(new Set(["option", "optgroup"]));
    if (name === "a" && inScope("a", SCOPE)) popUntil("a");
    if (name === "tbody" || name === "thead" || name === "tfoot" || name === "caption" || name === "colgroup") {
      if (inScope("table", new Set(["html"]))) popWhile(new Set(["tr", "td", "th", "tbody", "thead", "tfoot", "caption", "colgroup"]));
    }
    if (name === "tr" && inScope("table", new Set(["html"]))) {
      popWhile(new Set(["td", "th", "tr", "caption"]));
      if (cur().name === "table") openEl("tbody", []);
    }
    if ((name === "td" || name === "th") && inScope("table", new Set(["html"]))) {
      popWhile(new Set(["td", "th"]));
      if (cur().name === "table") openEl("tbody", []);
      if (["tbody", "thead", "tfoot"].includes(cur().name)) openEl("tr", []);
    }

    const el = openEl(name, attrs);
    if (VOID.has(name) || (selfClosing && inForeign())) stack.pop();
    return el;
  };

  const endTag = (name: string) => {
    if (name === "html" || name === "body") return;
    if (name === "head") {
      if (cur() === head) stack.pop();
      return;
    }
    const boundaries = TABLE_PARTS.has(name) ? new Set(["html", "table", "template"]) : SCOPE;
    for (let i = stack.length - 1; i > 0; i--) {
      const n = stack[i];
      if (n.name === name) {
        stack.length = i;
        return;
      }
      if (n === body || boundaries.has(n.name)) return;
    }
  };

  // ---- tokenizer ----
  let i = 0;
  const n = src.length;
  let textStart = 0;
  let stripNewline = false;
  const flushText = (end: number) => {
    if (end > textStart) {
      let t = decodeEntities(src.slice(textStart, end));
      if (stripNewline && t[0] === "\n") t = t.slice(1);
      addText(t);
    }
    stripNewline = false;
  };

  while (i < n) {
    const lt = src.indexOf("<", i);
    if (lt < 0) break;
    const c = src[lt + 1] ?? "";
    if (src.startsWith("<!--", lt)) {
      flushText(lt);
      const end = src.indexOf("-->", lt + 4);
      const data = src.slice(lt + 4, end < 0 ? n : end);
      const parent = html ? cur() : doc;
      append(parent, mk("comment", "", data));
      i = textStart = end < 0 ? n : end + 3;
      continue;
    }
    if (c === "!" || c === "?") {
      flushText(lt);
      const end = src.indexOf(">", lt);
      i = textStart = end < 0 ? n : end + 1;
      continue;
    }
    if (c === "/" && /[a-zA-Z]/.test(src[lt + 2] ?? "")) {
      flushText(lt);
      const m = /^<\/([^\s/>]+)[^>]*>?/.exec(src.slice(lt, lt + 512)) ?? ["</", ""];
      endTag(m[1].toLowerCase());
      const end = src.indexOf(">", lt);
      i = textStart = end < 0 ? n : end + 1;
      continue;
    }
    if (!/[a-zA-Z]/.test(c)) {
      i = lt + 1;
      continue;
    }
    flushText(lt);
    // start tag
    let j = lt + 1;
    while (j < n && !/[\s/>]/.test(src[j])) j++;
    const name = src.slice(lt + 1, j).toLowerCase();
    const attrs: [string, string][] = [];
    let selfClosing = false;
    for (;;) {
      while (j < n && /[\s/]/.test(src[j])) {
        if (src[j] === "/" && src[j + 1] === ">") selfClosing = true;
        j++;
      }
      if (j >= n || src[j] === ">") break;
      let k = j;
      while (k < n && !/[\s/>=]/.test(src[k])) k++;
      if (k === j) k++;
      const an = src.slice(j, k).toLowerCase();
      j = k;
      while (j < n && /\s/.test(src[j])) j++;
      let av = "";
      if (src[j] === "=") {
        j++;
        while (j < n && /\s/.test(src[j])) j++;
        const q = src[j];
        if (q === '"' || q === "'") {
          const end = src.indexOf(q, j + 1);
          av = src.slice(j + 1, end < 0 ? n : end);
          j = end < 0 ? n : end + 1;
        } else {
          k = j;
          while (k < n && !/[\s>]/.test(src[k])) k++;
          av = src.slice(j, k);
          j = k;
        }
      }
      if (!attrs.some((a) => a[0] === an)) attrs.push([an, decodeEntities(av)]);
    }
    i = textStart = j + 1;
    const el = startTag(name, attrs, selfClosing);
    if (el && (RAW_TEXT.has(name) || RCDATA.has(name))) {
      const re = new RegExp(`</${name}[\\s/>]`, "i");
      const rest = name === "plaintext" ? -1 : src.slice(i).search(re);
      const end = rest < 0 ? n : i + rest;
      let text = src.slice(i, end);
      if (RCDATA.has(name)) text = decodeEntities(text);
      if (name === "textarea" && text[0] === "\n") text = text.slice(1);
      if (text) append(el, mk("text", "", text));
      if (stack[stack.length - 1] === el) stack.pop();
      const close = end < n ? src.indexOf(">", end) : -1;
      i = textStart = close < 0 ? n : close + 1;
    } else if (el && (name === "pre" || name === "listing")) {
      stripNewline = true;
    }
  }
  flushText(n);
  ensureBody();

  let order = 0;
  const number = (node: HNode) => {
    node.order = order++;
    for (const a of node.attrs) a.order = order++;
    for (const c of node.children) number(c);
  };
  number(doc);
  return doc;
}

/** XPath string-value: concatenated descendant text for elements/documents. */
export function stringValue(node: HNode): string {
  if (node.type === "text" || node.type === "comment" || node.type === "attribute") return node.data;
  let s = "";
  const walk = (x: HNode) => {
    for (const c of x.children) {
      if (c.type === "text") s += c.data;
      else if (c.type === "element") walk(c);
    }
  };
  walk(node);
  return s;
}
