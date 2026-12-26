/**
 * Just enough of a page for web/frame.js to run in Node: elements, the selectors it uses, and sizes the
 * test decides. It's for where things go. How they look has to be tried in a browser.
 */
export class FakeElement {
  parent: FakeElement | null = null;
  children: FakeElement[] = [];
  attributes: Record<string, string> = {};
  id = "";
  className = "";
  hidden = false;
  textContent = "";
  title = "";
  src = "";
  href = "";
  width = 800;
  style: Record<string, any> = {
    setProperty(name: string, value: string) {
      this[name] = value;
    },
    getPropertyValue(name: string) {
      return this[name] ?? "";
    },
    removeProperty(name: string) {
      delete this[name];
    }
  };
  disabled = false;
  onclick?: (event: unknown) => void;
  private readonly heard: Record<string, (event: unknown) => void> = {};
  contentWindow?: unknown;

  constructor(readonly tag: string) {}

  /** `data-project-folder` is `dataset.projectFolder`, as in a browser. */
  readonly dataset: Record<string, string> = new Proxy({} as Record<string, string>, {
    get: (_, key) => this.attributes[dataName(String(key))],
    set: (_, key, value) => ((this.attributes[dataName(String(key))] = String(value)), true),
    deleteProperty: (_, key) => delete this.attributes[dataName(String(key))]
  });

  readonly classList = {
    contains: (name: string) => this.className.split(" ").includes(name),
    toggle: (name: string, on: boolean) => {
      const others = this.className.split(" ").filter((n) => n && n !== name);
      this.className = (on ? [...others, name] : others).join(" ");
    }
  };

  get parentElement(): FakeElement | null {
    return this.parent;
  }
  get isConnected(): boolean {
    return this.parent !== null;
  }
  get offsetWidth(): number {
    return 200;
  }
  get offsetHeight(): number {
    return 100;
  }
  get clientWidth(): number {
    return this.width;
  }
  get nextSibling(): FakeElement | null {
    return this.beside(1);
  }
  get previousSibling(): FakeElement | null {
    return this.beside(-1);
  }
  private beside(step: number): FakeElement | null {
    const all = this.parent?.children ?? [];
    return all[all.indexOf(this) + step] ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }
  addEventListener(name: string, run: (event: unknown) => void): void {
    this.heard[name] = run;
  }
  hear(name: string, event: object): void {
    this.heard[name]!({ preventDefault() {}, stopPropagation() {}, ...event });
  }
  contains(other: FakeElement): boolean {
    return other === this || this.all().includes(other);
  }
  focus(): void {}
  blur(): void {}
  append(...nodes: Array<FakeElement | string>): void {
    for (const node of nodes) {
      if (typeof node === "string") this.textContent += node;
      else this.put(node, this.children.length);
    }
  }
  after(node: FakeElement): void {
    node.remove();
    this.parent!.put(node, this.parent!.children.indexOf(this) + 1);
  }
  before(node: FakeElement): void {
    node.remove();
    this.parent!.put(node, this.parent!.children.indexOf(this));
  }
  private put(node: FakeElement, at: number): void {
    node.parent?.children.splice(node.parent.children.indexOf(node), 1);
    node.parent = this;
    this.children.splice(at, 0, node);
  }
  remove(): void {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  getBoundingClientRect() {
    return { left: 0, right: this.width, width: this.width, top: 0, bottom: 40 };
  }

  /** Everything inside, in order. */
  all(): FakeElement[] {
    return this.children.flatMap((c) => [c, ...c.all()]);
  }
  closest(selector: string): FakeElement | null {
    return this.matches(selector) ? this : (this.parent?.closest(selector) ?? null);
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    const own = selector.match(/^:scope > (.+)$/)?.[1];
    return own ? this.children.filter((c) => c.matches(own)) : this.all().filter((e) => e.matches(selector));
  }
  matches(selector: string): boolean {
    return selector.split(",").some((one) => {
      const parts = one.trim().split(/\s+(?![^[]*\])/);
      if (!this.is(parts.pop()!)) return false;
      let up = this.parent;
      while (parts.length) {
        while (up && !up.is(parts.at(-1)!)) up = up.parent;
        if (!up) return false;
        parts.pop();
        up = up.parent;
      }
      return true;
    });
  }
  private is(simple: string): boolean {
    const [, tag, rest] = simple.match(/^([\w-]*)(.*)$/)!;
    if (tag && tag !== this.tag) return false;
    const known = /#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:(~?)="([^"]*)")?\]/g;
    if (rest!.replace(known, "")) throw new Error(`This stand-in for a page doesn't know "${simple}"`);
    return [...rest!.matchAll(known)].every(([, id, name, attribute, word, value]) => {
      if (id) return this.id === id;
      if (name) return this.classList.contains(name);
      const has = this.attributes[attribute!];
      return value === undefined ? has !== undefined : word ? (has ?? "").split(" ").includes(value) : has === value;
    });
  }
}

const dataName = (key: string) => `data-${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;

/** An element with its attributes and what's in it. */
export function el(tag: string, attributes: Record<string, string> = {}, ...children: FakeElement[]): FakeElement {
  const made = new FakeElement(tag);
  Object.assign(made.attributes, attributes);
  made.append(...children);
  return made;
}
