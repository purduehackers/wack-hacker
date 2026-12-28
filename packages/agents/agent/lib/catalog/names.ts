/** Keep the same name in Eve discovery, approvals, execution and Discord prompts. */
export function qualifiedName(domain: string, name: string): string {
  return `${domain}__${name}`;
}

/** Qualify explicit references and distinctive operation names while preserving prose, paths and URLs. */
export function qualifyReferences(
  markdown: string,
  domain: string,
  tools: readonly string[],
  skills: readonly string[],
) {
  const operations = new Set(tools);
  const procedures = new Set(skills);
  return markdown.replaceAll(
    /https?:\/\/\S+|(?<![\w/:.-])[A-Za-z][\w-]*(?![\w/:-])/gu,
    (token: string, offset: number) => {
      const quoted = markdown[offset - 1] === "`" && markdown[offset + token.length] === "`";
      if (quoted && procedures.has(token)) return qualifiedName(domain, token);
      if (operations.has(token) && (quoted || token.includes("_")))
        return qualifiedName(domain, token);
      return token;
    },
  );
}
