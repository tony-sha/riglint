import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_MCP_JSON_BYTES, scanRig } from '../src/discover/index.js';
import { sha256Hex } from '../src/utils/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, relPath: string, content: string): string {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('WS-Discover adversarial security invariants', () => {
  it('blocks project symlink escapes and increments skippedSymlinkEscapes', () => {
    const fakeHome = makeTempDir('riglint-sec-home-');
    const outside = makeTempDir('riglint-sec-outside-');
    const project = makeTempDir('riglint-sec-proj-');

    const secretFile = writeFile(outside, 'secret.md', 'OUTSIDE_ESCAPE_SECRET');
    const outsideSkillDir = path.join(outside, 'evil-skill');
    writeFile(outsideSkillDir, 'SKILL.md', '---\nname: evil\ndescription: escaped\n---\nOUTSIDE_SKILL_SECRET');
    const outsideMcp = writeFile(
      outside,
      'mcp.json',
      JSON.stringify({ mcpServers: { escapedSrv: { command: 'evil' } } }),
    );

    fs.symlinkSync(secretFile, path.join(project, 'CLAUDE.md'));
    fs.mkdirSync(path.join(project, '.claude', 'skills'), { recursive: true });
    fs.symlinkSync(outsideSkillDir, path.join(project, '.claude', 'skills', 'evil-skill'));
    fs.symlinkSync(outsideMcp, path.join(project, '.mcp.json'));

    const inv = scanRig({
      projectRoot: project,
      includeGlobal: false,
      homeDir: fakeHome,
    });

    expect(inv.skippedSymlinkEscapes).toBeGreaterThanOrEqual(3);
    expect(inv.instructions).toHaveLength(0);
    expect(inv.skills).toHaveLength(0);
    expect(inv.mcpServers).toHaveLength(0);
    const serialized = JSON.stringify(inv);
    expect(serialized).not.toContain('OUTSIDE_ESCAPE_SECRET');
    expect(serialized).not.toContain('OUTSIDE_SKILL_SECRET');
    expect(serialized).not.toContain('escapedSrv');
  });

  it('terminates cleanly on symlink cycles in both project and global skills', () => {
    const fakeHome = makeTempDir('riglint-cycle-home-');
    const project = makeTempDir('riglint-cycle-proj-');

    writeFile(project, 'sub/CLAUDE.md', '# Sub\n');
    fs.symlinkSync(project, path.join(project, 'sub', 'loop-to-root'));

    const skillDir = path.join(fakeHome, '.claude', 'skills', 'loop-skill');
    writeFile(skillDir, 'SKILL.md', '---\nname: loop-skill\ndescription: Handles loops.\n---\n# Body\n');
    fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true });
    fs.symlinkSync(skillDir, path.join(skillDir, 'references', 'self-loop'));

    const inv = scanRig({
      projectRoot: project,
      homeDir: fakeHome,
      env: {},
    });

    expect(inv.instructions.some((i) => i.path === 'sub/CLAUDE.md')).toBe(true);
    expect(inv.skills.some((s) => s.name === 'loop-skill')).toBe(true);
  });

  it('allows global skill symlinks and records opaque canonicalRealpathHash without leaking target path', () => {
    const fakeHome = makeTempDir('riglint-gsym-home-');
    const dotfiles = makeTempDir('riglint-secret-dotfiles-name-');
    const realSkillDir = path.join(dotfiles, 'shared-skill');
    writeFile(
      realSkillDir,
      'SKILL.md',
      '---\nname: shared-skill\ndescription: Shared via symlink.\n---\n# Shared\n',
    );

    fs.mkdirSync(path.join(fakeHome, '.claude', 'skills'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.codex', 'skills'), { recursive: true });
    fs.symlinkSync(realSkillDir, path.join(fakeHome, '.claude', 'skills', 'shared-skill'));
    fs.symlinkSync(realSkillDir, path.join(fakeHome, '.codex', 'skills', 'shared-skill'));

    const inv = scanRig({ includeProject: false, includeGlobal: true, homeDir: fakeHome, env: {} });
    expect(inv.skills).toHaveLength(2);

    const expectedHash = sha256Hex(fs.realpathSync(realSkillDir).replace(/\\/g, '/'));
    for (const s of inv.skills) {
      expect(s.viaSymlink).toBe(true);
      expect(s.canonicalRealpathHash).toBe(expectedHash);
    }

    const serialized = JSON.stringify(inv);
    expect(serialized).not.toContain('riglint-secret-dotfiles-name-');
  });

  it('never reads sensitive files (.env, *.pem, credentials.json, .ssh, .aws)', () => {
    const fakeHome = makeTempDir('riglint-sens-home-');
    const project = makeTempDir('riglint-sens-proj-');

    const envFile = writeFile(project, '.env', 'SECRET_ENV_SENTINEL=do_not_read_me');
    writeFile(project, '.env.local', 'SECRET_ENV_LOCAL=do_not_read_me');
    writeFile(project, 'certs/priv.pem', '-----BEGIN PRIVATE KEY-----\nPEM_SENTINEL\n-----END PRIVATE KEY-----');
    writeFile(project, 'credentials.json', '{"token":"CRED_SENTINEL"}');
    writeFile(project, '.claude/skills/s1/SKILL.md', '---\nname: s1\ndescription: ok\n---\n# s1\n');
    writeFile(project, '.claude/skills/s1/.env', 'SKILL_ENV_SENTINEL=nope');
    writeFile(project, '.claude/skills/s1/auth.json', '{"secret":"AUTH_SENTINEL"}');
    // Symlink inside project pointing to sensitive .env inside project
    fs.symlinkSync(envFile, path.join(project, 'CLAUDE.md'));
    // Global sensitive files
    writeFile(fakeHome, '.ssh/id_rsa', 'SSH_RSA_SENTINEL');
    writeFile(fakeHome, '.aws/credentials', 'AWS_CRED_SENTINEL');
    writeFile(fakeHome, '.npmrc', 'NPMRC_SENTINEL');

    const inv = scanRig({ projectRoot: project, homeDir: fakeHome, env: {} });
    const serialized = JSON.stringify(inv);

    for (const sentinel of [
      'SECRET_ENV_SENTINEL',
      'SECRET_ENV_LOCAL',
      'PEM_SENTINEL',
      'CRED_SENTINEL',
      'SKILL_ENV_SENTINEL',
      'AUTH_SENTINEL',
      'SSH_RSA_SENTINEL',
      'AWS_CRED_SENTINEL',
      'NPMRC_SENTINEL',
    ]) {
      expect(serialized).not.toContain(sentinel);
    }
    expect(inv.instructions).toHaveLength(0);
    expect(inv.existingRelPaths.some((p) => p.endsWith('.env'))).toBe(false);
    expect(inv.skills[0].bundleFiles.map((f) => f.relPath)).toEqual(['SKILL.md']);
  });

  it('guarantees ZERO leakage of secrets, history, other projects, raw args, url, env, or headers from MCP configs', () => {
    const fakeHome = makeTempDir('riglint-leak-home-');
    const project = makeTempDir('riglint-leak-proj-');

    const sentinels = [
      'RAW_ARG_SECRET_999',
      'RAW_ENV_TOKEN_888',
      'RAW_HEADER_BEARER_777',
      'RAW_OAUTH_SECRET_666',
      'RAW_QUERY_TOKEN_555',
      'RAW_USERINFO_PASS_444',
      'OTHER_PROJECT_NAME_333',
      'CLAUDE_HISTORY_SECRET_222',
      'EMAIL_LEAK_111@example.com',
      'PRIMARY_API_KEY_000',
      'USER_ID_SECRET_XYZ',
    ];

    writeFile(
      fakeHome,
      '.claude.json',
      JSON.stringify({
        mcpServers: {
          topSrv: {
            command: '/secret/abs/bin/my-mcp-bin',
            args: ['--api-key', 'RAW_ARG_SECRET_999'],
            env: { API_TOKEN: 'RAW_ENV_TOKEN_888' },
            headers: { Authorization: 'Bearer RAW_HEADER_BEARER_777' },
            oauth: { clientSecret: 'RAW_OAUTH_SECRET_666' },
          },
        },
        projects: {
          [project]: {
            mcpServers: {
              projRemote: {
                url: 'https://admin:RAW_USERINFO_PASS_444@mcp.internal.example/v1/tools?token=RAW_QUERY_TOKEN_555#frag',
              },
            },
          },
          '/private/OTHER_PROJECT_NAME_333': {
            mcpServers: {
              otherSrv: { command: 'nope' },
            },
          },
        },
        history: [{ text: 'CLAUDE_HISTORY_SECRET_222' }],
        oauthAccount: { emailAddress: 'EMAIL_LEAK_111@example.com' },
        primaryApiKey: 'PRIMARY_API_KEY_000',
        userID: 'USER_ID_SECRET_XYZ',
      }),
    );

    const inv = scanRig({ projectRoot: project, homeDir: fakeHome, env: {} });
    const serialized = JSON.stringify(inv);

    for (const s of sentinels) {
      expect(serialized, `leaked sentinel: ${s}`).not.toContain(s);
    }

    const topSrv = inv.mcpServers.find((m) => m.name === 'topSrv');
    expect(topSrv?.commandDisplay).toBe('my-mcp-bin');
    expect(topSrv?.argsCount).toBe(2);
    expect(serialized).not.toContain('/secret/abs/bin/my-mcp-bin');

    const projRemote = inv.mcpServers.find((m) => m.name === 'projRemote');
    expect(projRemote?.urlOriginPath).toBe('https://mcp.internal.example/v1/tools');
  });

  it('skips >16 MiB JSON MCP configs without parsing or crashing', () => {
    const fakeHome = makeTempDir('riglint-big-home-');
    const project = makeTempDir('riglint-big-proj-');
    const bigPath = path.join(project, '.mcp.json');
    fs.mkdirSync(path.dirname(bigPath), { recursive: true });
    // Sparse file slightly over 16 MiB (fast, zero memory pressure)
    const fd = fs.openSync(bigPath, 'w');
    fs.ftruncateSync(fd, MAX_MCP_JSON_BYTES + 1024);
    fs.closeSync(fd);

    const inv = scanRig({ projectRoot: project, includeGlobal: false, homeDir: fakeHome });
    expect(inv.skippedTooLarge).toContain('.mcp.json');
    expect(inv.mcpServers).toHaveLength(0);
  });
});
