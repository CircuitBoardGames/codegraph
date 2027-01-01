/**
 * Every recursive walker of the native kernel begins with `stack_guard!()`
 * (codegraph-kernel/src/lib.rs, #1581): a walker without it overflows the
 * native stack on a deep enough file, which ends the whole indexer process.
 *
 * kernel-deep-nesting.test.ts and stack.rs pin that with deep files. This reads
 * the source instead, so it runs without a built kernel and also holds a walker
 * no file can drive deep under today's grammar, like C#'s `class_type_name`.
 * A cycle through other functions of the same file needs the guard in one of them. It is found by the names
 * they call, so not every one is: it misses a one-line `fn`, an array type in a signature, a call on a receiver
 * other than `self`, `f::<T>()`, and a function handed on beside another argument or as `Self::f`.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const SRC = path.resolve(__dirname, '..', 'codegraph-kernel', 'src');

interface Fn { name: string; guarded: boolean; calls: Set<string> }

/** The functions of a Rust source, the names each calls, and whether the guard comes first. */
function functions(source: string): Fn[] {
  const out: Fn[] = [];
  // A function ends at the first `}` indented like its `fn`. The next match starts inside it: a function can hold another.
  const fn = /^([ \t]*)(?:pub(?:\([^)]*\))? )?fn (\w+)[^;{]*\{\n([\s\S]*?)^\1\}/gm;
  for (let m; (m = fn.exec(source)); fn.lastIndex = m.index + m[0].indexOf('\n')) {
    const body = m[3]!.replace(/\/\/.*$/gm, '').replace(/"(?:\\.|[^"\\])*"/g, '""');
    // Called (`f(`, `self.f(`, `Self::f(`) or handed on (`is_none_or(f)`).
    const calls = [...body.matchAll(/(?:\b(?:self\.|Self::)|(?<![\w.:]))(\w+)\s*(?=\()|\((\w+)\)/g)].map((c) => (c[1] ?? c[2])!);
    out.push({ name: m[2]!, guarded: /^\s*stack_guard!\(\);/.test(body), calls: new Set(calls) });
  }
  return out;
}

/** The functions that reach themselves through functions without a guard. One name twice is one function. */
function unguardedCycles(fns: Fn[]): string[] {
  const calls = new Map<string, Set<string>>();
  for (const fn of fns) if (!fn.guarded) calls.set(fn.name, new Set([...(calls.get(fn.name) ?? []), ...fn.calls]));
  const reachesItself = (start: string): boolean => {
    const seen = new Set<string>();
    const todo = [...calls.get(start)!];
    for (let name; (name = todo.pop()); ) {
      if (name === start) return true;
      if (seen.has(name)) continue;
      seen.add(name);
      todo.push(...(calls.get(name) ?? []));
    }
    return false;
  };
  return [...calls.keys()].filter(reachesItself);
}

describe('native kernel recursion', () => {
  it('starts with the stack guard in every walker', () => {
    const files = (fs.readdirSync(SRC, { recursive: true }) as string[])
      .filter((f) => f.endsWith('.rs') && f !== 'stack.rs') // the guard itself
      .map((f) => ({ f, fns: functions(fs.readFileSync(path.join(SRC, f), 'utf-8')) }));
    const walkers = files.flatMap(({ f, fns }) => fns.filter((fn) => fn.calls.has(fn.name)).map((fn) => ({ ...fn, at: `${f}: ${fn.name}` })));
    expect(walkers.filter((fn) => !fn.guarded).map((fn) => fn.at)).toEqual([]);
    expect(walkers.length).toBeGreaterThan(60); // the scan still finds the walkers
    expect(files.flatMap(({ f, fns }) => unguardedCycles(fns).map((name) => `${f}: ${name}`))).toEqual([]);
  });

  it('sees a cycle through a second function, unless one of the two has the guard', () => {
    const pair = (guard: string): Fn[] => functions(`fn a() {\n    b();\n}\nfn b() {\n    ${guard}\n    self.a();\n}\nfn c() {\n    a();\n}\n`);
    expect(unguardedCycles(pair(''))).toEqual(['a', 'b']);
    expect(unguardedCycles(pair('stack_guard!();'))).toEqual([]);
  });

  it('sees a function handed to a call', () => {
    for (const call of ['self.each(walk)', 'each(walk)', 'x.is_none_or(walk)'])
      expect(unguardedCycles(functions(`fn walk(n: Node) {\n    ${call};\n}\n`)), call).toEqual(['walk']);
  });
});
