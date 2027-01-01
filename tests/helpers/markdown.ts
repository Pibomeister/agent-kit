import { Parser } from "commonmark";

const parser = new Parser();

export function markdown(text: string) {
  const walker = parser.parse(text).walker();
  let links: string[] = [];
  let heading = "";
  const paragraphs: { prose: string; lines: string[]; links: string[]; heading: string }[] = [];
  const lines = text.split(/\r?\n/);
  let prose = "";
  for (let event = walker.next(); event; event = walker.next()) {
    const { node, entering } = event;
    if (node.type === "heading" || node.type === "paragraph") {
      if (entering) {
        prose = "";
        links = [];
      } else if (node.type === "heading") {
        heading = prose;
      } else {
        const [[start], [end]] = node.sourcepos;
        paragraphs.push({
          prose: prose.replaceAll(/\s+/g, " "),
          lines: lines.slice(start - 1, end),
          links,
          heading,
        });
      }
    } else if (entering && node.type === "link" && node.destination) {
      links.push(node.destination);
    } else if (node.type === "text" || node.type === "code") prose += node.literal;
    else if (node.type === "softbreak" || node.type === "linebreak") prose += " ";
  }
  return { paragraphs };
}
