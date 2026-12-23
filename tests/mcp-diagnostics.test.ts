import { describe, expect, it } from 'vitest';
import {
  MAX_STDOUT_PREVIEW_CODE_POINTS,
  buildStdoutDiagnostics,
  classifyStderr,
  classifyStdout,
  sanitizeStdoutPreview,
} from '../src/adapters/mcp-diagnostics.js';
import { stripControlChars } from '../src/utils/escape.js';
import { redactText } from '../src/utils/redact.js';
import type { McpLaunchSpec } from '../src/types/adapters.js';

function spec(over: Partial<McpLaunchSpec> = {}): McpLaunchSpec {
  return {
    command: 'node',
    args: [],
    env: {},
    cwd: null,
    ...over,
  };
}

function preview(raw: string, launchSpec: McpLaunchSpec = spec()): string {
  return sanitizeStdoutPreview({
    raw,
    spec: launchSpec,
    projectDir: '/Users/project-owner/private-repo',
  }).preview ?? '';
}

describe('mcp diagnostics — classification', () => {
  it('classifies plain multilingual text, bracketed IPv6, and HTML as their own kinds', () => {
    expect(classifyStdout('这是纯中文诊断输出，不是 JSON。')).toBe('plain_text');
    expect(classifyStdout('你好世界')).toBe('plain_text');
    expect(classifyStdout('[::1]:3000')).toBe('plain_text');
    expect(classifyStdout('[2001:db8::1]:443 ready')).toBe('plain_text');
    expect(classifyStdout('<!DOCTYPE html><html></html>')).toBe('html');
    expect(classifyStdout('<html><body>x</body></html>')).toBe('html');
    expect(classifyStdout('{"ok":true}')).toBe('json_like');
    expect(classifyStdout('["a","b"]')).toBe('json_like');
    expect(classifyStdout(' \r\n\t ')).toBe('empty');
  });

  it('strips ANSI/C1/OSC before classifying stdout and stderr', () => {
    expect(classifyStdout('\x1b[31mError: failure\x1b[0m')).toBe('log');
    expect(classifyStdout('\x1b]0;SECRET_TITLE\x07\x1b[32mHello\x1b[0m')).toBe('plain_text');
    expect(classifyStdout('\uFEFF\u202E{"ok":true}\u202C')).toBe('json_like');
    expect(classifyStderr('\x1b[31mError: colored failure\x1b[0m\n')).toBe('error');
    expect(classifyStderr('\x1b[33mwarning: colored warning\x1b[0m\n')).toBe('warning');
    expect(classifyStderr('\x1b[36mUsage:\x1b[0m fixture --help\n')).toBe('usage');
    expect(classifyStderr('\x1b]0;title\x07\x1b[31mError\x1b[0m\n'))
      .toBe('error');
  });

  it('does not classify undecoded stdout bytes as JSON', () => {
    const out = buildStdoutDiagnostics({
      raw: null,
      bytes: 12,
      spec: spec(),
      projectDir: '/tmp/project',
    });
    expect(out.stdoutClassification).toBe('unknown');
    expect(out.stdoutNonJson).toBe(false);
    expect(out.stdoutBytes).toBe(12);
    expect(out.stdoutPreview).toBeUndefined();
  });
});

describe('mcp diagnostics — control characters and preview bounds', () => {
  it('removes OSC, 2-byte ESC, C1, bidi, format, and BOM controls before previewing', () => {
    const raw =
      '\uFEFF\x1b]0;TITLE_SECRET\x07\x1b(B\x1b7\x1b[31mHello\x1b[0m ' +
      '\u202Eevil\u202C \u2066iso\u2069 \x9b31mC1\x9b0m \x9dOSC_C1\x9c';
    expect(stripControlChars(raw)).toBe('Hello evil iso C1 ');
    const out = preview(raw);
    expect(out).toContain('Hello');
    expect(out).not.toContain('TITLE_SECRET');
    expect(out).toContain('evil');
    expect(out).toContain('iso');
    expect(out).not.toContain('\x1b');
    expect(out).not.toContain('\u202E');
    expect(out).not.toContain('\uFEFF');
    expect(out).not.toContain('\x9b');
  });

  it('bounds previews to at most 160 code points including the ellipsis', () => {
    const exact = 'a'.repeat(MAX_STDOUT_PREVIEW_CODE_POINTS);
    const exactPreview = sanitizeStdoutPreview({ raw: exact, spec: spec(), projectDir: '/tmp/p' });
    expect(exactPreview.truncated).toBe(false);
    expect(exactPreview.preview).toBe(exact);
    expect(Array.from(exactPreview.preview ?? '').length).toBe(160);

    const oneMore = 'a'.repeat(161);
    const morePreview = sanitizeStdoutPreview({ raw: oneMore, spec: spec(), projectDir: '/tmp/p' });
    expect(morePreview.truncated).toBe(true);
    expect(Array.from(morePreview.preview ?? '').length).toBe(160);
    expect(morePreview.preview?.endsWith('...')).toBe(true);

    const emoji = '😀'.repeat(170);
    const emojiPreview = sanitizeStdoutPreview({ raw: emoji, spec: spec(), projectDir: '/tmp/p' });
    expect(emojiPreview.truncated).toBe(true);
    expect(Array.from(emojiPreview.preview ?? '').length).toBe(160);
    expect(emojiPreview.preview?.endsWith('...')).toBe(true);
  });
});

describe('mcp diagnostics — metadata literal redaction and over-redaction guards', () => {
  it('redacts multi-space and multiline env values without normalizing first', () => {
    const value = 'alpha  beta\nline  two';
    const out = preview(`value=[${value}] end`, spec({ env: { CUSTOM_ENV: value } }));
    expect(out).not.toContain('alpha');
    expect(out).not.toContain('beta');
    expect(out).not.toContain('line  two');
    expect(out).toContain('[REDACTED_ENV]');
  });

  it('does not replace common/short/numeric env values or corrupt unrelated keys', () => {
    const launch = spec({
      env: {
        NODE_ENV: 'production',
        LOG_LEVEL: 'info',
        PORT: '3000',
        MODE: 'ok',
        FOO: 'key',
        PROTOCOL: 'https',
      },
    });
    const raw =
      'NODE_ENV=production LOG_LEVEL=info PORT=3000 MODE=ok FOO=key PROTOCOL=https token=tok_value api_key=raw_secret';
    const out = preview(raw, launch);
    expect(out).toContain('NODE_ENV=production');
    expect(out).toContain('LOG_LEVEL=info');
    expect(out).toContain('PORT=3000');
    expect(out).toContain('MODE=ok');
    expect(out).toContain('FOO=key');
    expect(out).toContain('token=[REDACTED]');
    expect(out).toContain('api_key=[REDACTED]');
    expect(out).not.toContain('tok_value');
    expect(out).not.toContain('raw_secret');
    expect(out).not.toContain('[REDACTED_ENV]');
  });

  it('redacts whole URLs before metadata replacement so PROTOCOL http/https cannot expose userinfo', () => {
    for (const protocol of ['http', 'https']) {
      const launch = spec({ env: { PROTOCOL: protocol } });
      const out = preview(
        `PROTOCOL=${protocol} connect ${protocol}://alice:s3cr3tPass@private-host.example:8443/v1?token=QSECRET`,
        launch,
      );
      expect(out).not.toContain('alice');
      expect(out).not.toContain('s3cr3tPass');
      expect(out).not.toContain('private-host.example');
      expect(out).not.toContain('QSECRET');
      expect(out).toContain('[REDACTED_URL]');
    }
  });

  it('does not let a bare command replace path segments or longer identifiers', () => {
    const out = preview('loading node_modules with node and /usr/bin/node', spec({ command: 'node' }));
    expect(out).toContain('node_modules');
    expect(out).toContain('with [REDACTED_COMMAND]');
    expect(out).not.toContain('with node');
  });

  it('keeps MIME types intact while still redacting paths, hosts, and tokens', () => {
    const out = preview(
      'Content-Type: text/html path=/Users/alice/repo/file.txt host=api.internal.corp:8443 ' +
        'ipv6=[2001:db8::1]:443 local=localhost:3000 token=AbCdEfGhIjKlMnOpQrSt bare=ZzYyXxWwVvUuTtSsRrQq',
    );
    expect(out).toContain('Content-Type: text/html');
    expect(out).toContain('[REDACTED_HOST]');
    expect(out).toContain('token=[REDACTED]');
    expect(out).toContain('[REDACTED_TOKEN]');
    expect(out).toContain('[REDACTED_PATH]');
    expect(out).not.toContain('api.internal.corp');
    expect(out).not.toContain('2001:db8');
    expect(out).not.toContain('localhost');
    expect(out).not.toContain('AbCdEfGhIjKlMnOpQrSt');
    expect(out).not.toContain('alice');
  });

  it('redacts 20-31 char mixed and alphabetic token boundaries without touching punctuation neighbors', () => {
    const mixed = 'AbCdEfGhIjKlMnOpQr12';
    const alpha = 'abcdefghijklmnopqrst';
    const out = preview(`one(${mixed}) two=[${alpha}] three=xyz`);
    expect(out).not.toContain(mixed);
    expect(out).not.toContain(alpha);
    expect(out).toContain('one([REDACTED_TOKEN])');
    expect(out).toContain('two=[[REDACTED_TOKEN]]');
  });

  it('handles prefixed/suffixed and quoted keys in generic redaction too', () => {
    const samples: Array<[string, string]> = [
      ['JWT_SECRET=shh', 'shh'],
      ['OPENAI_API_KEY="abc def"', 'abc def'],
      ['{"MY_PASSWORD": "hunter 2"}', 'hunter 2'],
      ["'MY_CLIENT_SECRET': 'client secret'", 'client secret'],
      ['db.password=hunter2', 'hunter2'],
      ['--token=cli_secret_value', 'cli_secret_value'],
      ['--password=cli_pass_value', 'cli_pass_value'],
    ];
    for (const [sample, secret] of samples) {
      const out = redactText(sample);
      expect(out, sample).not.toContain(secret);
    }
  });

  it('redacts camelCase, dot-suffix, and numeric-suffix sensitive keys in previews', () => {
    const camel = preview('openaiApiKey=cam1 myAccessToken=tok2 dbPassword=db3');
    for (const secret of ['cam1', 'tok2', 'db3']) {
      expect(camel).not.toContain(secret);
    }
    expect(camel).toContain('openaiApiKey=[REDACTED]');
    expect(camel).toContain('myAccessToken=[REDACTED]');
    expect(camel).toContain('dbPassword=[REDACTED]');

    const suffixes = preview(
      'myClientSecret=client4 userPassword=user5 password.raw=raw6 secret123=num7',
    );
    for (const secret of ['client4', 'user5', 'raw6', 'num7']) {
      expect(suffixes).not.toContain(secret);
    }
    expect(suffixes).toContain('myClientSecret=[REDACTED]');
    expect(suffixes).toContain('userPassword=[REDACTED]');
    expect(suffixes).toContain('password.raw=[REDACTED]');
    expect(suffixes).toContain('secret123=[REDACTED]');
    expect(suffixes).not.toContain('[REDACTED_HOST]');
    expect(preview('monkey=value')).toBe('monkey=value');
  });

  it('redacts complete sensitive env values with whitespace and punctuation before generic KV rules', () => {
    const variants = [
      'alpha beta',
      'alpha,beta',
      'alpha;beta',
      'alpha}beta',
      'alpha]beta',
      'alpha"beta',
      'alpha  beta\nline',
    ];
    for (const value of variants) {
      const out = preview(`DB_PASSWORD=${value}`, spec({ env: { DB_PASSWORD: value } }));
      expect(out, value).not.toContain('alpha');
      expect(out, value).not.toContain('beta');
      expect(out, value).not.toContain('line');
      expect(out).toBe('DB_PASSWORD=[REDACTED_ENV]');
    }
    for (const key of ['MY_API_KEY', 'OPENAI_API_KEY']) {
      const out = preview(`${key}=alpha beta`, spec({ env: { [key]: 'alpha beta' } }));
      expect(out, key).not.toContain('alpha');
      expect(out, key).not.toContain('beta');
      expect(out, key).toContain('[REDACTED_ENV]');
    }
  });

  it('redacts env values followed by = or : without treating key-position values as replacements', () => {
    const partial = preview(
      'CUSTOM_VAR=secretvalue=more CUSTOM_VAR=secretvalue:tail',
      spec({ env: { CUSTOM_VAR: 'secretvalue' } }),
    );
    expect(partial).not.toContain('secretvalue');
    expect(partial).not.toContain('more');
    expect(partial).not.toContain('tail');
    expect(partial).toContain('CUSTOM_VAR=[REDACTED_ENV]');

    expect(
      preview('CUSTOM_VAR=secretvalue=more', spec({ env: { CUSTOM_VAR: 'secretvalue=more' } })),
    ).toBe('CUSTOM_VAR=[REDACTED_ENV]');
    expect(
      preview('CUSTOM_VAR=secretvalue:tail', spec({ env: { CUSTOM_VAR: 'secretvalue:tail' } })),
    ).toBe('CUSTOM_VAR=[REDACTED_ENV]');
  });

  it('keeps file names, long identifiers, and non-sensitive query parameters readable', () => {
    const readable =
      'package.json server.js index.html processRequestHandler mcp_server_diagnostics ' +
      'supercalifragilisticexpialidocious';
    expect(preview(readable)).toBe(readable);
    expect(preview('token=abc&foo=bar')).toBe('token=[REDACTED]&foo=bar');
    expect(preview('host=api.internal.corp')).toContain('[REDACTED_HOST]');
  });

  it('handles escaped JSON tokens and bare placeholder keys without path over-redaction', () => {
    expect(preview('{\\"token\\":\\"secret\\"}')).toBe('{\\"token\\":\\"[REDACTED]\\"}');
    expect(preview('{\\"token\\":\\"secret value\\"}')).toBe('{\\"token\\":\\"[REDACTED]\\"}');
    expect(preview('[REDACTED]=secretvalue')).toBe('[REDACTED]=[REDACTED]');
    expect(preview('"[REDACTED]": "secretvalue"')).toBe('"[REDACTED]": "[REDACTED]"');
  });
});
