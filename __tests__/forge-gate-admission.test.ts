/**
 * What the fork's gate must not lose.
 *
 * A PR labelled `queue:not-admitted` runs none of its own code: every job of the
 * fork's gate fails at an Admission step before it checks the PR out.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const GATE = path.resolve(__dirname, '..', '.forgejo', 'workflows', 'gate.yml');
const GATE_SH = path.resolve(__dirname, '..', '.forgejo', 'gate.sh');

describe('.forgejo/workflows/gate.yml', () => {
  it('starts every job with the Admission step', () => {
    const jobs = fs.readFileSync(GATE, 'utf-8').split(/^jobs:\n/m)[1]!.split(/^  (?=[\w-]+:\n)/m).slice(1);
    expect(jobs.length).toBeGreaterThan(1);
    for (const job of jobs) {
      const first = job.split(/^    steps:\n/m)[1]!.split(/^      - /m)[1]!;
      expect(first, job.split(':')[0]).toMatch(/^name: Admission/);
      expect(first).toContain("contains(github.event.pull_request.labels.*.name, 'queue:not-admitted')");
      expect(first).toMatch(/^\s+exit 1$/m);
    }
  });

  it('selects no test by name: vitest passes a run in which the name matches none (#44)', () => {
    const runs = [GATE, GATE_SH]
      .flatMap(file => fs.readFileSync(file, 'utf-8').split('\n'))
      .filter(line => !/^\s*#/.test(line) && /\bvitest run\b/.test(line));
    expect(runs.length).toBeGreaterThan(2);
    for (const run of runs) expect(run).not.toMatch(/\s(-t|--testNamePattern)/);
  });
});
