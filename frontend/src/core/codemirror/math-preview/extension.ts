/* Copyright 2026 Marimo. All rights reserved. */
import { syntaxTree } from "@codemirror/language";
import {
  type EditorState,
  type Extension,
  StateEffect,
  StateField,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";

/**
 * A view-only overlay that renders Python math in mathematical notation
 * (e.g. `(a + b) / math.sqrt(x ** 3)`). The document text is never modified,
 * so execution, copy/paste, and undo are unaffected.
 */

export type MathNode =
  | { kind: "text"; text: string; variable?: boolean }
  | { kind: "row"; children: MathNode[] }
  | { kind: "power"; base: MathNode; exponent: MathNode }
  | { kind: "subscript"; base: MathNode; subscript: MathNode }
  | { kind: "fraction"; numerator: MathNode; denominator: MathNode }
  | { kind: "sqrt"; radicand: MathNode }
  | { kind: "abs"; value: MathNode }
  | { kind: "bigOperator"; symbol: "∑" | "∏"; operand: MathNode };

export interface MathExpression {
  from: number;
  to: number;
  math: MathNode;
}

const MATH_MODULES = new Set(["math", "np", "numpy"]);
const CONSTANTS: Record<string, string> = {
  pi: "π",
  e: "e",
  tau: "τ",
  inf: "∞",
};
const INFIX_OPERATORS: Record<string, string> = {
  "+": " + ",
  "-": " − ",
  "*": " · ",
};
const COMPARISON_OPERATORS: Record<string, string> = {
  "<": " < ",
  ">": " > ",
  "<=": " ≤ ",
  ">=": " ≥ ",
  "==": " = ",
  "!=": " ≠ ",
};
const PREFIX_OPERATORS: Record<string, string> = { "-": "−", "+": "+" };
/** Builtins that are unambiguous without a module prefix. */
const BUILTIN_FUNCTIONS = new Set(["abs", "sum"]);
const ROOT_NODES = new Set([
  "BinaryExpression",
  "CallExpression",
  "MemberExpression",
  "ParenthesizedExpression",
  "UnaryExpression",
]);

const text = (value: string): MathNode => ({ kind: "text", text: value });
const row = (...children: MathNode[]): MathNode => ({ kind: "row", children });
const parenthesized = (value: MathNode) => row(text("("), value, text(")"));
/** Brackets a compound operand of a postfix (`!`, `ᵀ`, `⁻¹`) or `∑`/`∏`. */
const grouped = (value: MathNode) =>
  needsBracketsInline(value) || value.kind === "fraction"
    ? parenthesized(value)
    : value;

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const children: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    children.push(child);
  }
  return children;
}

function withoutParentheses(node: SyntaxNode): SyntaxNode {
  if (node.name !== "ParenthesizedExpression") {
    return node;
  }
  const inner = childrenOf(node).filter(
    (c) => c.name !== "(" && c.name !== ")",
  );
  return inner.length === 1 ? inner[0] : node;
}

/**
 * Converts a Python expression to math notation. Returns `null` for anything
 * that isn't plain arithmetic, so ambiguous syntax (e.g. `^`, which is XOR in
 * Python) is never shown as math.
 */
class MathConverter {
  /** Whether the expression contains something worth rendering as math. */
  public hasMath = false;
  private readonly state: EditorState;

  public constructor(state: EditorState) {
    this.state = state;
  }

  public convert(node: SyntaxNode): MathNode | null {
    switch (node.name) {
      case "Number":
        return text(this.source(node));
      case "VariableName":
        return { kind: "text", text: this.source(node), variable: true };
      case "ParenthesizedExpression": {
        const inner = withoutParentheses(node);
        const value = inner === node ? null : this.convert(inner);
        return value && parenthesized(value);
      }
      case "UnaryExpression":
        return this.convertUnary(node);
      case "BinaryExpression":
        return this.convertBinary(node);
      case "MemberExpression":
        return this.convertMember(node);
      case "CallExpression":
        return this.convertCall(node);
      default:
        return null;
    }
  }

  private source(node: SyntaxNode): string {
    return this.state.sliceDoc(node.from, node.to);
  }

  private convertUnary(node: SyntaxNode): MathNode | null {
    const [operator, operand] = childrenOf(node);
    const symbol = operator && PREFIX_OPERATORS[this.source(operator)];
    const value = operand && this.convert(operand);
    return symbol && value ? row(text(symbol), value) : null;
  }

  private convertBinary(node: SyntaxNode): MathNode | null {
    const children = childrenOf(node);
    if (children.length !== 3) {
      return null;
    }
    const [left, operatorNode, right] = children;
    const operator = this.source(operatorNode);

    if (operatorNode.name === "CompareOp") {
      const symbol = COMPARISON_OPERATORS[operator];
      const leftValue = this.convert(left);
      const rightValue = this.convert(right);
      this.hasMath = true;
      return symbol && leftValue && rightValue
        ? row(leftValue, text(symbol), rightValue)
        : null;
    }
    if (operatorNode.name !== "ArithOp") {
      return null;
    }

    if (operator === "**") {
      const base = this.convert(left);
      const exponent = this.convert(withoutParentheses(right));
      this.hasMath = true;
      return base && exponent ? { kind: "power", base, exponent } : null;
    }
    if (operator === "/") {
      const numerator = this.convert(withoutParentheses(left));
      const denominator = this.convert(withoutParentheses(right));
      this.hasMath = true;
      return numerator && denominator
        ? { kind: "fraction", numerator, denominator }
        : null;
    }

    const symbol = INFIX_OPERATORS[operator];
    const leftValue = this.convert(left);
    const rightValue = this.convert(right);
    return symbol && leftValue && rightValue
      ? row(leftValue, text(symbol), rightValue)
      : null;
  }

  /** `math.pi` → π, and `A.T` → Aᵀ. */
  private convertMember(node: SyntaxNode): MathNode | null {
    const name = this.mathModuleMember(node);
    const symbol = name && CONSTANTS[name];
    if (symbol) {
      this.hasMath = true;
      return { kind: "text", text: symbol, variable: true };
    }

    const [object, dot, property] = childrenOf(node);
    if (
      dot?.name !== "." ||
      property?.name !== "PropertyName" ||
      this.source(property) !== "T"
    ) {
      return null;
    }
    const value = object && this.convert(object);
    if (!value) {
      return null;
    }
    this.hasMath = true;
    return { kind: "power", base: grouped(value), exponent: text("T") };
  }

  private convertCall(node: SyntaxNode): MathNode | null {
    const [callee, argList] = childrenOf(node);
    if (!callee || argList?.name !== "ArgList") {
      return null;
    }
    if (this.isNumpyArrayConstructor(callee)) {
      return this.convertArrayCall(argList);
    }
    const name = this.functionName(callee);
    const args = this.convertArguments(argList);
    if (!name || !args) {
      return null;
    }

    const [first, second] = args;
    const call = (fn: MathNode) => row(fn, parenthesized(first));
    const log = (base: MathNode) =>
      call({ kind: "subscript", base: text("log"), subscript: base });

    let result: MathNode | null = null;
    if (args.length === 1) {
      switch (name) {
        case "sqrt":
          result = { kind: "sqrt", radicand: first };
          break;
        case "exp":
          result = { kind: "power", base: text("e"), exponent: first };
          break;
        case "abs":
        case "fabs":
          result = { kind: "abs", value: first };
          break;
        case "log10":
          result = log(text("10"));
          break;
        case "log2":
          result = log(text("2"));
          break;
        case "log":
        case "sin":
        case "cos":
        case "tan":
          result = call(text(name));
          break;
        case "sum":
        case "fsum":
          result = {
            kind: "bigOperator",
            symbol: "∑",
            operand: grouped(first),
          };
          break;
        case "prod":
          result = {
            kind: "bigOperator",
            symbol: "∏",
            operand: grouped(first),
          };
          break;
        case "factorial":
          result = row(grouped(first), text("!"));
          break;
        case "transpose":
          result = { kind: "power", base: grouped(first), exponent: text("T") };
          break;
        case "linalg.inv":
          result = {
            kind: "power",
            base: grouped(first),
            exponent: text("−1"),
          };
          break;
      }
    } else if (args.length === 2 && name === "log") {
      result = log(second);
    }

    if (result) {
      this.hasMath = true;
    }
    return result;
  }

  /**
   * Resolves a callee to a supported function name: builtins (`abs`, `sum`),
   * `math.f` / `np.f` / `numpy.f`, or `np.linalg.f` as `linalg.f`.
   */
  private functionName(callee: SyntaxNode): string | null {
    if (callee.name === "VariableName") {
      const name = this.source(callee);
      return BUILTIN_FUNCTIONS.has(name) ? name : null;
    }
    const member = this.mathModuleMember(callee);
    if (member) {
      return member;
    }
    // np.linalg.f
    const [object, dot, property] = childrenOf(callee);
    if (
      callee.name !== "MemberExpression" ||
      dot?.name !== "." ||
      property?.name !== "PropertyName" ||
      !object ||
      this.mathModuleMember(object) !== "linalg" ||
      this.source(object.firstChild ?? object) === "math"
    ) {
      return null;
    }
    return `linalg.${this.source(property)}`;
  }

  /** `np.array` / `np.asarray` (but not `math.array`, which doesn't exist). */
  private isNumpyArrayConstructor(callee: SyntaxNode): boolean {
    const name = this.mathModuleMember(callee);
    const module = callee.firstChild && this.source(callee.firstChild);
    return (
      (name === "array" || name === "asarray") &&
      (module === "np" || module === "numpy")
    );
  }

  /**
   * `np.array([1, 2, 3])` renders as the vector [1, 2, 3]. Arrays alone
   * aren't flagged as math, so `a = np.array([1, 2])` stays as code.
   */
  private convertArrayCall(argList: SyntaxNode): MathNode | null {
    const args = childrenOf(argList).filter(
      (c) => c.name !== "(" && c.name !== ")",
    );
    return args.length === 1 && args[0].name === "ArrayExpression"
      ? this.convertArrayLiteral(args[0])
      : null;
  }

  private convertArrayLiteral(node: SyntaxNode): MathNode | null {
    const children = childrenOf(node);
    const commas = children.filter((c) => c.name === ",").length;
    const items = children.filter(
      (c) => c.name !== "[" && c.name !== "]" && c.name !== ",",
    );
    // A trailing comma is allowed: `[1, 2,]`.
    if (
      items.length === 0 ||
      (commas !== items.length - 1 && commas !== items.length)
    ) {
      return null;
    }
    const parts: MathNode[] = [text("[")];
    for (const [index, item] of items.entries()) {
      const value =
        item.name === "ArrayExpression"
          ? this.convertArrayLiteral(item)
          : this.convert(item);
      if (!value) {
        return null;
      }
      parts.push(...(index > 0 ? [text(", ")] : []), value);
    }
    parts.push(text("]"));
    return row(...parts);
  }

  /** Returns `name` for `math.name`, `np.name`, or `numpy.name`. */
  private mathModuleMember(node: SyntaxNode): string | null {
    if (node.name !== "MemberExpression") {
      return null;
    }
    const [module, dot, property] = childrenOf(node);
    if (
      module?.name !== "VariableName" ||
      dot?.name !== "." ||
      property?.name !== "PropertyName" ||
      !MATH_MODULES.has(this.source(module))
    ) {
      return null;
    }
    return this.source(property);
  }

  /** Positional arguments only; keyword or starred arguments return `null`. */
  private convertArguments(argList: SyntaxNode): MathNode[] | null {
    const children = childrenOf(argList);
    const commas = children.filter((c) => c.name === ",").length;
    const args = children.filter(
      (c) => c.name !== "(" && c.name !== ")" && c.name !== ",",
    );
    if (args.length === 0 || args.length !== commas + 1) {
      return null;
    }
    const converted: MathNode[] = [];
    for (const arg of args) {
      const value = this.convert(withoutParentheses(arg));
      if (!value) {
        return null;
      }
      converted.push(value);
    }
    return converted;
  }
}

/**
 * Finds the outermost single-line expressions that can be shown as math.
 * Unsupported expressions are searched for supported sub-expressions instead.
 * Multi-line expressions are skipped because view plugins can't replace line
 * breaks; their single-line parts are still rendered.
 */
export function findMathExpressions(state: EditorState): MathExpression[] {
  const expressions: MathExpression[] = [];
  syntaxTree(state).iterate({
    enter: (ref) => {
      if (
        !ROOT_NODES.has(ref.name) ||
        state.doc.lineAt(ref.from).number !== state.doc.lineAt(ref.to).number
      ) {
        return;
      }
      const converter = new MathConverter(state);
      const math = converter.convert(ref.node);
      if (math && converter.hasMath) {
        expressions.push({ from: ref.from, to: ref.to, math });
        return false;
      }
    },
  });
  return expressions;
}

function element(tag: string, className: string, ...children: Node[]) {
  const el = document.createElement(tag);
  el.className = className;
  el.append(...children);
  return el;
}

const INFIX_SYMBOLS = new Set([
  ...Object.values(INFIX_OPERATORS),
  ...Object.values(COMPARISON_OPERATORS),
]);

/** Whether `a/b` notation needs brackets around this operand. */
function needsBracketsInline(math: MathNode): boolean {
  return (
    math.kind === "row" &&
    math.children.some(
      (child) => child.kind === "text" && INFIX_SYMBOLS.has(child.text),
    )
  );
}

function renderInlineOperand(
  math: MathNode,
  render: (math: MathNode) => Node,
): Node {
  return render(needsBracketsInline(math) ? parenthesized(math) : math);
}

/**
 * Renders a math tree to DOM. Inside superscripts and subscripts
 * (`inScript`), fractions are written inline as `a/b`; a stacked fraction
 * can't fit in a script's reduced line height.
 */
export function renderMath(math: MathNode, inScript = false): Node {
  const render = (child: MathNode) => renderMath(child, inScript);
  switch (math.kind) {
    case "text":
      return math.variable
        ? element("i", "cm-math-var", document.createTextNode(math.text))
        : document.createTextNode(math.text);
    case "row":
      return element("span", "", ...math.children.map(render));
    case "power":
      return element(
        "span",
        "",
        render(math.base),
        element("sup", "cm-math-sup", renderMath(math.exponent, true)),
      );
    case "subscript":
      return element(
        "span",
        "",
        render(math.base),
        element("sub", "cm-math-sub", renderMath(math.subscript, true)),
      );
    case "fraction":
      if (inScript) {
        return element(
          "span",
          "",
          renderInlineOperand(math.numerator, render),
          document.createTextNode("/"),
          renderInlineOperand(math.denominator, render),
        );
      }
      return element(
        "span",
        "cm-math-frac",
        element("span", "cm-math-num", render(math.numerator)),
        element("span", "cm-math-den", render(math.denominator)),
      );
    case "sqrt":
      return element(
        "span",
        "",
        document.createTextNode("√"),
        element("span", "cm-math-radicand", render(math.radicand)),
      );
    case "abs":
      return element(
        "span",
        "",
        document.createTextNode("|"),
        render(math.value),
        document.createTextNode("|"),
      );
    case "bigOperator":
      return element(
        "span",
        "",
        element("span", "cm-math-bigop", document.createTextNode(math.symbol)),
        render(math.operand),
      );
  }
}

class MathWidget extends WidgetType {
  private readonly math: MathNode;
  private readonly source: string;

  public constructor(math: MathNode, source: string) {
    super();
    this.math = math;
    this.source = source;
  }

  public override eq(other: MathWidget): boolean {
    return other.source === this.source;
  }

  public toDOM(): HTMLElement {
    const wrapper = element("span", "cm-math-preview", renderMath(this.math));
    wrapper.title = this.source;
    wrapper.setAttribute("aria-label", this.source);
    return wrapper;
  }

  // Let clicks reach the editor so the cursor lands here and reveals the code.
  public override ignoreEvent(): boolean {
    return false;
  }
}

export const MATH_PREVIEW_MIN_SCALE = 1;
export const MATH_PREVIEW_MAX_SCALE = 2.5;
export const MATH_PREVIEW_SCALE_STEP = 0.25;

interface MathPreviewSettings {
  enabled: boolean;
  /** Font size multiplier for rendered math, relative to the code font. */
  scale: number;
}

const setMathPreview = StateEffect.define<boolean>();
const setMathPreviewScale = StateEffect.define<number>();

const mathPreviewSettings = StateField.define<MathPreviewSettings>({
  create: () => ({ enabled: false, scale: MATH_PREVIEW_MIN_SCALE }),
  update: (settings, tr) => {
    for (const effect of tr.effects) {
      if (effect.is(setMathPreview)) {
        settings = { ...settings, enabled: effect.value };
      } else if (effect.is(setMathPreviewScale)) {
        settings = { ...settings, scale: effect.value };
      }
    }
    return settings;
  },
});

const isEnabled = (state: EditorState) =>
  state.field(mathPreviewSettings).enabled;

function buildDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  if (!isEnabled(state)) {
    return Decoration.none;
  }
  const isBeingEdited = ({ from, to }: MathExpression) =>
    view.hasFocus &&
    state.selection.ranges.some(
      (range) => range.from <= to && range.to >= from,
    );

  return Decoration.set(
    findMathExpressions(state)
      .filter((expression) => !isBeingEdited(expression))
      .map(({ from, to, math }) =>
        Decoration.replace({
          widget: new MathWidget(math, state.sliceDoc(from, to)),
        }).range(from, to),
      ),
  );
}

const mathPreviewPlugin = ViewPlugin.fromClass(
  class {
    public decorations: DecorationSet;

    public constructor(view: EditorView) {
      this.decorations = buildDecorations(view);
    }

    public update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.selectionSet ||
        update.focusChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state) ||
        isEnabled(update.startState) !== isEnabled(update.state)
      ) {
        this.decorations = buildDecorations(update.view);
      }
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

const mathPreviewTheme = EditorView.theme({
  ".cm-math-preview": {
    fontFamily: "var(--text-font, serif)",
    fontSize: "calc(var(--cm-math-scale, 1) * 1em)",
    cursor: "text",
  },
  ".cm-math-preview .cm-math-sup, .cm-math-preview .cm-math-sub": {
    fontSize: "0.75em",
    lineHeight: "1",
  },
  ".cm-math-preview .cm-math-frac": {
    display: "inline-flex",
    flexDirection: "column",
    verticalAlign: "middle",
    textAlign: "center",
    fontSize: "0.85em",
    margin: "0 0.15em",
  },
  ".cm-math-preview .cm-math-num": {
    borderBottom: "1px solid currentColor",
    padding: "0 0.2em",
  },
  ".cm-math-preview .cm-math-den": {
    padding: "0 0.2em",
  },
  ".cm-math-preview .cm-math-radicand": {
    borderTop: "1px solid currentColor",
    paddingLeft: "0.1em",
  },
  ".cm-math-preview .cm-math-bigop": {
    fontSize: "1.2em",
    marginRight: "0.1em",
  },
});

const mathPreviewScaleAttribute = EditorView.editorAttributes.compute(
  [mathPreviewSettings],
  (state) => ({
    style: `--cm-math-scale: ${state.field(mathPreviewSettings).scale}`,
  }),
);

export function mathPreviewExtension(): Extension {
  return [
    mathPreviewSettings,
    mathPreviewPlugin,
    mathPreviewTheme,
    mathPreviewScaleAttribute,
  ];
}

export function isMathPreviewEnabled(view: EditorView | null): boolean {
  return view?.state.field(mathPreviewSettings, false)?.enabled ?? false;
}

export function toggleMathPreview(view: EditorView): void {
  view.dispatch({
    effects: setMathPreview.of(!isMathPreviewEnabled(view)),
  });
}

export function getMathPreviewScale(view: EditorView | null): number {
  return (
    view?.state.field(mathPreviewSettings, false)?.scale ??
    MATH_PREVIEW_MIN_SCALE
  );
}

/** Steps the rendered math size up (`1`) or down (`-1`), within limits. */
export function canStepMathPreviewScale(
  view: EditorView | null,
  direction: 1 | -1,
): boolean {
  const scale = getMathPreviewScale(view);
  return direction === 1
    ? scale < MATH_PREVIEW_MAX_SCALE
    : scale > MATH_PREVIEW_MIN_SCALE;
}

export function stepMathPreviewScale(
  view: EditorView,
  direction: 1 | -1,
): void {
  const next = getMathPreviewScale(view) + direction * MATH_PREVIEW_SCALE_STEP;
  view.dispatch({
    effects: setMathPreviewScale.of(
      Math.min(MATH_PREVIEW_MAX_SCALE, Math.max(MATH_PREVIEW_MIN_SCALE, next)),
    ),
  });
}
