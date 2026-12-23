import { describe, expect, it } from 'vitest';
import type { RigLintReport } from '../src/types/index.js';
import { redactReport, redactText, scrubUrlOriginPath } from '../src/utils/index.js';

describe('redactText adversarial secret & path scrubbing', () => {
  it('redacts PEM private keys (closed and unclosed)', () => {
    const pem =
      'before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA123456\n-----END RSA PRIVATE KEY-----\nafter';
    const out = redactText(pem);
    expect(out).not.toContain('MIIEpAIBAAKCAQEA123456');
    expect(out).toContain('[REDACTED_PRIVATE_KEY]');

    const unclosed = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAA=';
    expect(redactText(unclosed)).toBe('[REDACTED_PRIVATE_KEY]');
  });

  it('redacts bare JWTs', () => {
    const jwt =
      'token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkFsaWNlIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const out = redactText(jwt);
    expect(out).not.toContain('eyJhbGciOi');
    expect(out).not.toContain('SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c');
    expect(out).toBe('token=[REDACTED_JWT]');

    expect(redactText('apiKey: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz"')).toBe('apiKey: "[REDACTED_TOKEN]"');
  });

  it('redacts URL userinfo, sensitive query params, Slack webhooks, and Telegram bot paths', () => {
    const url =
      'https://alice:s3cr3tPass@api.example.com/v1/run?api_key=abc123xyz&ok=1&X-Amz-Signature=deadbeef99&token=tok_val';
    const out = redactText(url);
    expect(out).not.toContain('alice');
    expect(out).not.toContain('s3cr3tPass');
    expect(out).not.toContain('abc123xyz');
    expect(out).not.toContain('deadbeef99');
    expect(out).not.toContain('tok_val');
    expect(out).toContain('https://***@api.example.com/v1/run');
    expect(out).toContain('ok=1');

    const slack = 'https://hooks.slack.com/services/T0123ABCD/B9876WXYZ/secretHookTokenValue123';
    expect(redactText(slack)).toBe('https://hooks.slack.com/services/***');

    const tg = 'https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/sendMessage';
    expect(redactText(tg)).toBe('https://api.telegram.org/bot***/sendMessage');

    expect(scrubUrlOriginPath('https://u:p@example.org:8080/api/bot12345:AAHdqTcvCH1vGWJxf/hook?sig=1#h')).toBe(
      'https://example.org:8080/api/bot***/hook',
    );
  });

  it('redacts all known token prefixes and Authorization headers', () => {
    const samples: Array<[string, string]> = [
      ['sk-ant-api03-abcdefghijklmnopqrstuvwxyz', 'sk-ant-'],
      ['sk-proj-abcdefghijklmnopqrstuvwxyz', 'sk-proj-'],
      ['sk-abcdefghijklmnopqrstuvwxyz', 'sk-abcdef'],
      ['sk_live_51AbCdEfGhIjKlMn', '51AbCdEfGhIjKlMn'],
      ['pk_live_51AbCdEfGhIjKlMn', '51AbCdEfGhIjKlMn'],
      ['whsec_abcdef1234567890', 'abcdef1234567890'],
      ['AIzaSyD1234567890abcdefghij', 'AIzaSyD'],
      ['ghp_1234567890abcdefghij', 'ghp_1234'],
      ['gho_1234567890abcdefghij', 'gho_1234'],
      ['ghs_1234567890abcdefghij', 'ghs_1234'],
      ['ghr_1234567890abcdefghij', 'ghr_1234'],
      ['ghu_1234567890abcdefghij', 'ghu_1234'],
      ['github_pat_11ABCDEFG_1234567890', 'github_pat_'],
      ['glpat-1234567890abcdefghij', 'glpat-'],
      ['xoxb-1234567890-abcdef', 'xoxb-'],
      ['xoxp-1234567890-abcdef', 'xoxp-'],
      ['xoxa-1234567890-abcdef', 'xoxa-'],
      ['xoxs-1234567890-abcdef', 'xoxs-'],
      ['xapp-1-A01234-1234567890', 'xapp-'],
      ['npm_1234567890abcdefghij', 'npm_1234'],
      ['pypi-AgEIcHlwaS5vcmc1234567890', 'pypi-AgE'],
      ['hf_1234567890abcdefghij', 'hf_1234'],
      ['AKIAIOSFODNN7EXAMPLE', 'AKIAIOSFODNN7EXAMPLE'],
      ['ASIAIOSFODNN7EXAMPLE', 'ASIAIOSFODNN7EXAMPLE'],
      ['dop_v1_abcdef0123456789abcdef', 'dop_v1_'],
      ['SG.abcdefghij.klmnopqrstuvwxyz', 'klmnopqrstuvwxyz'],
      ['Bearer my_secret_bearer_token_99', 'my_secret_bearer_token_99'],
      ['Basic dXNlcjpwYXNzd29yZA==', 'dXNlcjpwYXNzd29yZA=='],
    ];

    for (const [secret, leakFragment] of samples) {
      const out = redactText(`Header: ${secret}`);
      expect(out, `leaked fragment for ${secret}`).not.toContain(leakFragment);
    }
  });

  it('redacts key-value secrets including short, prefixed/suffixed, quoted, and JSON keys', () => {
    expect(redactText('{"apiKey": "mySuperSecret12345"}')).toBe('{"apiKey": "[REDACTED]"}');
    expect(redactText("secret = 'anotherLongSecret99'")).toBe("secret = '[REDACTED]'");
    expect(redactText('PASSWORD=veryLongPassword123')).toBe('PASSWORD=[REDACTED]');
    expect(redactText('token=short')).toBe('token=[REDACTED]');

    const cases: Array<[string, string]> = [
      ['JWT_SECRET=shh', 'shh'],
      ['OPENAI_API_KEY=abc', 'abc'],
      ['MY_PASSWORD=hunter2', 'hunter2'],
      ['DB_PASSWORD=hunter2', 'hunter2'],
      ['CUSTOM_TOKEN=abc123', 'abc123'],
      ['MY_CLIENT_SECRET=clientsecret', 'clientsecret'],
      ['jwt_secret=lowercase', 'lowercase'],
      ['token=abcdefghijklmnopqrst', 'abcdefghijklmnopqrst'],
      ['"JWT_SECRET": "quotedsecret"', 'quotedsecret'],
      ["'MY_PASSWORD': 'singlequoted'", 'singlequoted'],
    ];
    for (const [sample, secret] of cases) {
      const out = redactText(sample);
      expect(out, sample).not.toContain(secret);
      expect(out, sample).toContain('[REDACTED]');
    }
    expect(redactText('{"JWT_SECRET":"x"}')).toBe('{"JWT_SECRET":"[REDACTED]"}');
    expect(redactText("secret = 'anotherLongSecret99'")).toBe("secret = '[REDACTED]'");
  });

  it('redacts values following placeholder keys and leaves unrelated words intact', () => {
    expect(redactText('[REDACTED_ENV]=secretvalue')).toBe('[REDACTED_ENV]=[REDACTED]');
    expect(redactText('"[REDACTED_ENV]": "secretvalue"')).toBe('"[REDACTED_ENV]": "[REDACTED]"');
    expect(redactText('[REDACTED]=secretvalue')).toBe('[REDACTED]=[REDACTED]');
    expect(redactText('"[REDACTED]": "secretvalue"')).toBe('"[REDACTED]": "[REDACTED]"');
    expect(redactText('MODE=ok token=tok api_key=key')).toBe(
      'MODE=ok token=[REDACTED] api_key=[REDACTED]',
    );
  });

  it('redacts camelCase, dot-suffix, numeric-suffix sensitive keys without touching ordinary words', () => {
    expect(redactText('openaiApiKey=abcdef')).toBe('openaiApiKey=[REDACTED]');
    expect(redactText('myAccessToken=tokvalue')).toBe('myAccessToken=[REDACTED]');
    expect(redactText('myClientSecret=sec')).toBe('myClientSecret=[REDACTED]');
    expect(redactText('dbPassword=hunter2')).toBe('dbPassword=[REDACTED]');
    expect(redactText('userPassword=pass')).toBe('userPassword=[REDACTED]');
    expect(redactText('password.raw=hunter2')).toBe('password.raw=[REDACTED]');
    expect(redactText('secret123=abc')).toBe('secret123=[REDACTED]');
    expect(redactText('monkey=value')).toBe('monkey=value');
  });

  it('redacts escaped JSON sensitive values and preserves unrelated query parameters', () => {
    expect(redactText('{\\"token\\":\\"secret\\"}')).toBe('{\\"token\\":\\"[REDACTED]\\"}');
    expect(redactText('{\\"token\\":\\"secret\\"}'.replace(/\\"/g, '"'))).toBe(
      '{"token":"[REDACTED]"}',
    );
    expect(redactText('token=abc&foo=bar')).toBe('token=[REDACTED]&foo=bar');
  });

  it('redacts POSIX, Windows, MSYS, WSL, URL-encoded, UNC, and end-of-string home paths', () => {
    const cases = [
      '/Users/alice/projects/app/CLAUDE.md',
      '/Users/alice',
      '/home/bob/.claude/skills/foo',
      '/home/bob',
      'C:\\Users\\carol\\Documents\\repo',
      'c:\\users\\carol',
      'C:\\\\Users\\\\dave\\\\repo',
      'C:/Users/eve/repo/CLAUDE.md',
      '/c/Users/frank/repo',
      '/mnt/c/Users/grace/repo',
      'file://%2FUsers%2Fheidi%2Frepo',
      'file://C%3A%5CUsers%5Civan%5Crepo',
      '\\\\fileserver\\share\\private\\notes.md',
      '\\\\\\\\fileserver\\\\share\\\\private\\\\notes.md',
    ];

    const leakedNames = [
      'alice',
      'bob',
      'carol',
      'dave',
      'eve',
      'frank',
      'grace',
      'heidi',
      'ivan',
      'fileserver',
    ];

    for (const sample of cases) {
      const out = redactText(sample);
      for (const name of leakedNames) {
        expect(out.toLowerCase(), `leaked ${name} in ${sample} -> ${out}`).not.toContain(name);
      }
    }
  });

  it('respects explicit homeDirs and username options', () => {
    const out = redactText('See /custom/home/zoe/src and /opt/zoe/config', {
      homeDirs: ['/custom/home/zoe'],
      username: 'zoe',
    });
    expect(out).not.toContain('zoe');
    expect(out).toBe('See ~/src and /opt/<user>/config');
  });
});

describe('redactReport preserves hashes, IDs, and numeric metrics', () => {
  it('redacts human/path fields deeply without mutating input or altering hashes', () => {
    const sha = 'a'.repeat(64);
    const shortSha = '0123456789ab';
    const report: RigLintReport = {
      schemaVersion: '1.0',
      toolVersion: '0.1.0',
      generatedAt: '2026-12-22T00:00:00Z',
      redacted: false,
      mode: 'full',
      summary: {
        instructionFiles: 1,
        skills: 1,
        uniqueSkills: 1,
        mcpServers: 1,
        enabledMcpServers: 1,
        uniqueSkillsLowerBound: true,
        uniqueSkillsIncomplete: true,
        errors: 1,
        warnings: 0,
        infos: 0,
      },
      score: {
        total: 82,
        grade: 'B',
        lowerBound: true,
        incomplete: true,
        pillars: {
          'context-budget': { score: 20, max: 25, deductions: 5 },
          'trigger-clarity': { score: 22, max: 25, deductions: 3 },
          'rule-hygiene': { score: 20, max: 25, deductions: 5 },
          'sync-structure': { score: 20, max: 25, deductions: 5 },
        },
      },
      contextTax: {
        globalInstructionsTokens: 500,
        projectInstructionsTokens: 1200,
        skillMetadataTokens: 100,
        measuredStartupTokens: 1800,
        estimatedMcpTokens: 1800,
        enabledMcpCount: 1,
        disabledMcpCount: 0,
        totalEstimatedStartupTokens: 3600,
        conditionalTokens: 0,
        onDemandSkillBodyTokens: 400,
        pctOf128k: 2.8,
        pctOf200k: 1.8,
        estCostPer1000TurnsUncachedUsd: 10.8,
        estCostPer1000TurnsCachedUsd: 1.08,
        mcpTokensPerServerAssumption: 1800,
      },
      findings: [
        {
          id: shortSha,
          ruleId: 'RL-TAX-03',
          pillar: 'context-budget',
          severity: 'warn',
          title: 'Duplicate in /Users/alice/CLAUDE.md',
          message: 'Found secret sk-ant-1234567890abcdef in /Users/alice/repo',
          locations: [{ path: '/Users/alice/repo/CLAUDE.md', line: 10, endLine: 14 }],
          evidence: 'apiKey: "superSecretValue1234"',
          suggestion: 'Remove from C:\\Users\\alice\\CLAUDE.md',
          estimatedStartupTokensSaved: 250,
          estimatedOnDemandTokensSaved: 0,
          aggregation: {
            total: 6,
            samples: ['/Users/alice/repo/a.md', '/opt/customhome/repo/b.md'],
            omitted: 4,
          },
        },
      ],
      collisions: [
        {
          skillA: 'deploy',
          skillB: 'release',
          score: 0.72,
          sharedTerms: ['deploy'],
          sharedPhrases: ['/Users/alice'],
          severity: 'error',
          suggestion: 'Separate /home/alice/skills',
        },
      ],
      driftMatrix: [
        {
          skillName: 'deploy',
          scope: 'global',
          status: 'drifted',
          agents: {
            claude: {
              status: 'drifted',
              hashShort: sha.slice(0, 12),
              bytes: 1024,
              path: '/Users/alice/.claude/skills/deploy/SKILL.md',
            },
          },
          differingFiles: ['SKILL.md'],
        },
      ],
      dietPlan: [
        {
          rank: 1,
          ruleId: 'RL-TAX-03',
          title: 'Deduplicate /Users/alice',
          action: 'Trim ghp_1234567890abcdefghij',
          startupTokensSaved: 250,
          onDemandTokensSaved: 0,
          severity: 'warn',
          targetPaths: ['/Users/alice/repo/CLAUDE.md'],
        },
      ],
      scanMeta: {
        scanTruncated: true,
        skippedSymlinkEscapes: 1,
        skippedTooLarge: ['/Users/alice/huge.json'],
      },
    };

    const redacted = redactReport(report, { homeDirs: ['/Users/alice'], username: 'alice' });

    // Input remains untouched
    expect(report.redacted).toBe(false);
    expect(report.findings[0].locations[0].path).toContain('alice');

    // Redacted output marks redacted: true and removes all secrets/paths
    expect(redacted.redacted).toBe(true);
    const dumped = JSON.stringify(redacted);
    expect(dumped).not.toContain('alice');
    expect(dumped).not.toContain('sk-ant-');
    expect(dumped).not.toContain('superSecretValue1234');
    expect(dumped).not.toContain('ghp_1234');

    // Preserves IDs, ruleIds, pillars, severities, hashes, and numbers
    expect(redacted.findings[0].id).toBe(shortSha);
    expect(redacted.findings[0].ruleId).toBe('RL-TAX-03');
    expect(redacted.findings[0].pillar).toBe('context-budget');
    expect(redacted.findings[0].severity).toBe('warn');
    expect(redacted.findings[0].locations[0].line).toBe(10);
    expect(redacted.findings[0].locations[0].endLine).toBe(14);
    expect(redacted.findings[0].estimatedStartupTokensSaved).toBe(250);
    expect(redacted.driftMatrix[0].agents.claude?.hashShort).toBe(sha.slice(0, 12));
    expect(redacted.driftMatrix[0].agents.claude?.bytes).toBe(1024);
    expect(redacted.score).toEqual(report.score);
    expect(redacted.score.lowerBound).toBe(true);
    expect(redacted.score.incomplete).toBe(true);
    expect(redacted.summary.uniqueSkillsLowerBound).toBe(true);
    expect(redacted.summary.uniqueSkillsIncomplete).toBe(true);
    expect(redacted.scanMeta.scanTruncated).toBe(true);
    expect(redacted.findings[0].aggregation).toEqual({
      total: 6,
      samples: ['~/repo/a.md', '/opt/customhome/repo/b.md'],
      omitted: 4,
    });
    expect(redacted.contextTax).toEqual(report.contextTax);
    expect(redacted.scanMeta.skippedSymlinkEscapes).toBe(1);
  });
});
