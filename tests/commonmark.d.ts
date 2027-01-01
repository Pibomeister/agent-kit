declare module "commonmark" {
  export class Node {
    type: string;
    destination: string | null;
    sourcepos: [[number, number], [number, number]];
    literal: string | null;
    walker(): { next(): { entering: boolean; node: Node } | null };
  }
  export class Parser {
    parse(markdown: string): Node;
  }
}
