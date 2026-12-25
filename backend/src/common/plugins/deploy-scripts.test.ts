import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const backendRoot = path.resolve(__dirname, '../../..');
const nginxTemplate = readFileSync(path.join(backendRoot, 'nginx/client.conf.template'), 'utf8');
const vpsDeploy = readFileSync(path.join(backendRoot, 'scripts/vps-deploy.sh'), 'utf8');
const frontendDeployScript = path.join(backendRoot, 'scripts/vps-frontend-deploy.sh');
const tempRoots: string[] = [];
// The script resets a git checkout, so make sure it can only ever see the temporary one.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('nginx site template', () => {
  it('shows the maintenance page from every gated location when an upstream is down', () => {
    const gated = nginxTemplate
      .split(/\n {2}(?=location )/)
      .filter((block) => /^\s*auth_request \/_maintenance_gate;/m.test(block));
    expect(gated.length).toBeGreaterThan(0);
    for (const block of gated) {
      expect(block, block.split('\n')[0]).toMatch(/^\s*error_page 500 502 503 \/maintenance\.html;/m);
    }
  });

  it('includes the per-site files that deploys do not replace', () => {
    expect(nginxTemplate).toContain('include /etc/nginx/snippets/${CLIENT_DOMAIN}-*.conf;');
  });

  it('puts every checkout payment call in the checkout rate zone', () => {
    const block = nginxTemplate.split(/\n {2}(?=location )/).find((part) => part.includes('zone=api_checkout'));
    const pattern = /^location ~ (\S+) \{/.exec(block ?? '')?.[1];
    expect(pattern).toBeDefined();
    for (const call of ['initiate', 'verify', 'retry', 'prepare-checkout', 'confirm-prepaid']) {
      expect(new RegExp(pattern!).test(`/api/v1/payments/${call}`), call).toBe(true);
    }
    expect(new RegExp(pattern!).test('/api/v1/payments/webhook')).toBe(false);
  });
});

describe('vps-deploy.sh', () => {
  it('writes nginx backups outside the folders nginx loads', () => {
    const target = /NGINX_BACKUP="([^"]*)/.exec(vpsDeploy)?.[1];
    expect(target).toMatch(/^\/var\/backups\//);
  });
});

describe('scripts that hand DATABASE_URL to the Postgres tools', () => {
  // As the go-live checklist asks for it.
  const url = 'postgresql://app:pw%21@host.docker.internal:5432/shop?connection_limit=10&pool_timeout=20';

  /** Runs a copy of the script beside a .env, with stand-ins that write down what they were given. */
  const run = (script: string): { status: number | null; output: string; calls: string[] } => {
    const root = mkdtempSync(path.join(tmpdir(), 'pg-scripts-'));
    tempRoots.push(root);
    mkdirSync(path.join(root, 'bin'));
    mkdirSync(path.join(root, 'scripts'));
    writeFileSync(path.join(root, '.env'), `CLIENT_ID=shop\nDATABASE_URL=${url}\n`);
    const target = path.join(root, 'scripts', script);
    writeFileSync(target, readFileSync(path.join(backendRoot, 'scripts', script), 'utf8'));
    const calls = path.join(root, 'calls');
    for (const tool of ['pg_dump', 'psql', 'docker', 'curl', 'redis-cli']) {
      const record = tool.startsWith('p') ? `echo "$1" >> "${calls}"; head -c 4000 /dev/urandom | base64` : 'true';
      writeFileSync(path.join(root, 'bin', tool), `#!/bin/bash\n${record}\n`);
      chmodSync(path.join(root, 'bin', tool), 0o755);
    }
    const result = spawnSync('bash', [target], {
      cwd: root,
      encoding: 'utf8',
      env: { ...cleanEnv, PATH: `${root}/bin:${process.env.PATH}`, CLIENT_ID: 'shop', DATABASE_URL: url, BACKUP_DEST: `${root}/out` }
    });
    return {
      status: result.status,
      output: result.stdout + result.stderr,
      calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []
    };
  };

  it.each(['dr-backup-offsite.sh', 'diagnose-maintenance.sh', 'diagnose-ops-otp.sh'])(
    '%s uses an address they accept on the VPS',
    (script) => {
      const { status, output, calls } = run(script);
      expect(status, output).toBe(0);
      expect(new Set(calls)).toEqual(new Set(['postgresql://app:pw%21@127.0.0.1:5432/shop']));
    }
  );
});

describe('vps-frontend-deploy.sh', () => {
  const findCommand = (name: string): string => execFileSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();

  interface Site {
    site: string;
    run: (env?: Record<string, string>) => { status: number | null; output: string };
    read: (file: string) => string | null;
    npmCalls: () => string[];
    reloads: () => string[];
    pm2Calls: () => string[];
  }

  /** `build` runs as `npm run build`; `isHealthy` is a shell test, run in the live folder. */
  function makeSite(build: string, options: { install?: string; isHealthy?: string; firstDeploy?: boolean; isInPm2?: boolean } = {}): Site {
    const root = mkdtempSync(path.join(tmpdir(), 'frontend-deploy-'));
    tempRoots.push(root);
    const site = path.join(root, 'site');
    const bin = path.join(root, 'bin');
    mkdirSync(site);
    mkdirSync(bin);
    const write = (file: string, content: string): void => {
      mkdirSync(path.dirname(path.join(site, file)), { recursive: true });
      writeFileSync(path.join(site, file), content);
    };
    const read = (file: string): string | null => {
      const target = path.join(site, file);
      return existsSync(target) ? readFileSync(target, 'utf8') : null;
    };
    const lines = (file: string): string[] => (read(file) ?? '').split('\n').filter(Boolean);
    write('package.json', '{}');
    write('.gitignore', '/.next/\n/node_modules\n.env*\n');
    write('.env.production.local', 'CLIENT_ID=deploy-test\n');
    if (!options.firstDeploy) {
      write('.next/BUILD_ID', 'previous');
      write('node_modules/version', 'previous');
    }
    const stub = (name: string, body: string): void => {
      writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(path.join(bin, name), 0o755);
    };
    const liveState = `"$(cat '${site}/.next/BUILD_ID' 2>/dev/null)/$(cat '${site}/node_modules/version' 2>/dev/null)"`;
    // Like the real commands, each step first empties its own folder in the place where it runs.
    // At that moment it writes down what the running shop still has on disk.
    stub(
      'npm',
      `if [ "$1" = "ci" ]; then rm -rf node_modules; else rm -rf .next; fi
echo "$1 "${liveState} >> '${site}/npm-calls'
if [ "$1" = "ci" ]; then mkdir node_modules; printf new > node_modules/version; ${options.install ?? ':'}; else ${build}; fi`
    );
    stub(
      'pm2',
      `echo "$1 \${RUNNER_TRACKING_ID-unmarked}" >> '${site}/pm2-calls'
if [ "$1" = "describe" ]; then exit ${options.isInPm2 === false ? 1 : 0}; fi
if [ "$1" = "reload" ] || [ "$1" = "start" ]; then echo ${liveState} >> '${site}/reloads'; fi`
    );
    // What a cancelled job does to the script. KILL_AT is `health`, `clean-up` or the number of a rename.
    const killScript = `kill "-\${KILL_SIGNAL:-KILL}" "$(cat '${root}/pid')"`;
    stub('mv', `${findCommand('mv')} "$@"; echo >> '${root}/renames'; if [ "$(wc -l < '${root}/renames')" = "\${KILL_AT:-}" ]; then ${killScript}; fi`);
    stub(
      'rm',
      `if [ "\${KILL_AT:-}" = "clean-up" ] && [ "$2" = '${site}/.next.old' ] && grep -q new '${site}/.next/BUILD_ID'; then ${killScript}; exit; fi
${findCommand('rm')} "$@"`
    );
    stub('curl', `if [ "\${KILL_AT:-}" = "health" ]; then ${killScript}; fi; cd '${site}'; if ${options.isHealthy ?? 'true'}; then printf 200; else printf 500; fi`);
    stub('sleep', ':');
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: site, encoding: 'utf8', env: cleanEnv }).trim();
    git('init', '-q', '-b', 'main');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'x');
    git('remote', 'add', 'origin', site);
    const sha = git('rev-parse', 'HEAD');
    return {
      site,
      read,
      npmCalls: () => lines('npm-calls'),
      reloads: () => lines('reloads'),
      pm2Calls: () => lines('pm2-calls'),
      run: (env = {}) => {
        const result = spawnSync('bash', ['-c', 'echo $$ > "$0"; exec bash "$@"', path.join(root, 'pid'), frontendDeployScript, site, sha], {
          env: { ...cleanEnv, PATH: `${bin}:${process.env.PATH ?? ''}`, ...env },
          encoding: 'utf8',
          timeout: 30_000
        });
        return { status: result.status, output: `${result.stdout}${result.stderr}` };
      }
    };
  }

  const goodBuild = 'mkdir -p .next && printf new > .next/BUILD_ID';

  function expectNoLeftovers(site: string): void {
    for (const leftover of [`${site}.build`, `${site}/.next.old`, `${site}/node_modules.old`]) {
      expect(existsSync(leftover), leftover).toBe(false);
    }
  }

  it('leaves the running shop alone while it installs and builds, then swaps', () => {
    const { site, run, read, npmCalls, reloads } = makeSite(`test -f .env.production.local && ${goodBuild}`);
    const { status, output } = run();
    expect(status, output).toBe(0);
    expect(npmCalls()).toEqual(['ci previous/previous', 'run previous/previous']);
    expect(reloads()).toEqual(['new/new']);
    expect(read('.next/BUILD_ID')).toBe('new');
    expect(read('node_modules/version')).toBe('new');
    expect(read('.last-frontend-build-sha')).toBe(read('.last-frontend-deploy-sha'));
    expectNoLeftovers(site);
  });

  it.each([
    ['the install fails', goodBuild, 'exit 1'],
    ['the new build fails half way', 'mkdir .next; exit 1', ':'],
    ['the new build is incomplete', 'mkdir .next', ':']
  ])('keeps the previous build when %s', (_case, build, install) => {
    const { site, run, read, reloads } = makeSite(build, { install });
    expect(run().status).toBe(1);
    expect(read('.next/BUILD_ID')).toBe('previous');
    expect(read('node_modules/version')).toBe('previous');
    expect(reloads()).toEqual([]);
    expectNoLeftovers(site);
  });

  it('puts the previous build back when the new one does not answer', () => {
    const { site, run, read, reloads } = makeSite(goodBuild, { isHealthy: 'grep -q previous .next/BUILD_ID' });
    const { status, output } = run();
    expect(status).toBe(1);
    expect(output).toContain('runs on the previous build again');
    expect(reloads()).toEqual(['new/new', 'previous/previous']);
    expect(read('.next/BUILD_ID')).toBe('previous');
    expect(read('node_modules/version')).toBe('previous');
    expect(read('.last-frontend-build-sha')).toBeNull();
    expectNoLeftovers(site);
  });

  // The deploy before may have built in place with the script before this one, which keeps the cache in `.next`.
  it('does not keep the build cache of a new build, and puts a previous build back as it was', () => {
    const { site, run, read } = makeSite(`${goodBuild} && mkdir .next/cache && printf new > .next/cache/packages`, {
      isHealthy: '[ -z "${NO_ANSWER:-}" ] || grep -q previous .next/BUILD_ID'
    });
    mkdirSync(path.join(site, '.next/cache'));
    writeFileSync(path.join(site, '.next/cache/packages'), 'previous');
    expect(run({ NO_ANSWER: '1' }).status).toBe(1);
    expect(read('.next/BUILD_ID')).toBe('previous');
    expect(read('.next/cache/packages')).toBe('previous');

    const { status, output } = run();
    expect(status, output).toBe(0);
    expect(read('.next/BUILD_ID')).toBe('new');
    expect(existsSync(path.join(site, '.next/cache'))).toBe(false);
    expectNoLeftovers(site);
  });

  it('puts the previous build back when a deploy was cut off in the middle of the swap', () => {
    const { site, run, read, npmCalls } = makeSite('exit 1');
    renameSync(path.join(site, '.next'), path.join(site, '.next.old'));
    renameSync(path.join(site, 'node_modules'), path.join(site, 'node_modules.old'));
    mkdirSync(path.join(site, '.next'));
    writeFileSync(path.join(site, '.next/BUILD_ID'), 'interrupted');
    mkdirSync(`${site}.build`);
    expect(run().status).toBe(1);
    expect(npmCalls()[0]).toBe('ci previous/previous');
    expect(read('.next/BUILD_ID')).toBe('previous');
    expectNoLeftovers(site);
  });

  // The build of the second deploy fails, so the good build has to come from the first one.
  const failsWhenAsked = `[ -z "\${FAIL_BUILD:-}" ] && ${goodBuild}`;
  const onlyPreviousAnswers = 'grep -q previous .next/BUILD_ID';

  it.each(['TERM', 'KILL'])('puts the previous build back after a deploy got %s while the new build did not answer', (signal) => {
    const { site, run, read, reloads } = makeSite(failsWhenAsked, { isHealthy: onlyPreviousAnswers });
    run({ KILL_AT: 'health', KILL_SIGNAL: signal });
    expect(reloads()[0]).toBe('new/new');
    expect(run({ FAIL_BUILD: '1' }).status).toBe(1);
    expect(read('.next/BUILD_ID')).toBe('previous');
    expect(read('node_modules/version')).toBe('previous');
    expect(reloads()).toEqual(['new/new', 'previous/previous']);
    expectNoLeftovers(site);
  });

  // Renames 1 to 4 are the swap, 5 to 8 put the previous build back.
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('keeps the previous build and its packages together after a stop at rename %i', (rename) => {
    const { site, run, read } = makeSite(failsWhenAsked, { isHealthy: onlyPreviousAnswers });
    expect(run({ KILL_AT: String(rename) }).status).toBeNull();
    expect(run({ FAIL_BUILD: '1' }).status).toBe(1);
    expect(read('.next/BUILD_ID')).toBe('previous');
    expect(read('node_modules/version')).toBe('previous');
    expectNoLeftovers(site);
  });

  it('keeps the new build when a deploy was stopped while it removed the old one', () => {
    const { site, run, read, reloads } = makeSite(failsWhenAsked);
    expect(run({ KILL_AT: 'clean-up' }).status).toBeNull();
    expect(run({ FAIL_BUILD: '1' }).status).toBe(1);
    expect(read('.next/BUILD_ID')).toBe('new');
    expect(read('node_modules/version')).toBe('new');
    expect(reloads()).toEqual(['new/new']);
    expectNoLeftovers(site);
  });

  it('works for the first deploy, when there is no build yet', () => {
    const { site, run, read, reloads } = makeSite(goodBuild, { firstDeploy: true });
    const { status, output } = run();
    expect(status, output).toBe(0);
    expect(reloads()).toEqual(['new/new']);
    expect(read('.next/BUILD_ID')).toBe('new');
    expectNoLeftovers(site);
  });

  it('only reloads when the build is skipped', () => {
    const { run, read, npmCalls, reloads } = makeSite(goodBuild);
    const { status, output } = run({ SKIP_FRONTEND_BUILD: 'true' });
    expect(status, output).toBe(0);
    expect(npmCalls()).toEqual([]);
    expect(reloads()).toEqual(['previous/previous']);
    expect(read('.last-frontend-build-sha')).toBeNull();
  });

  // When a job ends, the GitHub runner kills every process that still carries the job's RUNNER_TRACKING_ID.
  // PM2 hands its caller's environment to the shop, and to its own daemon when it has to start one.
  it.each([
    ['a reload', {}, 0, ['describe', 'reload']],
    ['a first start', { isInPm2: false }, 0, ['describe', 'start', 'save']],
    ['a return to the previous build', { isHealthy: 'grep -q previous .next/BUILD_ID' }, 1, ['describe', 'reload', 'logs', 'reload']]
  ])('keeps the mark of the job away from PM2: %s', (_case, options, expectedStatus, commands) => {
    const { run, pm2Calls } = makeSite(goodBuild, options);
    const { status, output } = run({ RUNNER_TRACKING_ID: 'github_this-job' });
    expect(status, output).toBe(expectedStatus);
    expect(pm2Calls()).toEqual(commands.map((command) => `${command} unmarked`));
  });
});
