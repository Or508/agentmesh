/** Arithmetic bug. Every proposal stays valid TypeScript and still fails the test. */
export function add(a: number, b: number): number {
  return a - b;
}
