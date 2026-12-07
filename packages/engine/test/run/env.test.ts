import { mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildCommandEnv, buildRunEnv } from '../../src/run/index.js';
import type { Recipe } from '../../src/run/index.js';
import { makeTempDir } from '../helpers/git.js';
import { writeFiles } from '../helpers/run.js';

const recipe: Recipe = { command: ['node', 'x.js'], ready: { kind: 'http' } };

function setup(files: Record<string, string> = {}) {
  const runDir = makeTempDir('riron-envrun-');
  const appRoot = join(runDir, 'app');
  mkdirSync(appRoot);
  writeFiles(appRoot, files);
  return { runDir, appRoot };
}

describe('buildRunEnv', () => {
  const base = {
    PATH: '/usr/bin:/opt/node/bin',
    HOME: '/Users/someone',
    ANTHROPIC_API_KEY: 'sk-secret',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    GITHUB_TOKEN: 'ghp_secret',
    NODE_OPTIONS: '--inspect',
  };

  it('keeps only PATH from the base environment; no secret appears anywhere', () => {
    const { runDir, appRoot } = setup();
    const env = buildRunEnv({ base, runDir, port: 4321, recipe, appRoot });
    expect(env.PATH).toBe('/usr/bin:/opt/node/bin');
    expect(Object.keys(env)).not.toContain('ANTHROPIC_API_KEY');
    expect(Object.keys(env)).not.toContain('AWS_SECRET_ACCESS_KEY');
    expect(Object.keys(env)).not.toContain('GITHUB_TOKEN');
    expect(JSON.stringify(env)).not.toMatch(/sk-secret|aws-secret|ghp_secret|\/Users\/someone|--inspect/);
  });

  it('sets the fixed values and creates HOME and TMPDIR inside the run folder', () => {
    const { runDir, appRoot } = setup();
    const env = buildRunEnv({ base, runDir, port: 4321, recipe: { ...recipe, memoryLimitMb: 512 }, appRoot });
    expect(env).toMatchObject({
      HOME: join(runDir, 'home'),
      TMPDIR: join(runDir, 'tmp'),
      LANG: 'en_US.UTF-8',
      TZ: 'UTC',
      CI: '1',
      BROWSER: 'none',
      FORCE_COLOR: '0',
      NO_UPDATE_NOTIFIER: '1',
      NEXT_TELEMETRY_DISABLED: '1',
      HOST: '127.0.0.1',
      NODE_OPTIONS: '--max-old-space-size=512',
      PORT: '4321',
    });
    expect(statSync(env.HOME as string).isDirectory()).toBe(true);
    expect(statSync(env.TMPDIR as string).isDirectory()).toBe(true);
    expect(readdirSync(runDir).sort()).toEqual(['app', 'home', 'tmp']);
  });

  it('defaults NODE_OPTIONS to the 2048 MB limit', () => {
    const { runDir, appRoot } = setup();
    expect(buildRunEnv({ base, runDir, port: 1, recipe, appRoot }).NODE_OPTIONS).toBe('--max-old-space-size=2048');
  });

  it('fakes every key from .env.example, .env.sample and .env.template', () => {
    const { runDir, appRoot } = setup({
      '.env.example': '# a comment\n\nDATABASE_URL=postgres://real:secret@host/db\nexport STRIPE_KEY="sk_live_x"\n  INDENTED = 1\nnot a line\n',
      '.env.sample': 'SAMPLE_TOKEN=\n',
      '.env.template': 'Mixed_Case_Key=abc\n',
    });
    const env = buildRunEnv({ base, runDir, port: 1, recipe, appRoot });
    expect(env.DATABASE_URL).toBe('riron-fake-database_url');
    expect(env.STRIPE_KEY).toBe('riron-fake-stripe_key');
    expect(env.INDENTED).toBe('riron-fake-indented');
    expect(env.SAMPLE_TOKEN).toBe('riron-fake-sample_token');
    expect(env.Mixed_Case_Key).toBe('riron-fake-mixed_case_key');
    expect(JSON.stringify(env)).not.toMatch(/postgres|sk_live/);
  });

  it('never reads .env or .env.local', () => {
    const { runDir, appRoot } = setup({
      '.env': 'REAL_SECRET=distinctive-value-1\n',
      '.env.local': 'LOCAL_SECRET=distinctive-value-2\n',
      '.env.example': 'ONLY_THIS=\n',
    });
    const env = buildRunEnv({ base, runDir, port: 1, recipe, appRoot });
    expect(Object.keys(env)).not.toContain('REAL_SECRET');
    expect(Object.keys(env)).not.toContain('LOCAL_SECRET');
    expect(JSON.stringify(env)).not.toContain('distinctive-value');
    expect(env.ONLY_THIS).toBe('riron-fake-only_this');
  });

  it('does not let fakes replace the values Riron sets itself', () => {
    const { runDir, appRoot } = setup({ '.env.example': 'PATH=\nHOME=\nHOST=\nNODE_ENV=\nPORT=\nNODE_OPTIONS=\n' });
    const env = buildRunEnv({ base, runDir, port: 777, recipe, appRoot });
    expect(env.PATH).toBe(base.PATH);
    expect(env.HOME).toBe(join(runDir, 'home'));
    expect(env.HOST).toBe('127.0.0.1');
    expect(env.NODE_ENV).toBeUndefined();
    expect(env.PORT).toBe('777');
    expect(env.NODE_OPTIONS).toBe('--max-old-space-size=2048');
  });

  it('applies recipe.env after the fakes, then the port variable last', () => {
    const { runDir, appRoot } = setup({ '.env.example': 'API_URL=\nAPP_PORT=\n' });
    const env = buildRunEnv({
      base,
      runDir,
      port: 5555,
      recipe: { ...recipe, env: { API_URL: 'http://localhost:9', EXTRA: 'yes', APP_PORT: 'ignored' }, portEnv: 'APP_PORT' },
      appRoot,
    });
    expect(env.API_URL).toBe('http://localhost:9');
    expect(env.EXTRA).toBe('yes');
    expect(env.APP_PORT).toBe('5555');
    expect(env.PORT).toBeUndefined();
  });
});

describe('buildCommandEnv', () => {
  it('is the allowlist plus CI, NO_COLOR and FORCE_COLOR, with no port and no inherited secret', () => {
    const { runDir, appRoot } = setup({ '.env.example': 'API_KEY=\nNO_COLOR=0\n', '.env': 'REAL=secret\n' });
    const env = buildCommandEnv({ base: { PATH: '/bin', GITHUB_TOKEN: 'ghp_x', HOME: '/Users/a' }, runDir, appRoot, memoryLimitMb: 256 });
    expect(env).toMatchObject({ PATH: '/bin', CI: '1', NO_COLOR: '1', FORCE_COLOR: '0', HOME: join(runDir, 'home'), NODE_OPTIONS: '--max-old-space-size=256', API_KEY: 'riron-fake-api_key' });
    expect(Object.keys(env)).not.toContain('PORT');
    expect(Object.keys(env)).not.toContain('GITHUB_TOKEN');
    expect(Object.keys(env)).not.toContain('REAL'); // .env is never read
  });
});
