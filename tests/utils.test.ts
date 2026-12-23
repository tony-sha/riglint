import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  escapeHtml,
  escapeJsonForScript,
  escapeXml,
  estimateTokens,
  parseFrontmatter,
  parseTomlMcpServers,
  scanMarkdown,
  sha256Base64,
  sha256Bytes,
  sha256Hex,
  shortHash,
  stripBlockquotes,
  stripControlChars,
  stripHtmlComments,
} from '../src/utils/index.js';

describe('hash.ts (pure-JS FIPS 180-4 SHA-256)', () => {
  const cases = [
    '',
    'abc',
    'The quick brown fox jumps over the lazy dog',
    '你好世界 🚀 café résumé',
    'a'.repeat(55),
    'a'.repeat(56),
    'a'.repeat(64),
    'a'.repeat(128),
    'riglint-multiblock-'.repeat(400),
  ];

  it.each(cases)('matches node:crypto for %j', (input) => {
    const expectedHex = createHash('sha256').update(input, 'utf8').digest('hex');
    const expectedB64 = createHash('sha256').update(input, 'utf8').digest('base64');

    expect(sha256Hex(input)).toBe(expectedHex);
    expect(sha256Base64(input)).toBe(expectedB64);
    expect(sha256Base64(input).endsWith('=')).toBe(true); // 32 bytes -> 44 chars ending with '='
    expect(shortHash(input)).toBe(expectedHex.slice(0, 12));
  });

  it('matches node:crypto for raw binary Uint8Array inputs', () => {
    const bytes = new Uint8Array(256);
    for (let i = 0; i < 256; i++) bytes[i] = (i * 37) & 0xff;
    const expected = createHash('sha256').update(bytes).digest();

    expect(Buffer.from(sha256Bytes(bytes)).equals(expected)).toBe(true);
    expect(sha256Hex(bytes)).toBe(expected.toString('hex'));
    expect(sha256Base64(bytes)).toBe(expected.toString('base64'));
  });
});

describe('escape.ts', () => {
  it('escapes XML and HTML special characters', () => {
    expect(escapeXml('<tag a="1" b=\'2\'>&')).toBe('&lt;tag a=&quot;1&quot; b=&apos;2&apos;&gt;&amp;');
    expect(escapeHtml('<script>"\'&')).toBe('&lt;script&gt;&quot;&#39;&amp;');
  });

  it('escapes JSON safely for inline script blocks', () => {
    const serialized = escapeJsonForScript({
      x: '</script><img src=x>&\u2028\u2029',
    });
    expect(serialized).not.toContain('</script>');
    expect(serialized).not.toContain('<');
    expect(serialized).not.toContain('>');
    expect(serialized).not.toContain('&');
    expect(serialized).toContain('\\u003c/script\\u003e');
    expect(serialized).toContain('\\u2028');
    expect(serialized).toContain('\\u2029');
    expect(JSON.parse(serialized)).toEqual({ x: '</script><img src=x>&\u2028\u2029' });
  });

  it('strips ANSI CSI, OSC, CR, C0 control chars, and DEL while keeping tab/LF', () => {
    const dirty = 'ok\x1b[31mRED\x1b[0m\x1b]8;;https://evil.test\x07link\x1b]0;title\x1b\\\r\n\t\x00\x08\x0b\x1f\x7fend';
    expect(stripControlChars(dirty)).toBe('okREDlink\n\tend');
  });
});

describe('tokens.ts', () => {
  it('returns 0 for empty strings and normalizes CRLF to LF', () => {
    expect(estimateTokens('')).toBe(0);
    expect(estimateTokens('a\r\nb\r\nc')).toBe(estimateTokens('a\nb\nc'));
  });

  it('is monotonic for EN, CJK, and code growth', () => {
    const enShort = 'Use vitest for tests.';
    const enLong = enShort + ' Run npm run typecheck before opening a pull request.';
    expect(estimateTokens(enLong)).toBeGreaterThan(estimateTokens(enShort));

    const zhShort = '运行单元测试';
    const zhLong = zhShort + '，确保代码质量和类型检查全部通过。';
    expect(estimateTokens(zhShort)).toBeGreaterThanOrEqual(8);
    expect(estimateTokens(zhLong)).toBeGreaterThan(estimateTokens(zhShort));

    const codeShort = 'function fooBarBaz(x: number) { return x + 1; }';
    const codeLong = codeShort + '\n  const resultValue = fooBarBaz(123456789);';
    expect(estimateTokens(codeLong)).toBeGreaterThan(estimateTokens(codeShort));
  });

  it('splits camelCase identifiers and acronyms deterministically', () => {
    expect(estimateTokens('getHTTPServerResponse')).toBeGreaterThan(estimateTokens('get'));
    expect(estimateTokens('foo')).toBe(1);
    expect(estimateTokens('123456789')).toBe(3);
  });
});

describe('frontmatter.ts', () => {
  it('strips UTF-8 BOM, normalizes CRLF, and parses quoted colons, URLs, lists, and block scalars', () => {
    const raw =
      '\uFEFF---\r\n' +
      'name: my-skill\r\n' +
      'description: "Use when: deploying apps # not comment"\r\n' +
      "note: 'single: quoted ''value'''\r\n" +
      'homepage: https://example.com:8443/docs # trailing comment\r\n' +
      'enabled: true\r\n' +
      'priority: 3\r\n' +
      'tags: [alpha, "beta, gamma", \'delta\']\r\n' +
      'aliases:\r\n' +
      '  - one\r\n' +
      '  - two\r\n' +
      'folded: >-\r\n' +
      '  first line\r\n' +
      '  second line\r\n' +
      'literal: |-\r\n' +
      '  line A\r\n' +
      '  line B\r\n' +
      '---\r\n' +
      '# Heading\r\nBody line\r\n';

    const parsed = parseFrontmatter(raw);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.valid).toBe(true);
    expect(parsed.data).toEqual({
      name: 'my-skill',
      description: 'Use when: deploying apps # not comment',
      note: "single: quoted 'value'",
      homepage: 'https://example.com:8443/docs',
      enabled: true,
      priority: 3,
      tags: ['alpha', 'beta, gamma', 'delta'],
      aliases: ['one', 'two'],
      folded: 'first line second line',
      literal: 'line A\nline B',
    });
    expect(parsed.body).toBe('# Heading\nBody line\n');
    expect(parsed.bodyStartLine).toBe(19);
  });

  it('parses nested metadata mappings with scalars, arrays, colons, and quotes', () => {
    const raw = [
      '---',
      'name: demo-skill',
      'description: Demo skill with nested metadata',
      'metadata:',
      '  author: tony',
      '  version: 1',
      '  owner:',
      '    name: tony',
      '    team: platform',
      '  nested:',
      '    group:',
      '      value: 42',
      '      active: true',
      '      ratio: 0.5',
      '  question: "Use when: parsing: yaml # not a comment"',
      "  quoted: 'It''s a: test # literal'",
      '  escaped: "say \\"hi\\": # not comment"',
      '  tags: [alpha, "beta, gamma", delta]',
      '  aliases:',
      '    - one',
      '    - "two: colon"',
      '    - \'three # hash\'',
      '  notes:',
      '    - "Use when: deploying"',
      '    - nested: colon value',
      '  empty:',
      'version: 2',
      '---',
      '# Body',
    ].join('\n');

    const parsed = parseFrontmatter(raw);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.valid).toBe(true);
    expect(parsed.data).toEqual({
      name: 'demo-skill',
      description: 'Demo skill with nested metadata',
      metadata: {
        author: 'tony',
        version: 1,
        owner: { name: 'tony', team: 'platform' },
        nested: { group: { value: 42, active: true, ratio: 0.5 } },
        question: 'Use when: parsing: yaml # not a comment',
        quoted: "It's a: test # literal",
        escaped: 'say "hi": # not comment',
        tags: ['alpha', 'beta, gamma', 'delta'],
        aliases: ['one', 'two: colon', 'three # hash'],
        notes: ['Use when: deploying', { nested: 'colon value' }],
        empty: '',
      },
      version: 2,
    });
    expect(parsed.body).toBe('# Body');
  });

  it('parses mapping sequence items with nested maps, arrays, and scalars', () => {
    const raw = [
      '---',
      'name: seq-skill',
      'description: Sequence test',
      'metadata:',
      '  owners:',
      '    - name: tony',
      '      team: platform',
      '      roles:',
      '        - admin',
      '        - reviewer',
      '      profile:',
      '        location: remote',
      '        level: 3',
      '      summary: |',
      '        first line',
      '        second line',
      '    - name: ada',
      '      team: research',
      '    - name: grace',
      '      notes: |',
      '      team: ops',
      '  single:',
      '    - name: solo',
      '  bare:',
      '    -',
      '      name: nested',
      '      tags: [x, y]',
      '  mixed:',
      '    - alpha',
      '    - "beta: gamma"',
      '    - 42',
      '  flowItems:',
      '    - { name: bob, role: dev }',
      '---',
    ].join('\n');

    const parsed = parseFrontmatter(raw);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.valid).toBe(true);
    expect(parsed.data).toEqual({
      name: 'seq-skill',
      description: 'Sequence test',
      metadata: {
        owners: [
          {
            name: 'tony',
            team: 'platform',
            roles: ['admin', 'reviewer'],
            profile: { location: 'remote', level: 3 },
            summary: 'first line\nsecond line\n',
          },
          { name: 'ada', team: 'research' },
          { name: 'grace', notes: '', team: 'ops' },
        ],
        single: [{ name: 'solo' }],
        bare: [{ name: 'nested', tags: ['x', 'y'] }],
        mixed: ['alpha', 'beta: gamma', '42'],
        flowItems: [{ name: 'bob', role: 'dev' }],
      },
    });
  });

  it('stops empty nested block scalars at sibling keys and rejects invalid or tab indentation', () => {
    const emptyNested = parseFrontmatter(
      [
        '---',
        'name: block-skill',
        'description: Block test',
        'metadata:',
        '  notes: |',
        '  owner: tony',
        'version: 1',
        '---',
      ].join('\n'),
    );
    expect(emptyNested.hasFrontmatter).toBe(true);
    expect(emptyNested.valid).toBe(true);
    expect(emptyNested.data).toEqual({
      name: 'block-skill',
      description: 'Block test',
      metadata: { notes: '', owner: 'tony' },
      version: 1,
    });

    const nonEmptyNested = parseFrontmatter(
      [
        '---',
        'metadata:',
        '  notes: |',
        '    hello',
        '    world',
        '  owner: tony',
        '---',
      ].join('\n'),
    );
    expect(nonEmptyNested.valid).toBe(true);
    expect(nonEmptyNested.data).toEqual({
      metadata: { notes: 'hello\nworld\n', owner: 'tony' },
    });

    const commentsAndBlankLines = parseFrontmatter(
      [
        '---',
        'metadata:',
        '  # comment',
        '',
        '  owner: tony',
        '  team: platform',
        '---',
      ].join('\n'),
    );
    expect(commentsAndBlankLines.valid).toBe(true);
    expect(commentsAndBlankLines.data).toEqual({
      metadata: { owner: 'tony', team: 'platform' },
    });

    const invalidCases: Array<[string, string]> = [
      [
        'block scalar content under-indented relative to parent key',
        '---\nname: demo\nmetadata:\n  notes: |\n bad: value\n---\n',
      ],
      [
        'tab-indented block scalar content at top level',
        '---\nname: demo\nnotes: |\n\tbody\n---\n',
      ],
      [
        'tab-indented block scalar content inside metadata',
        '---\nname: demo\nmetadata:\n  notes: |\n  \tbad\n---\n',
      ],
      [
        'tab-indented comment at top level',
        '---\nname: demo\n\t# tab comment\n---\n',
      ],
      [
        'tab-indented comment inside nested mapping',
        '---\nname: demo\nmetadata:\n  \t# tab comment\n  owner: tony\n---\n',
      ],
    ];
    for (const [label, raw] of invalidCases) {
      const parsed = parseFrontmatter(raw);
      expect(parsed.hasFrontmatter, label).toBe(true);
      expect(parsed.valid, label).toBe(false);
    }
  });

  it('parses simple flow mappings and fails closed on malformed flow syntax', () => {
    const parsed = parseFrontmatter(
      [
        '---',
        'metadata: { owner: tony, team: platform }',
        'empty: { }',
        'quoted: { "owner: name": "tony: lead", note: \'a, b # c\', enabled: true, count: 3 }',
        'nested: { owner: { name: tony }, tags: [a, b] }',
        'listOfMaps: { items: [{ name: tony }, { name: ada }] }',
        'trailing: { a: 1, }',
        '---',
      ].join('\n'),
    );
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.valid).toBe(true);
    expect(parsed.data).toEqual({
      metadata: { owner: 'tony', team: 'platform' },
      empty: {},
      quoted: {
        'owner: name': 'tony: lead',
        note: 'a, b # c',
        enabled: true,
        count: 3,
      },
      nested: { owner: { name: 'tony' }, tags: ['a', 'b'] },
      listOfMaps: { items: [{ name: 'tony' }, { name: 'ada' }] },
      trailing: { a: 1 },
    });

    const malformedCases: Array<[string, string]> = [
      ['unclosed flow mapping', '---\nmetadata: { owner: tony\n---\n'],
      ['missing colon in flow mapping', '---\nmetadata: { owner tony }\n---\n'],
      ['unclosed quote in flow mapping', '---\nmetadata: { owner: "unclosed }\n---\n'],
      ['trailing tokens after flow mapping', '---\nmetadata: { owner: tony } trailing\n---\n'],
      ['empty middle entry in flow mapping', '---\nmetadata: { owner: tony, , team: platform }\n---\n'],
      ['stray closing brace in flow mapping', '---\nmetadata: { owner: tony }}\n---\n'],
      ['unclosed nested flow mapping', '---\nmetadata: { owner: { name: tony }\n---\n'],
      ['unquoted colon-space in flow scalar', '---\nmetadata: { owner: tony: lead }\n---\n'],
      ['extra quoted value in flow mapping', '---\nmetadata: { owner: "tony" "lead" }\n---\n'],
      ['malformed nested flow sequence mapping', '---\nmetadata: { items: [{ name: tony ] }\n---\n'],
    ];
    for (const [label, raw] of malformedCases) {
      const result = parseFrontmatter(raw);
      expect(result.hasFrontmatter, label).toBe(true);
      expect(result.valid, label).toBe(false);
    }
  });

  it('treats __proto__ keys as safe own properties without prototype pollution', () => {
    const parsed = parseFrontmatter(
      [
        '---',
        '__proto__:',
        '  name: proto-skill',
        '  description: Spoofed fields via prototype.',
        'metadata:',
        '  __proto__:',
        '    name: nested-proto',
        '  owner: tony',
        '  flowProto: { __proto__: { polluted: true }, safe: yes }',
        '---',
      ].join('\n'),
    );
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.valid).toBe(true);
    expect(Object.getPrototypeOf(parsed.data)).toBe(Object.prototype);
    expect(parsed.data.name).toBeUndefined();
    expect(parsed.data.description).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(parsed.data, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(parsed.data, '__proto__')).toMatchObject({
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const protoValue = parsed.data['__proto__'] as Record<string, unknown>;
    expect(protoValue).toEqual({
      name: 'proto-skill',
      description: 'Spoofed fields via prototype.',
    });
    expect(Object.getPrototypeOf(protoValue)).toBe(Object.prototype);

    const metadata = parsed.data.metadata as Record<string, unknown>;
    expect(Object.getPrototypeOf(metadata)).toBe(Object.prototype);
    expect(metadata.owner).toBe('tony');
    expect(metadata.name).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(metadata, '__proto__')).toBe(true);
    expect(metadata['__proto__']).toEqual({ name: 'nested-proto' });
    const flowProto = metadata.flowProto as Record<string, unknown>;
    expect(Object.getPrototypeOf(flowProto)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(flowProto, '__proto__')).toBe(true);
    expect(flowProto['__proto__']).toEqual({ polluted: true });
    expect(flowProto.safe).toBe('yes');
    expect(flowProto.polluted).toBeUndefined();

    expect(({} as Record<string, unknown>).name).toBeUndefined();
    const roundTrip = JSON.parse(JSON.stringify(parsed.data)) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(roundTrip, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(roundTrip, '__proto__')?.value).toEqual({
      name: 'proto-skill',
      description: 'Spoofed fields via prototype.',
    });
  });

  it('preserves adjacent top-level fields and empty metadata semantics', () => {
    const raw = [
      '---',
      'name: demo-skill',
      'metadata:',
      'description: Demo skill',
      'other:',
      '---',
      'Body',
    ].join('\n');

    const parsed = parseFrontmatter(raw);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.valid).toBe(true);
    expect(parsed.data).toEqual({
      name: 'demo-skill',
      metadata: '',
      description: 'Demo skill',
      other: '',
    });

    const trailingEmpty = parseFrontmatter('---\nname: demo\nmetadata:\n---\nBody');
    expect(trailingEmpty.valid).toBe(true);
    expect(trailingEmpty.data).toEqual({ name: 'demo', metadata: '' });

    const inlineEmpty = parseFrontmatter('---\nname: demo\nmetadata: {}\n---\nBody');
    expect(inlineEmpty.valid).toBe(true);
    expect(inlineEmpty.data).toEqual({ name: 'demo', metadata: {} });
  });

  it('still rejects malformed nested YAML frontmatter', () => {
    const cases: Array<[string, string]> = [
      [
        'unclosed quote in nested value',
        '---\nname: demo\nmetadata:\n  owner:\n    name: "unclosed\n---\n',
      ],
      [
        'missing colon in nested mapping',
        '---\nname: demo\nmetadata:\n  owner:\n    name: tony\n  this is not yaml\n---\n',
      ],
      [
        'over-indented nested sibling',
        '---\nname: demo\nmetadata:\n  owner:\n    name: tony\n   team: platform\n---\n',
      ],
      [
        'malformed nested inline list',
        '---\nname: demo\nmetadata:\n  tags: [alpha, "unclosed]\n---\n',
      ],
      [
        'tab indentation inside nested mapping',
        '---\nname: demo\nmetadata:\n\towner: tony\n---\n',
      ],
      [
        'malformed mapping sequence continuation',
        '---\nname: demo\nmetadata:\n  owners:\n    - name: tony\n        team: platform\n---\n',
      ],
      [
        'missing colon in mapping sequence continuation',
        '---\nname: demo\nmetadata:\n  owners:\n    - name: tony\n      not yaml\n---\n',
      ],
      [
        'unclosed quote in mapping sequence item',
        '---\nname: demo\nmetadata:\n  owners:\n    - name: "unclosed\n      team: platform\n---\n',
      ],
      [
        'over-indented scalar sequence continuation',
        '---\nname: demo\nmetadata:\n  owners:\n    - alpha\n      - beta\n---\n',
      ],
      [
        'extra content after quoted scalar',
        '---\nname: "a" "b"\n---\n',
      ],
      [
        'malformed quoted mapping key',
        '---\n"a" "b": c\n---\n',
      ],
    ];

    for (const [label, raw] of cases) {
      const parsed = parseFrontmatter(raw);
      expect(parsed.hasFrontmatter, label).toBe(true);
      expect(parsed.valid, label).toBe(false);
    }
  });

  it('handles missing frontmatter and reports unclosed/invalid frontmatter', () => {
    const noFm = parseFrontmatter('# Hello\nWorld');
    expect(noFm.hasFrontmatter).toBe(false);
    expect(noFm.valid).toBe(true);
    expect(noFm.body).toBe('# Hello\nWorld');

    const unclosed = parseFrontmatter('---\nname: oops\n');
    expect(unclosed.hasFrontmatter).toBe(true);
    expect(unclosed.valid).toBe(false);

    const badQuote = parseFrontmatter('---\nname: "unclosed\n---\nBody');
    expect(badQuote.hasFrontmatter).toBe(true);
    expect(badQuote.valid).toBe(false);
  });

  it('folds multi-line plain scalar continuations into description/name (RL-SKL-01 precision)', () => {
    // Empty value on the key line, deeper-indented prose continuation.
    const emptyKey = parseFrontmatter(
      [
        '---',
        'name: ci-reviewer',
        'description:',
        '  Reviews CI configuration and flags risky',
        '  pipeline changes before merge.',
        '  Use for every pull request.',
        '---',
        '# Body',
      ].join('\n'),
    );
    expect(emptyKey.valid).toBe(true);
    expect(emptyKey.data.description).toBe(
      'Reviews CI configuration and flags risky pipeline changes before merge. Use for every pull request.',
    );
    expect(emptyKey.data.name).toBe('ci-reviewer');

    // Inline text plus indented continuations.
    const inline = parseFrontmatter(
      [
        '---',
        'description: Runs the test suite',
        '  across all packages and reports failures.',
        '---',
      ].join('\n'),
    );
    expect(inline.valid).toBe(true);
    expect(inline.data.description).toBe(
      'Runs the test suite across all packages and reports failures.',
    );

    // A blank line folds to a newline; two blank lines yield two newlines.
    const blankOne = parseFrontmatter(
      '---\ndescription:\n  line one\n\n  line three\n---\n',
    );
    expect(blankOne.valid).toBe(true);
    expect(blankOne.data.description).toBe('line one\nline three');

    const blankTwo = parseFrontmatter(
      '---\ndescription:\n  line one\n\n\n  line four\n---\n',
    );
    expect(blankTwo.valid).toBe(true);
    expect(blankTwo.data.description).toBe('line one\n\nline four');

    // A blank line between inline text and its continuation inserts a newline.
    const inlineBlank = parseFrontmatter(
      '---\ndescription: Inline first\n\n  continuation after blank\n---\n',
    );
    expect(inlineBlank.valid).toBe(true);
    expect(inlineBlank.data.description).toBe('Inline first\ncontinuation after blank');

    // A same-indent sibling key terminates the continuation.
    const sibling = parseFrontmatter(
      '---\ndescription:\n  cont one\nname: demo\n---\n',
    );
    expect(sibling.valid).toBe(true);
    expect(sibling.data.description).toBe('cont one');
    expect(sibling.data.name).toBe('demo');

    // URLs containing a colon without a following space are plain text.
    const url = parseFrontmatter(
      '---\ndescription: see http://example.com/a\n  and more\n---\n',
    );
    expect(url.valid).toBe(true);
    expect(url.data.description).toBe('see http://example.com/a and more');

    // Folded description still participates as a normal string field.
    expect(typeof emptyKey.data.description).toBe('string');
    expect((emptyKey.data.description as string).length).toBeGreaterThan(0);
  });

  it('keeps genuinely invalid continuation YAML invalid (RL-SKL-01 precision)', () => {
    // A mapping colon inside a plain-scalar continuation is a syntax error.
    const colonInContinuation = parseFrontmatter(
      '---\ndescription:\n  plain first line\n  bad: colon line\n---\n',
    );
    expect(colonInContinuation.valid).toBe(false);

    // Inline text followed by a deeper mapping entry is also illegal.
    const inlineColon = parseFrontmatter(
      '---\ndescription: inline start\n  bad: colon line\n---\n',
    );
    expect(inlineColon.valid).toBe(false);

    // Tab-indented continuation remains illegal indentation.
    const tabContinuation = parseFrontmatter(
      '---\ndescription:\n\tline one\n\tline two\n---\n',
    );
    expect(tabContinuation.valid).toBe(false);

    // Unclosed quote still invalid even with continuation lines.
    const unclosedQuote = parseFrontmatter(
      '---\ndescription: "unclosed\n  continuation\n---\n',
    );
    expect(unclosedQuote.valid).toBe(false);
  });
});

describe('markdown.ts', () => {
  it('scans headings, non-fenced links, inline code, code blocks, paragraphs, and strips comments/blockquotes', () => {
    const md = [
      '# Title',
      '',
      'Read [Guide](docs/guide.md) and ignore `[fake](missing.md)` and ![img](a.png).',
      '',
      '> Always use yarn in quoted examples.',
      '',
      '<!-- secret comment with [hidden](nope.md) -->',
      '<!-- multi',
      'line comment -->',
      '```bash',
      'npm run test',
      '[fenced](not-a-link.md)',
      '```',
      '',
      '~~~typescript',
      'const x = 1;',
      '~~~',
      '',
      'Final paragraph line 1',
      'Final paragraph line 2',
    ].join('\n');

    const scanned = scanMarkdown(md);
    expect(scanned.headings).toEqual([{ level: 1, text: 'Title', line: 1 }]);
    expect(scanned.links).toEqual([
      { text: 'Guide', target: 'docs/guide.md', line: 3, isImage: false },
      { text: 'img', target: 'a.png', line: 3, isImage: true },
    ]);
    expect(scanned.inlineCode).toEqual([{ code: '[fake](missing.md)', line: 3 }]);
    expect(scanned.codeBlocks).toEqual([
      {
        lang: 'bash',
        content: 'npm run test\n[fenced](not-a-link.md)',
        startLine: 10,
        endLine: 13,
        isShell: true,
      },
      {
        lang: 'typescript',
        content: 'const x = 1;',
        startLine: 15,
        endLine: 17,
        isShell: false,
      },
    ]);
    expect(scanned.paragraphs.map((p) => p.text)).toContain('Final paragraph line 1\nFinal paragraph line 2');
    expect(scanned.policyText).not.toContain('Always use yarn');
    expect(scanned.policyText).not.toContain('secret comment');
    expect(scanned.policyText).not.toContain('npm run test');

    expect(stripHtmlComments('a<!-- hi -->b')).toBe('ab');
    expect(stripBlockquotes('keep\n> drop\nkeep2')).toBe('keep\n\nkeep2');
  });
});

describe('toml-mcp.ts', () => {
  it('extracts allowlisted [mcp_servers.*] entries and discards secret subtables & inline tables', () => {
    const toml = [
      '[model]',
      'default = "gpt-5"',
      '',
      '[projects."/Users/alice/secret"]',
      'trust_level = "trusted"',
      '',
      '[mcp_servers.github]',
      'command = "/usr/local/bin/npx" # inline comment',
      'args = [',
      '  "-y", # pkg flag',
      '  "@modelcontextprotocol/server-github",',
      '  "--token=ghp_1234567890abcdefghijklmnop",',
      ']',
      'env = { GITHUB_TOKEN = "ghp_secretvalue1234567890" }',
      '',
      '[mcp_servers.github.env]',
      'API_KEY = "sk-ant-SUPERSECRET1234567890"',
      '',
      '[mcp_servers.github.http_headers]',
      'Authorization = "Bearer supersecrettoken123456"',
      '',
      '[mcp_servers.github.env_http_headers]',
      'X-Api-Key = "MY_KEY"',
      '',
      '[mcp_servers.github.oauth]',
      'client_secret = "oauth_secret_123456789"',
      '',
      '[mcp_servers."my.remote"]',
      'url = "https://user:pass@mcp.example.com:8443/sse?token=secret123#frag"',
      'enabled = false',
      '',
      "[mcp_servers.'slack-bot']",
      'url = """https://hooks.slack.com/services/T12345/B67890/abcdefghijk"""',
      'transport = "http"',
    ].join('\n');

    const result = parseTomlMcpServers(toml);
    expect(result.warnings).toEqual([]);
    expect(result.entries).toHaveLength(3);

    // Sorted by code-unit name
    expect(result.entries.map((e) => e.name)).toEqual(['github', 'my.remote', 'slack-bot']);

    const github = result.entries[0];
    expect(github.transport).toBe('stdio');
    expect(github.enabled).toBe(true);
    expect(github.commandDisplay).toBe('npx');
    expect(github.argsCount).toBe(3);
    expect(github.urlOriginPath).toBeNull();
    expect(github.configHash).toMatch(/^[a-f0-9]{64}$/);

    const remote = result.entries[1];
    expect(remote.transport).toBe('sse');
    expect(remote.enabled).toBe(false);
    expect(remote.urlOriginPath).toBe('https://mcp.example.com:8443/sse');

    const slack = result.entries[2];
    expect(slack.transport).toBe('http');
    expect(slack.urlOriginPath).toBe('https://hooks.slack.com/services/***');

    // Ensure ZERO raw secrets appear anywhere in serialized output
    const dumped = JSON.stringify(result);
    expect(dumped).not.toContain('ghp_');
    expect(dumped).not.toContain('sk-ant-');
    expect(dumped).not.toContain('supersecrettoken');
    expect(dumped).not.toContain('oauth_secret');
    expect(dumped).not.toContain('user:pass');
    expect(dumped).not.toContain('secret123');
    expect(dumped).not.toContain('abcdefghijk');
    expect(dumped).not.toContain('alice');
    expect(dumped).not.toContain('github.env');
    expect(dumped).not.toContain('github.oauth');
  });

  it('produces identical configHash only when normalized cmd/args/urlOriginPath match', () => {
    const a = parseTomlMcpServers('[mcp_servers.x]\ncommand = "npx"\nargs = ["-y", "a"]\n').entries[0];
    const b = parseTomlMcpServers('[mcp_servers.x]\ncommand = "npx"\nargs = ["-y", "b"]\n').entries[0];
    const a2 = parseTomlMcpServers('[mcp_servers.x]\ncommand = "npx"\nargs = ["-y", "a"]\n').entries[0];
    expect(a.configHash).toBe(a2.configHash);
    expect(a.configHash).not.toBe(b.configHash);
  });

  it('never echoes raw TOML content in warnings', () => {
    const bad = '[mcp_servers.bad "SECRET_MARKER"\ncommand = "x"\n';
    const result = parseTomlMcpServers(bad);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(JSON.stringify(result.warnings)).not.toContain('SECRET_MARKER');
  });
});
