import { act, createElement, type ComponentType } from "react";

/**
 * Just enough of a browser to run one client component in the node test environment: React's
 * own renderer and effects are real, only the document is a stand-in. Import this file before
 * the component, and find controls by their label or text the way a person would.
 */
class MiniNode {
  childNodes: MiniNode[] = [];
  parentNode: MiniNode | null = null;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  style = { setProperty: () => undefined };
  attributes: Record<string, string> = {};
  nodeValue = "";
  value = "";

  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
  ) {}

  get tagName() {
    return this.nodeName;
  }
  get ownerDocument() {
    return miniDocument;
  }
  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): MiniNode | null {
    return this.childNodes.at(-1) ?? null;
  }
  get nextSibling() {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get options() {
    return this.childNodes;
  }
  get data() {
    return this.nodeValue;
  }
  get textContent(): string {
    return this.nodeType === 3 ? this.nodeValue : this.childNodes.map((node) => node.textContent).join("");
  }
  set textContent(text: string) {
    this.childNodes = [];
    if (text) this.appendChild(miniDocument.createTextNode(text));
  }
  appendChild(node: MiniNode) {
    return this.insertBefore(node, null);
  }
  insertBefore(node: MiniNode, before: MiniNode | null) {
    node.parentNode?.removeChild(node);
    node.parentNode = this;
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node);
    return node;
  }
  removeChild(node: MiniNode) {
    this.childNodes = this.childNodes.filter((child) => child !== node);
    node.parentNode = null;
    return node;
  }
  contains(node: MiniNode | null): boolean {
    return node !== null && (node === this || this.contains(node.parentNode));
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = String(value);
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
  }
  addEventListener() {}
  removeEventListener() {}
  focus() {}
  click() {}
  scrollIntoView() {}

  /** The props React last rendered on this element. */
  get props(): Record<string, unknown> {
    const key = Object.keys(this).find((name) => name.startsWith("__reactProps$"));
    return key ? (this as unknown as Record<string, Record<string, unknown>>)[key]! : {};
  }
  all(): MiniNode[] {
    return this.childNodes.flatMap((node) => [node, ...node.all()]);
  }
}

const miniDocument = Object.assign(new MiniNode(9, "#document"), {
  createElement: (name: string) => new MiniNode(1, name.toUpperCase()),
  createElementNS: (_ns: string, name: string) => new MiniNode(1, name),
  createTextNode: (text: string) => Object.assign(new MiniNode(3, "#text"), { nodeValue: text }),
  createComment: () => new MiniNode(8, "#comment"),
  visibilityState: "visible",
  activeElement: null,
  querySelector: () => null,
  documentElement: { dataset: {}, removeAttribute: () => undefined },
  body: null as MiniNode | null,
});
miniDocument.body = miniDocument.createElement("body");

const miniWindow = {
  document: miniDocument,
  addEventListener: () => undefined,
  removeEventListener: () => undefined,
  HTMLIFrameElement: class {},
  Element: MiniNode,
  HTMLElement: MiniNode,
  location: { href: "http://localhost/", search: "", pathname: "/", hash: "" },
  history: { state: null, replaceState: () => undefined },
  // Resolved on each call, so a test's fake timers apply.
  setTimeout: (run: () => void, ms?: number) => setTimeout(run, ms),
  clearTimeout: (id: number) => clearTimeout(id),
  setInterval: (run: () => void, ms?: number) => setInterval(run, ms),
  clearInterval: (id: number) => clearInterval(id),
};
Object.assign(globalThis, { window: miniWindow, document: miniDocument, Element: MiniNode, HTMLElement: MiniNode, CSS: { escape: (text: string) => text }, IS_REACT_ACT_ENVIRONMENT: true });

/** Let resolved requests and the effects they cause finish. */
export async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  });
}

export async function mount<P extends object>(component: ComponentType<P>, props: P) {
  const { createRoot } = await import("react-dom/client");
  const container = miniDocument.createElement("div");
  const root = createRoot(container as unknown as Element);
  const show = async (next: P) => {
    await act(async () => root.render(createElement(component, next)));
    await settle();
  };
  await show(props);

  const find = (match: (node: MiniNode) => boolean, what: string) => {
    const found = container.all().find(match);
    if (!found) throw new Error(`Not on the page: ${what}`);
    return found;
  };
  /** An input/textarea/select by aria-label, placeholder or the text of its <label>. */
  const field = (label: string) =>
    find((node) => {
      if (!["INPUT", "TEXTAREA", "SELECT"].includes(node.nodeName)) return false;
      if (node.props["aria-label"] === label || node.props.placeholder === label) return true;
      const labelFor = (other: MiniNode) =>
        other.nodeName === "LABEL" && other.props.htmlFor === node.props.id && other.textContent.startsWith(label);
      if (node.props.id && container.all().some(labelFor)) return true;
      for (let up = node.parentNode; up; up = up.parentNode) {
        if (up.nodeName === "LABEL") return up.textContent.startsWith(label);
      }
      return false;
    }, `field "${label}"`);
  const change = async (node: MiniNode, typed: string, files: File[] | null = null) => {
    // Like a browser: a number box reports text that is not a number as "".
    const value = node.props.type === "number" && Number.isNaN(Number(typed)) ? "" : typed;
    await act(async () =>
      (node.props.onChange as (event: unknown) => void)({ target: { value, files } }),
    );
    await settle();
  };
  const press = async (node: MiniNode, times = 1) => {
    if (node.props.disabled) return;
    const event = { preventDefault: () => undefined, stopPropagation: () => undefined };
    const handlers = [node.props.onClick];
    if (node.props.type === "submit") {
      let up = node.parentNode;
      while (up && up.nodeName !== "FORM") up = up.parentNode;
      handlers.push(up?.props.onSubmit);
    }
    await act(async () => {
      for (let i = 0; i < times; i += 1) {
        for (const handler of handlers) (handler as ((event: unknown) => void) | undefined)?.(event);
      }
    });
    await settle();
  };
  /** The nodes of the table row that has an input holding `value`. */
  const row = (value: string) =>
    find((node) => node.nodeName === "TR" && node.all().some((child) => child.props.value === value), `row "${value}"`).all();
  const rowInputs = (value: string) => row(value).filter((node) => node.nodeName === "INPUT");
  const button = (text: string) =>
    find((node) => node.nodeName === "BUTTON" && (node.props["aria-label"] === text || node.textContent.includes(text)), `button "${text}"`);

  return {
    text: () => container.textContent,
    field,
    button,
    hasButton: (text: string) =>
      container.all().some((node) => node.nodeName === "BUTTON" && (node.props["aria-label"] === text || node.textContent.includes(text))),
    rerender: show,
    type: (label: string, value: string) => change(field(label), value),
    pickFile: (label: string, file: File) => change(field(label), "", [file]),
    /** Like a browser: a disabled button does nothing, a submit button submits its form. */
    click: (text: string, times?: number) => press(button(text), times),
    rowInputs: (value: string) => rowInputs(value).map((node) => node.props.value),
    /** Replace the first input in the row that shows `from`. */
    typeInRow: (value: string, from: string, to: string) =>
      change(rowInputs(value).find((node) => node.props.value === from)!, to),
    clickInRow: (value: string, text: string) =>
      press(row(value).find((node) => node.nodeName === "BUTTON" && node.textContent.includes(text))!),
    unmount: () => act(async () => root.unmount()),
  };
}
