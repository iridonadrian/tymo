/**
 * Makes a value safe to put in a single log line: ids and error messages can carry
 * user input (a save id from a request, a URL in a fetch error), and a line break in them
 * would let that input forge extra log entries.
 */
export function forLog(value: unknown, max = 500): string {
  const s = value instanceof Error ? value.message : String(value);
  return (
    s
      .replace(/\n/g, "")
      .replace(/\r/g, "")
      // eslint-disable-next-line no-control-regex -- stripping control characters is the point
      .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "")
      .slice(0, max)
  );
}
