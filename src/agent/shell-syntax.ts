export type ShellWord = {
  text: string;
  substitutions: string[];
};

export type ShellCommand = {
  words: ShellWord[];
  outputs: string[];
  heredoc: string | null;
  piped: boolean;
};

export type ShellScript = {
  commands: ShellCommand[];
  complete: boolean;
};

export const shellNames = new Set(["bash", "dash", "fish", "ksh", "sh", "zsh"]);

export function basename(path: string): string {
  return path.slice(path.replace(/\/+$/, "").lastIndexOf("/") + 1);
}

type Heredoc = { delimiter: string; stripTabs: boolean; body: string | null };

type Token =
  | { kind: "word"; word: ShellWord }
  | { kind: "operator"; operator: string }
  | { kind: "output"; target: string }
  | { kind: "heredoc"; heredoc: Heredoc };

const operators = ["&&", "||", ";;", "|&", ";", "|", "&", "(", ")", "\n"];
const wordBreaks = new Set([" ", "\t", "\n", "|", "&", ";", "(", ")", "<", ">"]);
const doubleQuoteEscapes = new Set(["$", "`", '"', "\\", "\n"]);

class Lexer {
  readonly tokens: Token[] = [];
  complete = true;
  #index = 0;
  #pendingHeredocs: Heredoc[] = [];

  constructor(private readonly source: string) {}

  run(): void {
    while (this.#index < this.source.length) {
      const character = this.source[this.#index] ?? "";
      if (character === " " || character === "\t") {
        this.#index += 1;
      } else if (character === "\\" && this.source[this.#index + 1] === "\n") {
        this.#index += 2;
      } else if (character === "#") {
        this.#skipComment();
      } else if (!this.#redirection()) {
        const operator = operators.find((candidate) =>
          this.source.startsWith(candidate, this.#index),
        );
        if (operator) {
          this.#index += operator.length;
          this.tokens.push({ kind: "operator", operator });
          if (operator === "\n") this.#readHeredocBodies();
        } else {
          this.#pushWord();
        }
      }
    }
    for (const heredoc of this.#pendingHeredocs) {
      heredoc.body = "";
      this.complete = false;
    }
  }

  #skipComment(): void {
    const end = this.source.indexOf("\n", this.#index);
    this.#index = end === -1 ? this.source.length : end;
  }

  #pushWord(): void {
    const word = this.#readWord();
    const next = this.source[this.#index];
    if (/^\d+$/.test(word.text) && (next === "<" || next === ">")) return;
    this.tokens.push({ kind: "word", word });
  }

  #redirection(): boolean {
    const match = /^(?:<<<|<<-|<<|&>>|&>|>>|>\||>&|<&|<>|>|<)/.exec(
      this.source.slice(this.#index, this.#index + 3),
    );
    if (!match) return false;
    const operator = match[0];
    this.#index += operator.length;
    while (this.source[this.#index] === " " || this.source[this.#index] === "\t") this.#index += 1;
    if (this.#index >= this.source.length || wordBreaks.has(this.source[this.#index] ?? "")) {
      return true;
    }
    const target = this.#readWord().text;
    if (operator === "<<" || operator === "<<-") {
      const heredoc = { delimiter: target, stripTabs: operator === "<<-", body: null };
      this.#pendingHeredocs.push(heredoc);
      this.tokens.push({ kind: "heredoc", heredoc });
    } else if (
      operator.includes(">") &&
      !(operator === ">&" && /^(?:\d+|-)$/.test(target)) &&
      target !== "/dev/null"
    ) {
      this.tokens.push({ kind: "output", target });
    }
    return true;
  }

  #readHeredocBodies(): void {
    for (const heredoc of this.#pendingHeredocs) {
      const lines: string[] = [];
      let closed = false;
      while (this.#index < this.source.length) {
        const end = this.source.indexOf("\n", this.#index);
        const lineEnd = end === -1 ? this.source.length : end;
        const line = this.source.slice(this.#index, lineEnd);
        this.#index = end === -1 ? this.source.length : end + 1;
        if ((heredoc.stripTabs ? line.replace(/^\t+/, "") : line) === heredoc.delimiter) {
          closed = true;
          break;
        }
        lines.push(line);
      }
      heredoc.body = lines.join("\n");
      if (!closed) this.complete = false;
    }
    this.#pendingHeredocs = [];
  }

  #readWord(): ShellWord {
    const word: ShellWord = { text: "", substitutions: [] };
    while (this.#index < this.source.length) {
      const character = this.source[this.#index] ?? "";
      if (wordBreaks.has(character)) break;
      if (character === "\\") {
        const next = this.source[this.#index + 1];
        if (next === undefined) this.complete = false;
        if (next !== "\n") word.text += next ?? "";
        this.#index += 2;
      } else if (character === "'") {
        const end = this.source.indexOf("'", this.#index + 1);
        if (end === -1) this.complete = false;
        const close = end === -1 ? this.source.length : end;
        word.text += this.source.slice(this.#index + 1, close);
        this.#index = close + 1;
      } else if (character === '"') {
        this.#readDoubleQuoted(word);
      } else if (character === "$" || character === "`") {
        this.#readSubstitutionOrDollar(word);
      } else {
        word.text += character;
        this.#index += 1;
      }
    }
    return word;
  }

  #readDoubleQuoted(word: ShellWord): void {
    this.#index += 1;
    while (this.#index < this.source.length) {
      const character = this.source[this.#index] ?? "";
      if (character === '"') {
        this.#index += 1;
        return;
      }
      if (character === "\\" && doubleQuoteEscapes.has(this.source[this.#index + 1] ?? "")) {
        const next = this.source[this.#index + 1] ?? "";
        if (next !== "\n") word.text += next;
        this.#index += 2;
      } else if (character === "$" || character === "`") {
        this.#readSubstitutionOrDollar(word);
      } else {
        word.text += character;
        this.#index += 1;
      }
    }
    this.complete = false;
  }

  #readSubstitutionOrDollar(word: ShellWord): void {
    const start = this.#index;
    if (this.source[start] === "`") {
      const end = this.source.indexOf("`", start + 1);
      if (end === -1) this.complete = false;
      const close = end === -1 ? this.source.length : end;
      word.substitutions.push(this.source.slice(start + 1, close));
      word.text += this.source.slice(start, close + 1);
      this.#index = close + 1;
      return;
    }
    if (this.source[start + 1] !== "(") {
      word.text += "$";
      this.#index += 1;
      return;
    }
    const close = this.#closingParenthesis(start + 2);
    const body = this.source.slice(start + 2, close);
    if (!body.startsWith("(")) word.substitutions.push(body);
    word.text += this.source.slice(start, close + 1);
    this.#index = close + 1;
  }

  #closingParenthesis(from: number): number {
    let depth = 1;
    let index = from;
    while (index < this.source.length) {
      const character = this.source[index];
      if (character === "\\") {
        index += 2;
        continue;
      }
      if (character === "'" || character === '"') {
        const end = this.source.indexOf(character, index + 1);
        if (end === -1) break;
        index = end + 1;
        continue;
      }
      if (character === "(") depth += 1;
      if (character === ")") depth -= 1;
      if (depth === 0) return index;
      index += 1;
    }
    this.complete = false;
    return this.source.length;
  }
}

function emptyCommand(piped: boolean): ShellCommand {
  return { words: [], outputs: [], heredoc: null, piped };
}

export function parseShell(source: string): ShellScript {
  const lexer = new Lexer(source);
  lexer.run();
  const commands: ShellCommand[] = [];
  let current = emptyCommand(false);
  const finish = (piped: boolean) => {
    if (current.words.length > 0) commands.push(current);
    current = emptyCommand(piped);
  };
  for (const [index, token] of lexer.tokens.entries()) {
    if (token.kind === "word") {
      current.words.push(token.word);
    } else if (token.kind === "output") {
      current.outputs.push(token.target);
    } else if (token.kind === "heredoc") {
      current.heredoc = token.heredoc.body;
    } else if (token.operator === "(" && current.words.length === 1) {
      const next = lexer.tokens[index + 1];
      if (next?.kind === "operator" && next.operator === ")") current.words = [];
      finish(false);
    } else {
      finish(token.operator === "|" || token.operator === "|&");
    }
  }
  finish(false);
  return { commands, complete: lexer.complete };
}
