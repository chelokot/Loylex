export type RichInline = string | { type: string; text: RichText };
export type RichText = string | RichInline[];
export type RichDetails = { summary: RichText; blocks: RichText[] };

const escapable = new Set("!#$()*+-.=>[\\]_`{|}~");
const namedEntities: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"' };
const formattingCharacters = new Set("*_~=|$[<`");
const detectedEntity =
  /(?<![\p{L}\p{N}_/<>])\/\w+(?![\p{L}\p{N}_/<>])|(?<![\p{L}\p{N}_])[@#][\p{L}\p{N}_]+|https?:\/\/\S+/gu;

function detect(text: string, skipEntityDetection: boolean): RichInline[] {
  if (skipEntityDetection) return [text];
  const nodes: RichInline[] = [];
  let start = 0;
  for (const match of text.matchAll(detectedEntity)) {
    if (match.index > start) nodes.push(text.slice(start, match.index));
    nodes.push({ type: "entity", text: match[0] });
    start = match.index + match[0].length;
  }
  if (start < text.length) nodes.push(text.slice(start));
  return nodes;
}

export function richInline(source: string, skipEntityDetection: boolean): RichText {
  const nodes: RichInline[] = [];
  let plain = "";
  const flush = () => {
    if (plain) nodes.push(...detect(plain, skipEntityDetection));
    plain = "";
  };
  let index = 0;
  while (index < source.length) {
    const rest = source.slice(index);
    const character = source.charAt(index);
    const escaped = source.charAt(index + 1);
    const entity = rest.match(/^&(?:(lt|gt|amp|quot)|#(\d+));/);
    const htmlCode = rest.match(/^<code>([\s\S]*?)<\/code>/);
    const codeSpan = rest.match(/^(`+)([\s\S]+?)(?<!`)\1(?!`)/);
    const bold = rest.match(/^\*\*([\s\S]+?)\*\*/);
    if (character === "\\" && escapable.has(escaped)) {
      plain += escaped;
      index += 2;
    } else if (entity) {
      plain += entity[1] ? namedEntities[entity[1]] : String.fromCodePoint(Number(entity[2]));
      index += entity[0].length;
    } else if (htmlCode) {
      flush();
      nodes.push({ type: "code", text: richInline(String(htmlCode[1]), true) });
      index += htmlCode[0].length;
    } else if (codeSpan) {
      flush();
      nodes.push({ type: "code", text: String(codeSpan[2]).trim() });
      index += codeSpan[0].length;
    } else if (bold) {
      flush();
      nodes.push({ type: "bold", text: richInline(String(bold[1]), skipEntityDetection) });
      index += bold[0].length;
    } else if (formattingCharacters.has(character)) {
      flush();
      nodes.push({ type: "formatting", text: character });
      index += 1;
    } else {
      plain += character;
      index += 1;
    }
  }
  flush();
  const [only] = nodes;
  return nodes.length === 1 && typeof only === "string" ? only : nodes;
}

export function workAction(verb: string, text: string): RichText {
  return [{ type: "bold", text: verb }, " ", { type: "code", text }];
}

export function richDetails(markdown: string, skipEntityDetection: boolean): RichDetails {
  const open = "<details><summary>";
  const close = "</details>";
  const summaryEnd = markdown.indexOf("</summary>");
  if (!markdown.startsWith(open) || summaryEnd === -1)
    throw new Error(`not a details block: ${markdown}`);
  const end = markdown.indexOf(close);
  const after = markdown.slice(end + close.length);
  if (end === -1 || (after && !after.startsWith("\n\n")))
    throw new Error(`details block closed inside its content: ${markdown}`);
  const body = markdown.slice(summaryEnd + "</summary>".length, end).trim();
  if (!body) throw new Error(`RICH_MESSAGE_EMPTY: ${markdown}`);
  return {
    summary: richInline(markdown.slice(open.length, summaryEnd), skipEntityDetection),
    blocks: body
      .split("\n")
      .map((line) => richInline(line.startsWith("- ") ? line.slice(2) : line, skipEntityDetection)),
  };
}
