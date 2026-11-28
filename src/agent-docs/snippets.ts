import path from 'node:path';

import ts from 'typescript';

export interface CodeBlock {
  source: string;
  line: number;
  lang: string;
  code: string;
}

const CHECKED_LANGS = new Set(['typescript', 'ts', 'javascript', 'js']);
const AMBIENT: Readonly<Record<string, string>> = {
  browser: 'BrowserClaw',
  page: 'CrawlPage',
  page2: 'CrawlPage',
  tabId: 'string',
};

export function extractCodeBlocks(markdown: string, source = ''): CodeBlock[] {
  const blocks: CodeBlock[] = [];
  let open: { lang: string; line: number; body: string[] } | undefined;
  markdown.split('\n').forEach((line, index) => {
    if (open === undefined) {
      const fence = /^```(\w*)/.exec(line);
      if (fence !== null) open = { lang: fence[1], line: index + 2, body: [] };
      return;
    }
    if (line.startsWith('```')) {
      blocks.push({ source, line: open.line, lang: open.lang, code: open.body.join('\n') });
      open = undefined;
      return;
    }
    open.body.push(line);
  });
  return blocks;
}

function preamble(code: string): string {
  if (/^import /m.test(code)) return '';
  const declared = new Set<string>();
  for (const m of code.matchAll(/\b(?:const|let|var)\s+(\{[^}]*\}|\[[^\]]*\]|\w+)/g))
    for (const name of m[1].match(/\w+/g) ?? []) declared.add(name);
  const lines = Object.entries(AMBIENT)
    .filter(([name]) => !declared.has(name) && new RegExp(`\\b${name}\\b`).test(code))
    .map(([name, type]) => `declare const ${name}: ${type};`);
  return `import { BrowserClaw, type CrawlPage } from 'browserclaw';\n${lines.join('\n')}\n`;
}

export function typecheckBlocks(blocks: readonly CodeBlock[], root: string): { block: CodeBlock; errors: string[] }[] {
  const checked = blocks.filter((b) => CHECKED_LANGS.has(b.lang));
  const dir = path.join(root, '.agent-doc-snippets');
  const files = new Map(
    checked.map((block, i) => [
      path.join(dir, `block-${String(i)}.ts`),
      `${preamble(block.code)}${block.code}\nexport {};\n`,
    ]),
  );
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
    types: ['node'],
    typeRoots: [path.join(root, 'node_modules/@types')],
    strict: false,
    noEmit: true,
    skipLibCheck: true,
    paths: { browserclaw: [path.join(root, 'src/index.ts')] },
  };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, ...rest) => {
    const text = files.get(fileName);
    return text === undefined
      ? getSourceFile(fileName, languageVersion, ...rest)
      : ts.createSourceFile(fileName, text, languageVersion, true);
  };
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (fileName) => files.has(fileName) || fileExists(fileName);
  const readFile = host.readFile.bind(host);
  host.readFile = (fileName) => files.get(fileName) ?? readFile(fileName);
  const program = ts.createProgram({ rootNames: [...files.keys()], options, host });
  const fileNames = [...files.keys()];
  return checked.map((block, i) => {
    const sourceFile = program.getSourceFile(fileNames[i] ?? '');
    const errors = sourceFile === undefined ? ['missing source file'] : ts.getPreEmitDiagnostics(program, sourceFile);
    return {
      block,
      errors: errors.map((d) =>
        typeof d === 'string'
          ? d
          : `TS${String(d.code)} ${ts.flattenDiagnosticMessageText(d.messageText, '\n').split('\n')[0] ?? ''}`,
      ),
    };
  });
}
