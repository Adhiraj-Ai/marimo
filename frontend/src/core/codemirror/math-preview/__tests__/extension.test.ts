/* Copyright 2026 Marimo. All rights reserved. */

import { python } from "@codemirror/lang-python";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import {
  canStepMathPreviewScale,
  findMathExpressions,
  getMathPreviewScale,
  isMathPreviewEnabled,
  MATH_PREVIEW_MAX_SCALE,
  MATH_PREVIEW_MIN_SCALE,
  mathPreviewExtension,
  renderMath,
  stepMathPreviewScale,
  toggleMathPreview,
} from "../extension";

function createState(doc: string) {
  const state = EditorState.create({
    doc,
    extensions: [python(), mathPreviewExtension()],
  });
  ensureSyntaxTree(state, state.doc.length);
  return state;
}

/** Renders each math expression found in `doc` to an element. */
function render(doc: string): HTMLElement[] {
  return findMathExpressions(createState(doc)).map(({ math }) => {
    const wrapper = document.createElement("span");
    wrapper.append(renderMath(math));
    return wrapper;
  });
}

function renderOne(doc: string): HTMLElement {
  const rendered = render(doc);
  expect(rendered).toHaveLength(1);
  return rendered[0];
}

describe("findMathExpressions", () => {
  it("renders whole-number and symbolic powers as superscripts", () => {
    for (const [code, base, exponent] of [
      ["y = x ** 2", "x", "2"],
      ["y = x**3", "x", "3"],
      ["y = x ** n", "x", "n"],
      ["y = x ** (n + 1)", "x", "n + 1"],
    ]) {
      const el = renderOne(code);
      expect(el.querySelector(".cm-math-sup")?.textContent).toBe(exponent);
      expect(el.textContent).toBe(`${base}${exponent}`);
    }
  });

  it("covers the full outermost expression range", () => {
    expect(
      findMathExpressions(createState("y = a + x ** 3")).map(({ from, to }) => [
        from,
        to,
      ]),
    ).toEqual([[4, 14]]);
  });

  it("keeps brackets around a powered group", () => {
    expect(renderOne("y = (x + y) ** 2").textContent).toBe("(x + y)2");
    expect(renderOne("y = -(x - 1) ** 2").textContent).toBe("−(x − 1)2");
  });

  it("renders division as a fraction without redundant brackets", () => {
    const el = renderOne("y = (a + b) / (c - d)");
    expect(el.querySelector(".cm-math-num")?.textContent).toBe("a + b");
    expect(el.querySelector(".cm-math-den")?.textContent).toBe("c − d");
  });

  it("writes fractions inside exponents inline instead of stacking them", () => {
    const el = renderOne("y = math.exp(-(x - mu) ** 2 / (2 * sigma ** 2))");
    const exponent = el.querySelector(".cm-math-sup");
    expect(exponent?.querySelector(".cm-math-frac")).toBeNull();
    expect(exponent?.textContent).toBe("−(x − mu)2/(2 · sigma2)");
    expect(renderOne("y = x ** (a / b)").textContent).toBe("xa/b");
  });

  it("renders math module functions and constants", () => {
    expect(renderOne("y = math.log(x)").textContent).toBe("log(x)");
    expect(renderOne("y = math.log(x, 2)").textContent).toBe("log2(x)");
    expect(
      renderOne("y = math.log(x, b)").querySelector(".cm-math-sub")
        ?.textContent,
    ).toBe("b");
    expect(renderOne("y = np.log10(x)").textContent).toBe("log10(x)");
    expect(renderOne("y = numpy.log2(x)").textContent).toBe("log2(x)");
    expect(renderOne("y = math.sqrt(x ** 2 + 1)").textContent).toBe("√x2 + 1");
    expect(renderOne("y = math.exp(-x)").textContent).toBe("e−x");
    expect(renderOne("y = abs(x - 1)").textContent).toBe("|x − 1|");
    expect(renderOne("y = math.sin(t) * 2").textContent).toBe("sin(t) · 2");
    expect(renderOne("y = math.pi * r ** 2").textContent).toBe("π · r2");
  });

  it("decorates supported sub-expressions inside unsupported code", () => {
    const state = createState("print(f(x ** 2), math.floor(y / 2))");
    expect(
      findMathExpressions(state).map(({ from, to }) =>
        state.sliceDoc(from, to),
      ),
    ).toEqual(["x ** 2", "y / 2"]);
  });

  it("renders numpy arrays that take part in math", () => {
    expect(renderOne("y = np.array([1, 2, 3, 4, 5]) ** 2").textContent).toBe(
      "[1, 2, 3, 4, 5]2",
    );
    expect(renderOne("y = numpy.asarray([x, -y,]) / 2").textContent).toBe(
      "[x, −y]2",
    );
    expect(
      renderOne("y = np.array([[1, 2], [3, 4]]) * k ** 2").textContent,
    ).toBe("[[1, 2], [3, 4]] · k2");
  });

  it("renders transpose and inverse, bracketing compound operands", () => {
    expect(renderOne("y = A.T").textContent).toBe("AT");
    expect(renderOne("y = (A + B).T").textContent).toBe("(A + B)T");
    expect(renderOne("y = np.transpose(A - B)").textContent).toBe("(A − B)T");
    expect(renderOne("y = np.linalg.inv(A)").textContent).toBe("A−1");
    expect(renderOne("y = numpy.linalg.inv(A).T").textContent).toBe("A−1T");
    expect(
      renderOne("y = np.linalg.inv(np.array([[1, 2], [3, 4]]))").textContent,
    ).toBe("[[1, 2], [3, 4]]−1");
  });

  it("renders sums, products, and factorials", () => {
    expect(renderOne("y = np.sum(x ** 2)").textContent).toBe("∑x2");
    expect(renderOne("y = sum(a + b)").textContent).toBe("∑(a + b)");
    expect(renderOne("y = math.fsum(x)").textContent).toBe("∑x");
    expect(renderOne("y = np.prod(x)").textContent).toBe("∏x");
    expect(renderOne("y = math.prod(1 / x)").textContent).toBe("∏(1x)");
    expect(renderOne("y = math.factorial(n)").textContent).toBe("n!");
    expect(renderOne("y = math.factorial(n - 1) / 2").textContent).toBe(
      "(n − 1)!2",
    );
  });

  it("renders comparisons, including chained ones", () => {
    expect(renderOne("ok = x <= 5").textContent).toBe("x ≤ 5");
    expect(renderOne("ok = 0 <= x < 1").textContent).toBe("0 ≤ x < 1");
    expect(renderOne("ok = a ** 2 >= b").textContent).toBe("a2 ≥ b");
    expect(renderOne("ok = a == b").textContent).toBe("a = b");
    expect(renderOne("if n != 0: pass").textContent).toBe("n ≠ 0");
  });

  it("leaves matrix multiplication and non-numeric comparisons alone", () => {
    expect(
      render(
        [
          "a = A @ B",
          "b = A.shape",
          "c = x is None",
          "d = x in y",
          "e = name == 'foo'",
          "f = np.sum(x, axis=0)",
          "g = math.linalg.inv(A)",
          "h = sum(i for i in y)",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("leaves arrays alone outside math and plain lists unsupported", () => {
    expect(
      render(
        [
          "a = np.array([1, 2, 3])",
          "b = [1, 2, 3] ** 2",
          "c = math.array([1, 2]) ** 2",
          "d = np.array([1, 'a']) ** 2",
          "e = np.array([1, 2], dtype=float) ** 2",
        ].join("\n"),
      ),
    ).toEqual([]);
  });

  it("only renders the single-line parts of a multi-line expression", () => {
    const state = createState("y = (\n    x ** 2\n    + 1\n) / 3");
    expect(
      findMathExpressions(state).map(({ from, to }) =>
        state.sliceDoc(from, to),
      ),
    ).toEqual(["x ** 2"]);
  });

  it("leaves ambiguous or non-math code alone", () => {
    expect(
      render(
        [
          "a = x ^ 2",
          "b = x // 2",
          "c = x % 2",
          "d = a + b",
          "e = math.log(x, base=2)",
          "f = math.floor(x)",
          "g = 'x ** 2'",
          "# x ** 2",
        ].join("\n"),
      ),
    ).toEqual([]);
  });
});

describe("math preview toggle", () => {
  let view: EditorView | null = null;

  afterEach(() => {
    view?.destroy();
    view = null;
  });

  it("only changes the rendered view while enabled", () => {
    view = new EditorView({
      state: createState("y = x ** 3"),
      parent: document.body,
    });

    expect(isMathPreviewEnabled(view)).toBe(false);
    expect(view.dom.querySelector(".cm-math-preview")).toBeNull();

    toggleMathPreview(view);
    expect(isMathPreviewEnabled(view)).toBe(true);
    expect(view.dom.querySelector(".cm-math-preview")?.textContent).toBe("x3");
    expect(view.state.doc.toString()).toBe("y = x ** 3");

    toggleMathPreview(view);
    expect(view.dom.querySelector(".cm-math-preview")).toBeNull();
  });

  it("reports disabled for a missing editor", () => {
    expect(isMathPreviewEnabled(null)).toBe(false);
  });

  it("steps the math size within its limits", () => {
    view = new EditorView({
      state: createState("y = x ** 3"),
      parent: document.body,
    });
    expect(getMathPreviewScale(view)).toBe(MATH_PREVIEW_MIN_SCALE);
    expect(canStepMathPreviewScale(view, -1)).toBe(false);

    stepMathPreviewScale(view, 1);
    expect(getMathPreviewScale(view)).toBe(1.25);
    expect(view.dom.style.getPropertyValue("--cm-math-scale")).toBe("1.25");

    for (let i = 0; i < 10; i++) {
      stepMathPreviewScale(view, 1);
    }
    expect(getMathPreviewScale(view)).toBe(MATH_PREVIEW_MAX_SCALE);
    expect(canStepMathPreviewScale(view, 1)).toBe(false);
  });
});
