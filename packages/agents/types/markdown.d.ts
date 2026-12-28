/** Bun and Rolldown expose Markdown imports as strings. */
declare module "*.md" {
  const text: string;
  export default text;
}
