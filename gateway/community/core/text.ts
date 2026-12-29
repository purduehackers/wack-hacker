/** Takes a UTF-16 prefix without leaving an unmatched high surrogate. */
export function sliceText(value: string, length: number): string {
  let sliced = value.slice(0, length);
  const last = sliced.charCodeAt(sliced.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) sliced = sliced.slice(0, -1);
  return sliced;
}
