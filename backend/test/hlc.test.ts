import { describe, expect, it } from 'vitest';
import { compareHlc, formatHlc, parseHlc } from '../src/hlc.js';

const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';

describe('HLC-Format', () => {
  it('schreibt und liest den Zeitstempel', () => {
    const s = formatHlc({ ms: 1_764_000_000_123, counter: 42, node: A });
    expect(s).toBe(`019ab697e87b-002a-${A}`);
    expect(parseHlc(s)).toEqual({ ms: 1_764_000_000_123, counter: 42, node: A });
    expect(() => parseHlc('019ab697e87b-002a')).toThrow();
  });

  it('ordnet nach Zeit, dann Zähler, dann Knoten', () => {
    const list = [
      formatHlc({ ms: 2000, counter: 0, node: A }),
      formatHlc({ ms: 999, counter: 65535, node: B }),
      formatHlc({ ms: 2000, counter: 1, node: A }),
      formatHlc({ ms: 2000, counter: 0, node: B }),
      formatHlc({ ms: 1_764_000_000_000, counter: 0, node: A }),
    ];
    const sorted = [...list].sort(compareHlc).map(parseHlc);
    expect(sorted.map((h) => [h.ms, h.counter, h.node.slice(-1)])).toEqual([
      [999, 65535, 'b'], [2000, 0, 'a'], [2000, 0, 'b'], [2000, 1, 'a'], [1_764_000_000_000, 0, 'a'],
    ]);
  });
});
