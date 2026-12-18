export interface DomNode {
  nodeType: number;
  textContent: string | null;
  childNodes: Iterable<DomNode> | ArrayLike<DomNode>;
}

export interface DomElement extends DomNode {
  tagName: string;
  innerHTML?: string;
  getAttribute(name: string): string | null;
}

export interface DomDocument {
  childNodes?: Iterable<DomNode> | ArrayLike<DomNode>;
  querySelectorAll(selector: string): Iterable<DomElement> | ArrayLike<DomElement>;
  getElementById(id: string): DomElement | null;
}

export interface ReadableArticle {
  title: string | null | undefined;
  content: string | null | undefined;
  textContent: string | null | undefined;
  length: number | null | undefined;
  excerpt: string | null | undefined;
  byline: string | null | undefined;
  dir: string | null | undefined;
  siteName: string | null | undefined;
  lang: string | null | undefined;
  publishedTime: string | null | undefined;
}
