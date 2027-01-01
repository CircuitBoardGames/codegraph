/**
 * The C function-pointer scan costs what the text's length does, on both sides
 * of the native/JS twin (src/resolution/c-fnptr-synthesizer.ts and
 * codegraph-kernel/src/cfnptr.rs).
 *
 * The scans were plain `/g` regexes, and byte machines copying them, that began
 * again at every position: one 1 MiB file of a single long word, a long
 * `a.a.a` chain or unclosed brackets kept the resolver busy for minutes. They
 * now skip the starts that can't match. The first suite pins that they skip
 * nothing else, against the old regexes kept verbatim as the oracle; the second
 * that the crafted shapes are quick.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  ARRAY_DISPATCH_RE,
  ARRAY_TABLE_RE,
  DISPATCH_RE,
  FIELD_ASSIGN_RE,
  INIT_RE,
  cFnPointerDispatchEdges,
  execInit,
  initOpener,
  typedefNames,
} from '../src/resolution/c-fnptr-synthesizer';
import type { ResolutionContext } from '../src/resolution/types';
import type { QueryBuilder } from '../src/db/queries';
import { getKernel } from '../src/extraction/kernel/loader';
import { defaultLogger, setLogger } from '../src/errors';

const scanNative = getKernel()?.cfnptrScanFiles;

// The native half is skipped without a kernel. Whoever names one must not pass by that skip.
it.runIf(process.env.CODEGRAPH_KERNEL_PATH)('loads the kernel that CODEGRAPH_KERNEL_PATH names', () => {
  expect(scanNative).toBeTypeOf('function');
});

const uniq = (xs: string[]): string[] => [...new Set(xs)];
const all = (re: RegExp, s: string, pick: (m: RegExpMatchArray) => string): string[] =>
  uniq([...s.matchAll(re)].map(pick));

const KEYWORDS = new Set([
  'void', 'int', 'char', 'short', 'long', 'unsigned', 'signed', 'float', 'double',
  'const', 'struct', 'union', 'enum', 'static', 'volatile', 'register', 'inline',
]);

/** What the old regexes collect. */
function oracle(s: string) {
  const type: string[] = [];
  for (const m of s.matchAll(/\btypedef\b([^;{}]*);/g)) {
    const guts = m[1]!;
    if (guts.includes('(*') || guts.includes('( *')) continue;
    const fm = guts.match(/\b(\w+)\s*\(/);
    if (fm && !KEYWORDS.has(fm[1]!)) type.push(fm[1]!);
  }
  return {
    fnPtrTypedefs: all(/\btypedef\b[^;{}]*?\(\s*(?:\w+\s+)*\*\s*(\w+)\s*\)\s*\(/g, s, (m) => m[1]!),
    fnTypeTypedefs: uniq(type),
    initTokens: all(
      /(?:^|[;{}])\s*(?:(?:static|const|extern|register|volatile)\s+)*(?:(?:struct|union)\s+)?(\w+)\s+(\w+)\s*(\[[^\]]*\])?\s*=\s*\{/g,
      s, (m) => m[1]!),
    arrayElems: all(
      /(?:^|[;{}])\s*(?:(?:static|const|extern|register|volatile)\s+)*(\w+)\s+(\*\s*)?(\w+)\s*\[[^\]]*\]\s*=\s*\{/g,
      s, (m) => (m[2] ? '*' : '') + m[1]!),
    dPairs: all(/(\w+)\s*(?:->|\.)\s*(\w+)\s*=\s*(\w+)\s*(?:->|\.)\s*(\w+)/g, s, (m) => m[2]! + '\0' + m[4]!),
    dispatchFields: all(/((?:\w+(?:\s*\[[^\][]*\])?\s*(?:->|\.)\s*)+)(\w+)\s*\)?\s*\(/g, s, (m) => m[2]!),
    arrayDispatchNames: all(/(?:\(\s*\*\s*)?\b(\w+)\s*\[[^\][]*\]\s*\)?\s*\(/g, s, (m) => m[1]!),
  };
}

/** What the scans collect now. */
function scanJs(s: string): ReturnType<typeof oracle> {
  const inits = (re: RegExp, pick: (m: RegExpExecArray) => string): string[] => {
    const out: string[] = [];
    const openerAt = initOpener(s);
    re.lastIndex = 0;
    for (let i = execInit(re, s, openerAt); i; i = execInit(re, s, openerAt)) out.push(pick(i.m));
    return uniq(out);
  };
  const names = typedefNames(s);
  return {
    fnPtrTypedefs: uniq(names.ptr),
    fnTypeTypedefs: uniq(names.type),
    initTokens: inits(INIT_RE, (m) => m[1]!),
    arrayElems: inits(ARRAY_TABLE_RE, (m) => (m[2] ? '*' : '') + m[1]!),
    dPairs: all(FIELD_ASSIGN_RE, s, (m) => m[2]! + '\0' + m[4]!),
    dispatchFields: all(DISPATCH_RE, s, (m) => m[2]!),
    arrayDispatchNames: all(ARRAY_DISPATCH_RE, s, (m) => m[1]!),
  };
}

describe('cFnPtr scans find what the regexes they replace found', () => {
  // Tiny deterministic LCG — no Math.random in tests that must reproduce.
  let seed = 0x5bn;
  const rand = (max: number): number => {
    seed = (seed * 6364136223846793005n + 1442695040888963407n) & 0xffffffffffffffffn;
    return Number((seed >> 16n) % BigInt(max));
  };
  // Weighted by repetition; the native sweep gates some scans on `{` and `=`,
  // so every case carries both, after a `;` that ends whatever came before.
  const ATOMS = [
    'a', 'b', 'f1', ' ', ' ', '  ', '\n', '.', '.', '->', '->', '(', '(', ')', ')', '[', '[', ']', ']',
    '{', '}', ';', ';', '=', '=', '= {', '*', ',', '\u00a0', 'typedef ', 'typedef ', 'static ', 'struct ',
    'a.b', 'a->b(', 'a[b]', '(*cb)(', 'T x[', 'T x = {', 'T *x[1] = {', 'a.b = ', 'b->f1',
  ];
  const cases: string[] = [];
  for (let c = 0; c < 20_000; c++) {
    let s = '';
    for (let k = 2 + rand(24); k > 0; k--) s += ATOMS[rand(ATOMS.length)]!;
    cases.push(s + ';{=');
  }

  it('in JS', () => {
    const hits = { fnPtrTypedefs: 0, fnTypeTypedefs: 0, initTokens: 0, arrayElems: 0, dPairs: 0, dispatchFields: 0, arrayDispatchNames: 0 };
    for (const s of cases) {
      const want = oracle(s);
      expect(scanJs(s), JSON.stringify(s)).toEqual(want);
      for (const k of Object.keys(hits) as (keyof typeof hits)[]) hits[k] += want[k].length;
    }
    // The random text must actually reach every scan, not vacuously agree.
    for (const [k, n] of Object.entries(hits)) expect(n, k).toBeGreaterThan(50);
  }, 120_000);

  it.runIf(scanNative)('in the native kernel', () => {
    const outs = scanNative!(cases.map((text) => ({ text, structs: [] })));
    cases.forEach((s, i) => {
      const out = outs[i]!;
      // The typedef lists may name one twice: the caller puts them in a Set.
      const got = { ...out, fnPtrTypedefs: uniq(out.fnPtrTypedefs), fnTypeTypedefs: uniq(out.fnTypeTypedefs) };
      expect(got, JSON.stringify(s)).toMatchObject(oracle(s));
    });
  }, 120_000);
});

describe('cFnPtr scans stay quick on crafted text', () => {
  afterEach(() => {
    delete process.env.CODEGRAPH_KERNEL_CFNPTR;
    setLogger(defaultLogger);
  });

  /** Runs the pass over one C file, JS or native sweep. */
  async function run(text: string, sweep: 'js' | 'native', structs: { startLine: number; endLine: number }[] = []): Promise<number> {
    if (sweep === 'js') process.env.CODEGRAPH_KERNEL_CFNPTR = '0';
    const nodes = structs.map((st, i) => ({ id: `s${i}`, name: `s${i}`, kind: 'struct', filePath: 'a.c', ...st }));
    const ctx = {
      getAllFiles: () => ['a.c'],
      readFile: () => text,
      fileExists: () => false,
      getNodesInFile: () => nodes,
      getNodesByKind: (kind: string) => nodes.filter((n) => n.kind === kind),
      getNodesByName: () => [],
    } as unknown as ResolutionContext;
    const t0 = performance.now();
    await cFnPointerDispatchEdges({} as QueryBuilder, ctx, async () => {});
    return performance.now() - t0;
  }

  const N = 200_000;
  const SHAPES: [string, string][] = [
    ['one long word', 'a'.repeat(N)],
    ['a dotted chain', 'a.'.repeat(N / 2)],
    ['an arrow chain', 'a->'.repeat(N / 4)],
    ['a gap after a field', 'a.b' + ' '.repeat(N) + ';'],
    ['a gap after a subscript', 'a[b]' + ' '.repeat(N) + ';'],
    ['assignments of a long word', 'x = {' + 'a'.repeat(N) + '};'],
    ['typedefs with no end', 'typedef '.repeat(N / 8)],
    ['open brackets', '{=' + ';a b['.repeat(N / 5)],
    ['open structs', 'struct a{'.repeat(N / 8)],
    ['structs and no union', 'struct a;'.repeat(N / 8)],
    ['a long field name', 'struct a{' + 'a'.repeat(N) + ';}v;'],
    ['comments and no newline', '/**/'.repeat(1024 * 256)],
    ['a gap in a field', 'struct a{a' + ' '.repeat(N) + '-;}v;'],
  ];
  // The type of a receiver is looked up in the function that dispatches on it, after the
  // sweep, and in JS on both sides. Each shape stands behind the declaration that matches.
  const BODIES: [string, string, number?][] = [
    ['one long word', 'a'.repeat(N / 5) + '; q->fn(1); q->r->fn(1);'], // the old regexes took minutes on more
    ['a gap', 'a' + ' '.repeat(N) + '; q->fn(1); q->r->fn(1);'],
    ['a gap before an arrow', 'q' + ' '.repeat(N / 2) + '->r->fn(1);'],
    ['many dispatches', 'q->fn(1);'.repeat(N / 20)],
    ['many propagations', 'q->fn = r->fn;'.repeat(N / 20)],
    ['many types of one name', Array.from({ length: N / 40 }, (_, i) => `T${i} q; q->fn(1);`).join('')],
    // The propagation and the dispatches each read the body from a string of their own.
    ['a propagation before many dispatches', 'q->fn = r->fn;' + 'q->fn(1);'.repeat(2 ** 20 / 9)],
    // `}` ends hand(): the functions behind it stand on its line, so each has its text.
    ['many functions on its line', 'q->fn = r->fn; q->fn(1);'.repeat(N / 40) + '}' + 'void g(){}'.repeat(N / 50) + '{', N / 50],
    ['macros with no end', '}\n' + '#define a(\n'.repeat(N / 5) + '{'],
    ['macros with one end that closes none', '}\n' + '#define a(\n'.repeat(N / 5) + ')x\n{'],
  ];
  for (const [name, shape, more = 0] of BODIES) {
    it(`looks a receiver up beside ${name}`, async () => {
      const text = [
        // Two owners of `fn`: with one, the edge comes without the lookup.
        'struct cmd { int (*fn)(int); }; struct other { int (*fn)(int); };',
        'int f1(int x) { return x; }',
        'struct cmd t[] = { { f1 } };',
        `void hand(struct cmd *p) { p->fn(1); ${shape} }`,
      ].join('\n');
      const at = (id: string, kind: string, line: number) => ({ id, name: id, kind, filePath: 'a.c', startLine: line, endLine: line });
      const nodes = [at('cmd', 'struct', 1), at('other', 'struct', 1), at('f1', 'function', 2), at('hand', 'function', 4),
        ...Array.from({ length: more }, (_, i) => at(`g${i}`, 'function', 4))];
      const ctx = {
        getAllFiles: () => ['a.c'],
        readFile: () => text,
        fileExists: () => false,
        getNodesInFile: () => nodes,
        getNodesByKind: (kind: string) => nodes.filter((n) => n.kind === kind),
        getNodesByName: (n: string) => nodes.filter((node) => node.name === n),
      } as unknown as ResolutionContext;
      const t0 = performance.now();
      const edges = await cFnPointerDispatchEdges({} as QueryBuilder, ctx, async () => {});
      expect(performance.now() - t0).toBeLessThan(5_000);
      expect(edges.map((e) => [e.source, e.target])).toEqual([['hand', 'f1'], ...Array.from({ length: more }, (_, i) => [`g${i}`, 'f1'])]);
    }, 600_000);
  }

  /** The edges of one C file, as `source>target`. A node stands on the line given, or on the lines. */
  async function edgesOf(lines: string[], nodes: [id: string, kind: string, line: number, end?: number][]): Promise<string[]> {
    const all = nodes.map(([id, kind, startLine, endLine = startLine]) => ({ id, name: id, kind, filePath: 'a.c', startLine, endLine }));
    const byName = new Map(all.map((n) => [n.name, n]));
    const ctx = {
      getAllFiles: () => ['a.c'],
      readFile: () => lines.join('\n'),
      fileExists: () => false,
      getNodesInFile: () => all,
      getNodesByKind: (kind: string) => all.filter((n) => n.kind === kind),
      getNodesByName: (n: string) => (byName.has(n) ? [byName.get(n)] : []),
    } as unknown as ResolutionContext;
    return (await cFnPointerDispatchEdges({} as QueryBuilder, ctx, async () => {})).map((e) => `${e.source}>${e.target}`);
  }
  const times = <T>(n: number, f: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => f(i));

  it('reads functions on one line that each dispatch through a table of their own', async () => {
    const n = 16_000;
    const t0 = performance.now();
    const edges = await edgesOf(
      ['typedef int (*T)(int);', 'int h(int x) { return x; }', times(n, (i) => `T a${i}[]={h};`).join(''), times(n, (i) => `void g${i}(){a${i}[1](1);}`).join('')],
      [['h', 'function', 2], ...times(n, (i): [string, string, number] => [`g${i}`, 'function', 4])]);
    expect(performance.now() - t0).toBeLessThan(5_000);
    expect(edges).toEqual(times(n, (i) => `g${i}>h`));
  }, 600_000);

  it('reads propagations once for functions that start on one line and end on two in turn', async () => {
    // Not in seconds: a pool machine took 5.1 s at 2,000 functions and 36 s at 8,000 (codegraph#45). The measure is one read of
    // the line's propagations, in the same process: a scan that goes through the line's sites again for each function took 2.1
    // to 5.8 of them a function (e7bbfdc8, 6a38f94), and this one 0.3 to 0.45.
    const n = 2_000;
    const line = `void p(struct a *q, struct b *r) { ${'q->f = r->g;'.repeat(5_000)}`;
    const lines = ['struct a { int (*f)(int); };', 'struct b { int (*g)(int); };', 'int h(int x) { return x; }', 'struct b v = { h };', line, '}', 'void d(struct a *q) { q->f(1); }'];
    const nodes = times(n, (i): [string, string, number, number] => [`p${i}`, 'function', 5, 5 + (i % 2)]);
    let t0 = performance.now();
    for (let i = 0; i < 200; i++) expect(all(FIELD_ASSIGN_RE, line, (m) => m[2]!)).toEqual(['f']);
    const read = (performance.now() - t0) / 200;
    t0 = performance.now();
    const edges = await edgesOf(lines, [['a', 'struct', 1], ['b', 'struct', 2], ['h', 'function', 3], ...nodes, ['d', 'function', 7]]);
    const reads = (performance.now() - t0) / n / read;
    expect(edges).toEqual(['d>h']);
    expect(reads).toBeLessThan(1);
  }, 600_000);

  // A function's text is its line, so both bodies: read once, the line carries the handler two slots further in each of
  // the three passes. That it comes to the eighth takes the second function's turn.
  it('propagates once for each function on a line', async () => {
    const K = 8;
    const params = times(K + 1, (i) => `struct s${i} *p${i}`).join(', ');
    const body = `(${params}) { ${times(K, (i) => `p${i}->f${i} = p${i + 1}->f${i + 1};`).join(' ')} }`;
    const lines = [...times(K + 1, (i) => `struct s${i} { int (*f${i})(int); };`), 'int h(int x) { return x; }', `struct s${K} v = { h };`,
      `void a${body} void b${body}`, 'void d(struct s0 *p0) { p0->f0(1); }'];
    const edges = await edgesOf(lines, [...times(K + 1, (i): [string, string, number] => [`s${i}`, 'struct', i + 1]),
      ['h', 'function', K + 2], ['a', 'function', K + 4], ['b', 'function', K + 4], ['d', 'function', K + 5]]);
    expect(edges).toEqual(['d>h']);
  });

  for (const sweep of ['js', 'native'] as const) {
    describe.runIf(sweep === 'js' || scanNative)(sweep, () => {
      for (const [name, text] of SHAPES) {
        it(name, async () => {
          expect(await run(text, sweep)).toBeLessThan(5_000);
        }, 600_000);
      }

      it('does not cut a register header with many structs to a line', async () => {
        const warned: unknown[] = [];
        setLogger({ ...defaultLogger, warn: (_message, context) => { warned.push(context); } });
        const line = `struct q{${`struct p{${'int r;'.repeat(170)}}v;`.repeat(40)}}w;\n`;
        const extents = Array.from({ length: 20 * 41 }, (_, i) => ({ startLine: Math.floor(i / 41) + 1, endLine: Math.floor(i / 41) + 1 }));
        await run(line.repeat(20), sweep, extents);
        expect(warned).toEqual([]);
      }, 600_000);

      it('cuts structs nested thousands deep, and says which file', async () => {
        const warned: unknown[] = [];
        setLogger({ ...defaultLogger, warn: (_message, context) => { warned.push(context); } });
        const nested = (depth: number): string => 'struct a{\n'.repeat(depth) + 'int x;' + '}v;\n'.repeat(depth);
        const extents = (depth: number) => Array.from({ length: depth }, (_, i) => ({ startLine: i + 1, endLine: 2 * depth - i }));
        await run(nested(100), sweep, extents(100));
        expect(warned).toEqual([]);
        expect(await run(nested(20_000), sweep, extents(20_000))).toBeLessThan(5_000);
        expect(warned).toEqual([{ file: 'a.c' }]);
      }, 600_000);
    });
  }
});
