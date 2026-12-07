/**
 * XPath 1.0 over the tree from `html.ts`, mirroring github.com/antchfx/xpath + htmlquery as
 * used by OpenList: all axes, predicates, operators and the core function library, plus the
 * antchfx extensions `ends-with`, `lower-case`, `upper-case`, `matches`, `replace`, `string-join`.
 */
import { stringValue, type HNode } from "./html";

export type XValue = HNode[] | string | number | boolean;

type Ast =
  | { k: "num"; v: number }
  | { k: "str"; v: string }
  | { k: "bin"; op: string; l: Ast; r: Ast }
  | { k: "neg"; e: Ast }
  | { k: "fn"; name: string; args: Ast[] }
  | { k: "path"; abs: boolean; steps: Step[]; filter?: Ast }
  | { k: "filter"; e: Ast; preds: Ast[] };

interface Step {
  axis: string;
  test: { kind: "name"; name: string } | { kind: "any" } | { kind: "type"; type: string };
  preds: Ast[];
}

interface Ctx {
  node: HNode;
  pos: number;
  size: number;
}

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

type Tok = { t: "num" | "str" | "name" | "op" | "axis" | "fn" | "nodetype"; v: string };

const AXES = new Set([
  "ancestor", "ancestor-or-self", "attribute", "child", "descendant", "descendant-or-self", "following",
  "following-sibling", "namespace", "parent", "preceding", "preceding-sibling", "self",
]);
const NODE_TYPES = new Set(["comment", "text", "processing-instruction", "node"]);

function lex(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  const prevAllowsOperator = () => {
    const p = out[out.length - 1];
    if (!p) return false;
    if (p.t === "op") return [")", "]", ".", ".."].includes(p.v);
    if (p.t === "axis" || p.t === "fn" || p.t === "nodetype") return false;
    return p.v !== "@";
  };
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (["//", "!=", "<=", ">=", "::", ".."].includes(two)) {
      if (two === "::") throw new Error(`unexpected '::' at ${i}`);
      out.push({ t: "op", v: two });
      i += 2;
      continue;
    }
    if (c === "." && /\d/.test(src[i + 1] ?? "")) {
      const m = /^\.\d+/.exec(src.slice(i))!;
      out.push({ t: "num", v: m[0] });
      i += m[0].length;
      continue;
    }
    if ("()[]@,|+-=<>/.$".includes(c)) {
      out.push({ t: "op", v: c });
      i++;
      continue;
    }
    if (c === "*") {
      out.push(prevAllowsOperator() ? { t: "op", v: "mul" } : { t: "name", v: "*" });
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      const end = src.indexOf(c, i + 1);
      if (end < 0) throw new Error("unterminated string literal");
      out.push({ t: "str", v: src.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    if (/\d/.test(c)) {
      const m = /^\d+(\.\d*)?/.exec(src.slice(i))!;
      out.push({ t: "num", v: m[0] });
      i += m[0].length;
      continue;
    }
    const m = /^[A-Za-z_À-￿][\w.\-·À-￿]*(:(\*|[A-Za-z_À-￿][\w.\-·À-￿]*))?/.exec(src.slice(i));
    if (!m) throw new Error(`unexpected character '${c}' at ${i}`);
    const name = m[0];
    i += name.length;
    if (prevAllowsOperator() && ["and", "or", "div", "mod"].includes(name)) {
      out.push({ t: "op", v: name });
      continue;
    }
    let j = i;
    while (/\s/.test(src[j] ?? "")) j++;
    if (src.startsWith("::", j) && AXES.has(name)) {
      out.push({ t: "axis", v: name });
      i = j + 2;
      continue;
    }
    if (src[j] === "(") {
      out.push({ t: NODE_TYPES.has(name) ? "nodetype" : "fn", v: name });
      continue;
    }
    out.push({ t: "name", v: name });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

export function compile(src: string): Ast {
  const toks = lex(src);
  let p = 0;
  const peek = (o = 0) => toks[p + o];
  const isOp = (v: string, o = 0) => peek(o)?.t === "op" && peek(o)!.v === v;
  const expect = (v: string) => {
    if (!isOp(v)) throw new Error(`expected '${v}'${peek() ? ` near '${peek()!.v}'` : " at end"}`);
    p++;
  };

  const binary = (next: () => Ast, ops: string[]) => (): Ast => {
    let l = next();
    while (peek()?.t === "op" && ops.includes(peek()!.v)) {
      const op = toks[p++].v;
      l = { k: "bin", op, l, r: next() };
    }
    return l;
  };

  const unary = (): Ast => {
    if (isOp("-")) {
      p++;
      return { k: "neg", e: unary() };
    }
    return union();
  };
  const mult = binary(unary, ["mul", "div", "mod"]);
  const add = binary(mult, ["+", "-"]);
  const rel = binary(add, ["<", ">", "<=", ">="]);
  const eq = binary(rel, ["=", "!="]);
  const and = binary(eq, ["and"]);
  const or = binary(and, ["or"]);

  function union(): Ast {
    let l = pathExpr();
    while (isOp("|")) {
      p++;
      l = { k: "bin", op: "|", l, r: pathExpr() };
    }
    return l;
  }

  function startsStep(): boolean {
    const t = peek();
    if (!t) return false;
    if (t.t === "name" || t.t === "axis" || t.t === "nodetype") return true;
    return t.t === "op" && (t.v === "@" || t.v === "." || t.v === "..");
  }

  function pathExpr(): Ast {
    const t = peek();
    if (!t) throw new Error("unexpected end of expression");
    if (t.t === "op" && (t.v === "/" || t.v === "//")) {
      p++;
      const steps: Step[] = [];
      if (t.v === "//") {
        steps.push(dosStep());
        steps.push(...relPath());
      } else if (startsStep()) {
        steps.push(...relPath());
      }
      return { k: "path", abs: true, steps };
    }
    if (startsStep()) return { k: "path", abs: false, steps: relPath() };
    // filter expression
    let e = primary();
    const preds: Ast[] = [];
    while (isOp("[")) preds.push(predicate());
    if (preds.length) e = { k: "filter", e, preds };
    if (isOp("/") || isOp("//")) {
      const steps: Step[] = [];
      if (toks[p++].v === "//") steps.push(dosStep());
      steps.push(...relPath());
      return { k: "path", abs: false, steps, filter: e };
    }
    return e;
  }

  function dosStep(): Step {
    return { axis: "descendant-or-self", test: { kind: "type", type: "node" }, preds: [] };
  }

  function relPath(): Step[] {
    const steps = [step()];
    while (isOp("/") || isOp("//")) {
      if (toks[p++].v === "//") steps.push(dosStep());
      steps.push(step());
    }
    return steps;
  }

  function step(): Step {
    if (isOp(".")) {
      p++;
      return { axis: "self", test: { kind: "type", type: "node" }, preds: [] };
    }
    if (isOp("..")) {
      p++;
      return { axis: "parent", test: { kind: "type", type: "node" }, preds: [] };
    }
    let axis = "child";
    if (isOp("@")) {
      p++;
      axis = "attribute";
    } else if (peek()?.t === "axis") {
      axis = toks[p++].v;
    }
    const t = toks[p++];
    if (!t) throw new Error("expected node test");
    let test: Step["test"];
    if (t.t === "name") test = t.v === "*" ? { kind: "any" } : { kind: "name", name: t.v };
    else if (t.t === "nodetype") {
      expect("(");
      if (peek()?.t === "str") p++;
      expect(")");
      test = { kind: "type", type: t.v };
    } else throw new Error(`unexpected '${t.v}' in location step`);
    const preds: Ast[] = [];
    while (isOp("[")) preds.push(predicate());
    return { axis, test, preds };
  }

  function predicate(): Ast {
    expect("[");
    const e = or();
    expect("]");
    return e;
  }

  function primary(): Ast {
    const t = toks[p++];
    if (!t) throw new Error("unexpected end of expression");
    if (t.t === "num") return { k: "num", v: Number(t.v) };
    if (t.t === "str") return { k: "str", v: t.v };
    if (t.t === "op" && t.v === "(") {
      const e = or();
      expect(")");
      return e;
    }
    if (t.t === "fn") {
      expect("(");
      const args: Ast[] = [];
      if (!isOp(")")) {
        args.push(or());
        while (isOp(",")) {
          p++;
          args.push(or());
        }
      }
      expect(")");
      if (!(t.v in FUNCS)) throw new Error(`unknown function ${t.v}()`);
      return { k: "fn", name: t.v, args };
    }
    if (t.t === "op" && t.v === "$") throw new Error("variables are not supported");
    throw new Error(`unexpected '${t.v}'`);
  }

  const ast = or();
  if (p < toks.length) throw new Error(`unexpected '${toks[p].v}'`);
  return ast;
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

export function evaluate(ast: Ast, node: HNode): XValue {
  return ev(ast, { node, pos: 1, size: 1 });
}

const docOrder = (nodes: HNode[]) => {
  const seen = new Set<HNode>();
  return nodes.filter((n) => (seen.has(n) ? false : (seen.add(n), true))).sort((a, b) => a.order - b.order);
};

function rootOf(n: HNode): HNode {
  while (n.parent) n = n.parent;
  return n;
}

function descendants(n: HNode, out: HNode[]) {
  for (const c of n.children) {
    out.push(c);
    descendants(c, out);
  }
}

const REVERSE = new Set(["ancestor", "ancestor-or-self", "preceding", "preceding-sibling"]);

function axisNodes(n: HNode, axis: string): HNode[] {
  const out: HNode[] = [];
  switch (axis) {
    case "child":
      return n.type === "attribute" ? [] : n.children.slice();
    case "attribute":
      return n.attrs.slice();
    case "self":
      return [n];
    case "parent":
      return n.parent ? [n.parent] : [];
    case "descendant":
      if (n.type !== "attribute") descendants(n, out);
      return out;
    case "descendant-or-self":
      out.push(n);
      if (n.type !== "attribute") descendants(n, out);
      return out;
    case "ancestor":
    case "ancestor-or-self": {
      if (axis === "ancestor-or-self") out.push(n);
      for (let p = n.parent; p; p = p.parent) out.push(p);
      return out;
    }
    case "following-sibling":
    case "preceding-sibling": {
      if (!n.parent || n.type === "attribute") return [];
      const sib = n.parent.children;
      const i = sib.indexOf(n);
      return axis === "following-sibling" ? sib.slice(i + 1) : sib.slice(0, i).reverse();
    }
    case "following": {
      const all: HNode[] = [];
      descendants(rootOf(n), all);
      const desc = new Set<HNode>();
      if (n.type !== "attribute") {
        const d: HNode[] = [];
        descendants(n, d);
        d.forEach((x) => desc.add(x));
      }
      return all.filter((x) => x.order > n.order && !desc.has(x));
    }
    case "preceding": {
      const all: HNode[] = [];
      descendants(rootOf(n), all);
      const anc = new Set<HNode>();
      for (let p = n.parent; p; p = p.parent) anc.add(p);
      return all.filter((x) => x.order < n.order && !anc.has(x)).reverse();
    }
    default:
      return [];
  }
}

function matches(n: HNode, step: Step): boolean {
  const principal = step.axis === "attribute" ? "attribute" : "element";
  const t = step.test;
  if (t.kind === "any") return n.type === principal;
  if (t.kind === "name") {
    if (n.type !== principal) return false;
    if (t.name.endsWith(":*")) return true;
    return n.name === t.name || n.name === t.name.slice(t.name.indexOf(":") + 1);
  }
  switch (t.type) {
    case "node":
      return true;
    case "text":
      return n.type === "text";
    case "comment":
      return n.type === "comment";
    default:
      return false;
  }
}

function applyPreds(nodes: HNode[], preds: Ast[]): HNode[] {
  for (const pr of preds) {
    const size = nodes.length;
    nodes = nodes.filter((node, i) => {
      const v = ev(pr, { node, pos: i + 1, size });
      return typeof v === "number" ? v === i + 1 : toBool(v);
    });
  }
  return nodes;
}

function evalSteps(start: HNode[], steps: Step[]): HNode[] {
  let cur = start;
  for (const step of steps) {
    const next: HNode[] = [];
    for (const n of cur) {
      let nodes = axisNodes(n, step.axis).filter((x) => matches(x, step));
      nodes = applyPreds(nodes, step.preds);
      next.push(...nodes);
    }
    cur = REVERSE.has(step.axis) || cur.length > 1 ? docOrder(next) : next;
  }
  return cur;
}

function ev(a: Ast, c: Ctx): XValue {
  switch (a.k) {
    case "num":
      return a.v;
    case "str":
      return a.v;
    case "neg":
      return -toNum(ev(a.e, c));
    case "filter": {
      const v = ev(a.e, c);
      if (!Array.isArray(v)) throw new Error("predicate applied to a non-node-set");
      return applyPreds(docOrder(v), a.preds);
    }
    case "path": {
      let start: HNode[];
      if (a.filter) {
        const v = ev(a.filter, c);
        if (!Array.isArray(v)) throw new Error("path applied to a non-node-set");
        start = v;
      } else start = [a.abs ? rootOf(c.node) : c.node];
      return evalSteps(start, a.steps);
    }
    case "fn":
      return FUNCS[a.name](c, a.args);
    case "bin": {
      if (a.op === "or") return toBool(ev(a.l, c)) || toBool(ev(a.r, c));
      if (a.op === "and") return toBool(ev(a.l, c)) && toBool(ev(a.r, c));
      const l = ev(a.l, c);
      const r = ev(a.r, c);
      switch (a.op) {
        case "|":
          if (!Array.isArray(l) || !Array.isArray(r)) throw new Error("union of non-node-sets");
          return docOrder([...l, ...r]);
        case "+":
          return toNum(l) + toNum(r);
        case "-":
          return toNum(l) - toNum(r);
        case "mul":
          return toNum(l) * toNum(r);
        case "div":
          return toNum(l) / toNum(r);
        case "mod":
          return toNum(l) % toNum(r);
        default:
          return compare(a.op, l, r);
      }
    }
  }
}

function cmpAtoms(op: string, a: string | number | boolean, b: string | number | boolean): boolean {
  if (op === "=" || op === "!=") {
    let eq: boolean;
    if (typeof a === "boolean" || typeof b === "boolean") eq = toBool(a) === toBool(b);
    else if (typeof a === "number" || typeof b === "number") eq = toNum(a) === toNum(b);
    else eq = a === b;
    return op === "=" ? eq : !eq;
  }
  const x = toNum(a);
  const y = toNum(b);
  return op === "<" ? x < y : op === ">" ? x > y : op === "<=" ? x <= y : x >= y;
}

function compare(op: string, l: XValue, r: XValue): boolean {
  if (Array.isArray(l) && Array.isArray(r)) {
    const rs = r.map(stringValue);
    return l.some((n) => rs.some((s) => cmpAtoms(op, stringValue(n), s)));
  }
  if (Array.isArray(l) || Array.isArray(r)) {
    const nodes = (Array.isArray(l) ? l : r) as HNode[];
    const other = (Array.isArray(l) ? r : l) as string | number | boolean;
    if (typeof other === "boolean") return cmpAtoms(op, Array.isArray(l) ? toBool(l) : other, Array.isArray(l) ? other : toBool(r));
    return nodes.some((n) => {
      const sv: string | number = typeof other === "number" ? toNum(stringValue(n)) : stringValue(n);
      return Array.isArray(l) ? cmpAtoms(op, sv, other) : cmpAtoms(op, other, sv);
    });
  }
  return cmpAtoms(op, l, r);
}

export function toStr(v: XValue): string {
  if (Array.isArray(v)) return v.length ? stringValue(v[0]) : "";
  if (typeof v === "number") {
    if (Number.isNaN(v)) return "NaN";
    if (!Number.isFinite(v)) return v > 0 ? "Infinity" : "-Infinity";
    return Number.isInteger(v) ? v.toFixed(0) : String(v);
  }
  if (typeof v === "boolean") return v ? "true" : "false";
  return v;
}

export function toNum(v: XValue): number {
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  const s = toStr(v).trim();
  return /^-?(\d+(\.\d*)?|\.\d+)$/.test(s) ? Number(s) : NaN;
}

export function toBool(v: XValue): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "number") return v !== 0 && !Number.isNaN(v);
  if (typeof v === "string") return v.length > 0;
  return v;
}

const arg = (c: Ctx, args: Ast[], i: number) => ev(args[i], c);
const strArg = (c: Ctx, args: Ast[], i: number) => (args[i] ? toStr(ev(args[i], c)) : stringValue(c.node));
const nodesArg = (c: Ctx, args: Ast[], i: number): HNode[] => {
  const v = ev(args[i], c);
  if (!Array.isArray(v)) throw new Error("argument is not a node-set");
  return v;
};
const xpathRound = (x: number) => (Number.isNaN(x) || !Number.isFinite(x) ? x : Math.floor(x + 0.5));

const FUNCS: Record<string, (c: Ctx, args: Ast[]) => XValue> = {
  last: (c) => c.size,
  position: (c) => c.pos,
  count: (c, a) => nodesArg(c, a, 0).length,
  "local-name": (c, a) => {
    const n = a[0] ? nodesArg(c, a, 0)[0] : c.node;
    return n && (n.type === "element" || n.type === "attribute") ? n.name.slice(n.name.indexOf(":") + 1) : "";
  },
  name: (c, a) => {
    const n = a[0] ? nodesArg(c, a, 0)[0] : c.node;
    return n && (n.type === "element" || n.type === "attribute") ? n.name : "";
  },
  "namespace-uri": () => "",
  string: (c, a) => (a[0] ? toStr(arg(c, a, 0)) : stringValue(c.node)),
  concat: (c, a) => a.map((_, i) => toStr(arg(c, a, i))).join(""),
  "starts-with": (c, a) => strArg(c, a, 0).startsWith(strArg(c, a, 1)),
  "ends-with": (c, a) => strArg(c, a, 0).endsWith(strArg(c, a, 1)),
  contains: (c, a) => strArg(c, a, 0).includes(strArg(c, a, 1)),
  "substring-before": (c, a) => {
    const s = strArg(c, a, 0);
    const i = s.indexOf(strArg(c, a, 1));
    return i < 0 ? "" : s.slice(0, i);
  },
  "substring-after": (c, a) => {
    const s = strArg(c, a, 0);
    const t = strArg(c, a, 1);
    const i = s.indexOf(t);
    return i < 0 ? "" : s.slice(i + t.length);
  },
  substring: (c, a) => {
    const chars = [...strArg(c, a, 0)];
    const start = xpathRound(toNum(arg(c, a, 1)));
    const end = a[2] ? start + xpathRound(toNum(arg(c, a, 2))) : Infinity;
    return chars.filter((_, i) => i + 1 >= start && i + 1 < end).join("");
  },
  "string-length": (c, a) => [...strArg(c, a, 0)].length,
  "normalize-space": (c, a) => strArg(c, a, 0).trim().replace(/\s+/g, " "),
  translate: (c, a) => {
    const from = [...strArg(c, a, 1)];
    const to = [...strArg(c, a, 2)];
    return [...strArg(c, a, 0)]
      .map((ch) => {
        const i = from.indexOf(ch);
        return i < 0 ? ch : (to[i] ?? "");
      })
      .join("");
  },
  "lower-case": (c, a) => strArg(c, a, 0).toLowerCase(),
  "upper-case": (c, a) => strArg(c, a, 0).toUpperCase(),
  matches: (c, a) => new RegExp(strArg(c, a, 1)).test(strArg(c, a, 0)),
  replace: (c, a) => strArg(c, a, 0).replace(new RegExp(strArg(c, a, 1), "g"), strArg(c, a, 2).replace(/\$(\d)/g, "$$$1")),
  "string-join": (c, a) => nodesArg(c, a, 0).map(stringValue).join(strArg(c, a, 1)),
  boolean: (c, a) => toBool(arg(c, a, 0)),
  not: (c, a) => !toBool(arg(c, a, 0)),
  true: () => true,
  false: () => false,
  lang: () => false,
  number: (c, a) => (a[0] ? toNum(arg(c, a, 0)) : toNum(stringValue(c.node))),
  sum: (c, a) => nodesArg(c, a, 0).reduce((s, n) => s + toNum(stringValue(n)), 0),
  floor: (c, a) => Math.floor(toNum(arg(c, a, 0))),
  ceiling: (c, a) => Math.ceil(toNum(arg(c, a, 0))),
  round: (c, a) => xpathRound(toNum(arg(c, a, 0))),
};
