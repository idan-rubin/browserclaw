import { readFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

import type { ApiElements, ApiEntry, ApiParam, ApiProperty, ApiReference } from './api-format.js';

const CLASSES = new Map([
  ['CrawlPage', 'page'],
  ['BrowserClaw', 'browser'],
]);

const collapse = (text: string): string => text.replace(/\s+/g, ' ').replace(/; \}/g, ' }').trim();
const stripUndefined = (text: string): string => text.replace(/ \| undefined\b/g, '').replace(/\bundefined \| /g, '');

export function generateApiReference(root: string): ApiReference {
  const version = (JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string }).version;
  const configPath = path.join(root, 'tsconfig.json');
  const config = ts.parseJsonConfigFileContent(
    ts.readConfigFile(configPath, (file) => ts.sys.readFile(file)).config,
    ts.sys,
    root,
  );
  const indexPath = path.join(root, 'src/index.ts');
  const program = ts.createProgram({ rootNames: [indexPath], options: config.options });
  const checker = program.getTypeChecker();
  const indexFile = program.getSourceFile(indexPath);
  const moduleSymbol = indexFile === undefined ? undefined : checker.getSymbolAtLocation(indexFile);
  if (moduleSymbol === undefined) throw new Error(`cannot read the exports of ${indexPath}`);
  const srcDir = path.join(root, 'src') + path.sep;

  const doc = (symbol: ts.Symbol): string => ts.displayPartsToString(symbol.getDocumentationComment(checker)).trim();
  const tags = (symbol: ts.Symbol): { name: string; text: string }[] =>
    symbol.getJsDocTags(checker).map((t) => ({ name: t.name, text: ts.displayPartsToString(t.text ?? []).trim() }));
  const typeText = (node: ts.TypeNode | undefined, fallback: () => ts.Type): string =>
    stripUndefined(
      collapse(node?.getText() ?? checker.typeToString(fallback(), undefined, ts.TypeFormatFlags.NoTruncation)),
    );

  const declaredUnderSrc = (type: ts.Type): boolean => {
    const symbol = type.aliasSymbol ?? type.getSymbol();
    if (symbol === undefined || symbol.getName() === '__type' || symbol.getName() === '__object') return false;
    return (symbol.declarations ?? []).some(
      (d) =>
        (ts.isInterfaceDeclaration(d) || ts.isTypeAliasDeclaration(d)) && d.getSourceFile().fileName.startsWith(srcDir),
    );
  };

  const objectProperties = (type: ts.Type): ts.Symbol[] | undefined => {
    const t = checker.getNonNullableType(type);
    const variants = t.isUnion() ? t.types : [t];
    if (
      variants.some(
        (variant) =>
          (variant.flags & ts.TypeFlags.Object) === 0 ||
          checker.isArrayType(variant) ||
          variant.getCallSignatures().length > 0,
      )
    )
      return undefined;
    const props = checker.getPropertiesOfType(t);
    return props.length === 0 ? undefined : props;
  };

  const describeProperties = (props: ts.Symbol[], expand: boolean, paramDocs: Map<string, string>): ApiProperty[] =>
    props.map((p) => {
      const decl = p.valueDeclaration ?? p.declarations?.[0];
      const propType = decl === undefined ? checker.getTypeOfSymbol(p) : checker.getTypeOfSymbolAtLocation(p, decl);
      const node =
        p.declarations?.length === 1 && decl !== undefined && ts.isPropertySignature(decl) ? decl.type : undefined;
      const out: ApiProperty = {
        name: p.getName(),
        type: typeText(node, () => checker.getNonNullableType(propType)),
        optional: (p.flags & ts.SymbolFlags.Optional) !== 0,
      };
      const deprecated = tags(p).find((t) => t.name === 'deprecated');
      const text = [doc(p) || paramDocs.get(p.getName()), deprecated && `Deprecated: ${deprecated.text}`]
        .filter((part) => part !== undefined && part !== '')
        .join(' ');
      if (text !== '') out.doc = collapse(text);
      const nonNull = checker.getNonNullableType(propType);
      const nested = expand && declaredUnderSrc(nonNull) ? objectProperties(nonNull) : undefined;
      if (nested !== undefined) out.properties = describeProperties(nested, false, new Map());
      return out;
    });

  const typeName = (node: ts.TypeNode | undefined): string | undefined => {
    if (node === undefined) return undefined;
    if (ts.isTypeReferenceNode(node)) return node.getText();
    if (ts.isArrayTypeNode(node) && ts.isTypeReferenceNode(node.elementType)) return node.elementType.getText();
    return undefined;
  };

  const describeElements = (param: ts.ParameterDeclaration, type: ts.Type): ApiElements | undefined => {
    const t = checker.getNonNullableType(type);
    if (!checker.isArrayType(t) || param.dotDotDotToken !== undefined) return undefined;
    const element = checker.getTypeArguments(t as ts.TypeReference)[0];
    const base: ApiElements = { param: param.name.getText() };
    const name = typeName(param.type);
    if (name !== undefined) base.typeName = name;
    if (element.isUnion()) {
      const variants = element.types.flatMap((variant) => {
        const kind = variant.getProperty('kind');
        const kindType = kind === undefined ? undefined : checker.getTypeOfSymbol(kind);
        const props = objectProperties(variant);
        if (kindType === undefined || props === undefined) return [];
        const kinds = kindType.isUnion() ? kindType.types : [kindType];
        return kinds.flatMap((k) =>
          k.isStringLiteral() ? [{ kind: k.value, properties: describeProperties(props, false, new Map()) }] : [],
        );
      });
      return variants.length === 0 ? undefined : { ...base, variants };
    }
    const props = objectProperties(element);
    return props === undefined ? undefined : { ...base, properties: describeProperties(props, false, new Map()) };
  };

  const entries: ApiEntry[] = [];
  for (const exported of checker.getExportsOfModule(moduleSymbol)) {
    const receiver = CLASSES.get(exported.getName());
    if (receiver === undefined) continue;
    const symbol = (exported.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(exported) : exported;
    const classDecl = symbol.declarations?.find(ts.isClassDeclaration);
    if (classDecl === undefined) continue;

    const groups = new Map<string, (ts.MethodDeclaration | ts.GetAccessorDeclaration)[]>();
    for (const member of classDecl.members) {
      if (!ts.isMethodDeclaration(member) && !ts.isGetAccessorDeclaration(member)) continue;
      if ((ts.getCombinedModifierFlags(member) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) !== 0)
        continue;
      if (!ts.isIdentifier(member.name)) continue;
      const isStatic = (ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Static) !== 0;
      const display = `${isStatic ? 'BrowserClaw' : receiver}.${member.name.text}`;
      groups.set(display, [...(groups.get(display) ?? []), member]);
    }

    for (const [display, members] of groups) {
      const overloads = members.filter((m) => ts.isMethodDeclaration(m) && m.body === undefined);
      const decls = overloads.length > 0 ? overloads : members;
      const first = decls[0];
      const memberSymbol = checker.getSymbolAtLocation(first.name);
      if (memberSymbol === undefined) continue;
      const memberTags = tags(memberSymbol);
      if (memberTags.some((t) => t.name === 'internal')) continue;
      const isStatic = display.startsWith('BrowserClaw.');

      const paramDoc = (name: string): string | undefined => {
        const tag = memberTags.find((t) => t.name === 'param' && new RegExp(`^${name}\\b(?!\\.)`).test(t.text));
        const text = tag?.text.replace(/^\S+\s*-?\s*/, '');
        return text === undefined || text === '' ? undefined : collapse(text);
      };
      const optionDocs = new Map<string, string>();
      for (const t of memberTags) {
        const m = /^\w+\.(\w+)\s*-?\s*([\s\S]*)$/.exec(t.text);
        if (t.name === 'param' && m !== null) optionDocs.set(m[1], collapse(m[2]));
      }

      const describeParams = (decl: ts.MethodDeclaration): ApiParam[] =>
        decl.parameters.map((pd) => {
          const out: ApiParam = {
            name: pd.name.getText(),
            type: typeText(pd.type, () => checker.getTypeAtLocation(pd)),
            optional: pd.questionToken !== undefined || pd.initializer !== undefined,
          };
          if (pd.dotDotDotToken !== undefined) out.rest = true;
          const text = paramDoc(out.name);
          if (text !== undefined) out.doc = text;
          return out;
        });

      const signatures: string[] = [];
      let params: ApiParam[] = [];
      const optionProps: ApiProperty[] = [];
      let optionsTypeName: string | undefined;
      const elements: ApiElements[] = [];
      for (const decl of decls) {
        if (ts.isGetAccessorDeclaration(decl)) {
          signatures.push(`${display}: ${typeText(decl.type, () => checker.getTypeAtLocation(decl))}`);
          continue;
        }
        const declParams = describeParams(decl);
        if (signatures.length === 0) params = declParams;
        const shown = declParams.map(
          (p) => `${p.rest === true ? '...' : ''}${p.name}${p.optional ? '?' : ''}: ${p.type}`,
        );
        const returns = typeText(decl.type, () => {
          const signature = checker.getSignatureFromDeclaration(decl);
          return signature === undefined ? checker.getAnyType() : checker.getReturnTypeOfSignature(signature);
        });
        signatures.push(`${display}(${shown.join(', ')}): ${returns}`);
        const last = decl.parameters.at(-1);
        if (last !== undefined && last.dotDotDotToken === undefined) {
          const props = objectProperties(checker.getTypeAtLocation(last));
          if (props !== undefined) {
            optionsTypeName ??= typeName(last.type);
            for (const p of describeProperties(props, true, optionDocs))
              if (!optionProps.some((o) => o.name === p.name)) optionProps.push(p);
          }
        }
        for (const pd of decl.parameters) {
          const described = describeElements(pd, checker.getTypeAtLocation(pd));
          if (described !== undefined && !elements.some((e) => e.param === described.param)) elements.push(described);
        }
      }

      const fullDoc = doc(memberSymbol);
      const [summary = '', ...rest] = fullDoc.split(/\n\s*\n/);
      const entry: ApiEntry = {
        name: display,
        kind: ts.isGetAccessorDeclaration(first) ? 'getter' : isStatic ? 'static' : 'method',
        signatures,
        summary: collapse(summary),
        params,
        examples: memberTags.filter((t) => t.name === 'example').map((t) => t.text),
      };
      const details = rest.map((paragraph) => paragraph.trim()).join('\n\n');
      if (details !== '') entry.details = details;
      if (optionProps.length > 0) {
        entry.options = { properties: optionProps };
        if (optionsTypeName !== undefined) entry.options.typeName = optionsTypeName;
      }
      if (elements.length > 0) entry.elements = elements;
      const deprecated = memberTags.find((t) => t.name === 'deprecated');
      if (deprecated !== undefined) entry.deprecated = deprecated.text;
      entries.push(entry);
    }
  }
  return { version, entries };
}
