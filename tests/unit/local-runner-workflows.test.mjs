import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import {
  foundationGates,
  foundationStepNames,
  workflowSourceStepPrefix,
} from '../../scripts/ci-gates.mjs';

const readWorkflow = (name) =>
  readFileSync(`.github/workflows/${name}`, 'utf8');
const ci = readWorkflow('ci.yml');
const preview = readWorkflow('preview-access.yml');
const pilot = readWorkflow('local-runner-pilot.yml');
const pilotLabel =
  "${{ format('it-inventory-pilot-{0}', github.event.pull_request.head.sha || github.sha) }}";
const hostedRunner = 'ubuntu-24.04';
// Foundation CI runs on GitHub-hosted runners. Each job keeps a fixed deadline.
const hostedJobs = Object.freeze({
  reuse_evidence: 5,
  browser: 45,
  required: 45,
  production_database: 20,
});
const browserShards = Object.freeze({
  'chromium-exclusive': 6,
  'chromium-parallel': 2,
});
const roomFlag = 'E2E_ISOLATE_ROOM';
const readyForFull =
  "(github.event_name != 'pull_request' || (toJSON(github.event.pull_request.draft) == 'false' && github.event.pull_request.state == 'open'))";
const fullOnly =
  readyForFull + " && needs.reuse_evidence.outputs.reuse != 'true'";
const profileLabels = new Set([
  'it-inventory-light',
  'it-inventory-mid',
  'it-inventory-heavy',
]);
const foundation = load(ci);
const npmSetup = foundation.jobs.required.steps.find(
  (step) => step.id === 'npm_setup',
).run;

function exerciseNpmSetup(version, probeStatus = 0, installStatus = 0) {
  const bash =
    process.platform === 'win32'
      ? join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe')
      : 'bash';
  // Exercise the real workflow shell with a function fixture; never invoke npm.
  return spawnSync(
    bash,
    [
      '--noprofile',
      '--norc',
      '-e',
      '-o',
      'pipefail',
      '-c',
      `npm() {
        if [ "$*" = '--version' ]; then
          printf '%s\\n' "$FIXTURE_NPM_VERSION"
          return "$FIXTURE_PROBE_STATUS"
        fi
        printf '%s\\n' "$*"
        return "$FIXTURE_INSTALL_STATUS"
      }
      ${npmSetup}`,
    ],
    {
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        ...process.env,
        FIXTURE_NPM_VERSION: version,
        FIXTURE_PROBE_STATUS: String(probeStatus),
        FIXTURE_INSTALL_STATUS: String(installStatus),
      },
    },
  );
}

function auditWorkflowRouting(name, source) {
  const workflow = load(source);
  if (
    !workflow?.jobs ||
    typeof workflow.jobs !== 'object' ||
    Array.isArray(workflow.jobs) ||
    Object.keys(workflow.jobs).length === 0
  )
    throw new Error(`${name}: missing job inventory`);
  if (Object.hasOwn(workflow.env ?? {}, roomFlag))
    throw new Error(`${name}: room isolation outside reviewed step`);
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    const identity = `${name}:${jobName}`;
    // A job-level reusable workflow hides its routing behind another workflow.
    // None are approved; step-level uses remains an ordinary action.
    if (!job || typeof job !== 'object' || Object.hasOwn(job, 'uses'))
      throw new Error(`${identity}: unexamined reusable workflow job`);
    if (Object.hasOwn(job.env ?? {}, roomFlag))
      throw new Error(`${identity}: room isolation outside reviewed step`);
    const roomFlagSteps = (job.steps ?? []).filter((step) =>
      Object.hasOwn(step.env ?? {}, roomFlag),
    );
    const labels = job['runs-on'];
    if (name === 'ci.yml' && Object.hasOwn(hostedJobs, jobName)) {
      if (labels !== hostedRunner)
        throw new Error(`${identity}: unapproved runs-on`);
      if (job['timeout-minutes'] !== hostedJobs[jobName])
        throw new Error(`${identity}: unapproved hosted deadline`);
      if (jobName === 'browser') {
        if (
          roomFlagSteps.length !== 1 ||
          roomFlagSteps[0].name !== 'Validate browser shard' ||
          roomFlagSteps[0].env[roomFlag] !== '1'
        )
          throw new Error(`${identity}: unapproved browser room isolation`);
        continue;
      }
      if (roomFlagSteps.length)
        throw new Error(`${identity}: room isolation outside reviewed step`);
      continue;
    }
    if (roomFlagSteps.length)
      throw new Error(`${identity}: room isolation outside reviewed step`);
    // Other workflows keep their reviewed self-hosted profiles until retired.
    if (
      !Array.isArray(labels) ||
      labels.length !== 2 ||
      labels[0] !== 'self-hosted' ||
      typeof labels[1] !== 'string'
    )
      throw new Error(`${identity}: unapproved runs-on`);
    const reviewedPilot =
      name === 'local-runner-pilot.yml' &&
      jobName === 'pilot' &&
      labels[1] === pilotLabel;
    if (!profileLabels.has(labels[1]) && !reviewedPilot)
      throw new Error(`${identity}: unapproved runs-on`);
  }
  return Object.keys(workflow.jobs).length;
}

const evaluate = (expression, github, reuse = '', browser = 'success') => {
  const body = String(expression).replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  return new Function(
    'github',
    'needs',
    'toJSON',
    'always',
    'cancelled',
    `return (${body});`,
  )(
    github,
    {
      reuse_evidence: {
        result: reuse === 'true' ? 'success' : 'skipped',
        outputs: { reuse },
      },
      browser: { result: browser },
    },
    JSON.stringify,
    () => true,
    () => false,
  );
};

describe('disposable local runner workflow contracts', () => {
  it('routes every Foundation CI job to a fixed hosted runner and keeps draft PRs uncertified', () => {
    const required = foundation.jobs.required;
    expect(foundation.on.pull_request.types).toEqual([
      'opened',
      'reopened',
      'synchronize',
      'ready_for_review',
      'converted_to_draft',
    ]);
    expect(foundation.concurrency['cancel-in-progress']).toBe(
      "${{ github.event_name == 'pull_request' }}",
    );
    expect(Object.keys(foundation.jobs)).toEqual([
      'reuse_evidence',
      'browser',
      'required',
      'production_database',
    ]);
    for (const [job, minutes] of Object.entries(hostedJobs)) {
      expect(foundation.jobs[job]['runs-on'], job).toBe(hostedRunner);
      expect(foundation.jobs[job]['timeout-minutes'], job).toBe(minutes);
    }
    const browser = foundation.jobs.browser;
    for (const pull_request of [
      { draft: true, state: 'open' },
      { state: 'open' },
      { draft: 'false', state: 'open' },
      { draft: false, state: 'closed' },
    ]) {
      const github = { event_name: 'pull_request', event: { pull_request } };
      expect(evaluate(browser.if, github)).toBe(false);
      for (const id of [
        'npm_setup',
        'install',
        'revision',
        'workflow_source_inspection',
        'workflow_source',
        'app',
        'db_start',
        'db_reset',
        'db_tests',
        'db_types',
        'browser_install',
        'e2e',
        'db_stop',
        'full_completion',
      ])
        expect(
          evaluate(required.steps.find((step) => step.id === id).if, github),
          id,
        ).toBe(false);
      expect(
        required.steps.find(
          (step) => step.run === 'node scripts/ci-required.mjs',
        ).if,
      ).toBe('always()');
    }
    const ready = {
      event_name: 'pull_request',
      event: { pull_request: { draft: false, state: 'open' } },
    };
    expect(evaluate(browser.if, ready)).toBe(true);
    expect(
      evaluate(required.steps.find((step) => step.id === 'install').if, ready),
    ).toBe(true);
    const main = { event_name: 'push', event: {} };
    expect(evaluate(browser.if, main)).toBe(true);
    expect(evaluate(browser.if, main, 'true')).toBe(false);
    expect(
      evaluate(
        required.steps.find((step) => step.id === 'install').if,
        main,
        'true',
      ),
    ).toBe(false);
  });

  it('shards each browser project across fresh machines and covers every shard once', () => {
    const browser = foundation.jobs.browser;
    expect(browser.needs).toEqual(['reuse_evidence']);
    expect(browser.if).toBe(
      '${{ always() && !cancelled() && ' + fullOnly + ' }}',
    );
    expect(browser.permissions).toEqual({ contents: 'read' });
    expect(browser.environment).toBeUndefined();
    expect(JSON.stringify(browser)).not.toContain('secrets.');
    expect(browser.strategy['fail-fast']).toBe(false);
    const entries = browser.strategy.matrix.include;
    expect(Object.keys(browser.strategy.matrix)).toEqual(['include']);
    const expected = Object.entries(browserShards).flatMap(([project, total]) =>
      Array.from({ length: total }, (_, index) => ({
        project,
        shard: `${index + 1}/${total}`,
      })),
    );
    expect(entries).toEqual(expected);
    const run = browser.steps.find((step) => step.run === 'npm run test:e2e');
    expect(run.name).toBe('Validate browser shard');
    expect(run.env).toEqual({
      E2E_PROJECT: '${{ matrix.project }}',
      E2E_SHARD: '${{ matrix.shard }}',
      [roomFlag]: '1',
    });
    const runs = browser.steps.map((step) => step.run).filter(Boolean);
    for (const command of [
      'test "$(git rev-parse HEAD)" = "$TESTED_SHA"',
      'npm ci --prefer-offline',
      'npm run db:start',
      'npm run db:reset',
      'node scripts/install-ci-browser.mjs',
      'npm run test:e2e',
      'npm run db:stop',
    ])
      expect(runs, command).toContain(command);
    expect(
      browser.steps.find((step) => step.run === 'npm run db:stop').if,
    ).toBe('always()');
    expect(
      browser.steps.find((step) => step.uses?.startsWith('actions/checkout@'))
        .with.ref,
    ).toBe('${{ env.TESTED_SHA }}');
    for (const step of browser.steps)
      if (step.run || step.uses?.startsWith('actions/checkout@'))
        expect(step['continue-on-error'], step.run).toBeUndefined();
  });

  it('requires every browser shard before the stable required check can pass', () => {
    const required = foundation.jobs.required;
    expect(required.needs).toEqual(['reuse_evidence', 'browser']);
    for (const id of ['browser_install', 'e2e']) {
      const step = required.steps.find((entry) => entry.id === id);
      expect(step.run, id).toBe('test "$BROWSER_RESULT" = success');
      expect(step.env, id).toEqual({
        BROWSER_RESULT: '${{ needs.browser.result }}',
      });
      expect(step.if, id).toBe(fullOnly);
      expect(step['continue-on-error'], id).toBeUndefined();
    }
    const bash =
      process.platform === 'win32'
        ? join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe')
        : 'bash';
    for (const [result, status] of [
      ['success', 0],
      ['failure', 1],
      ['cancelled', 1],
      ['skipped', 1],
      ['', 1],
    ]) {
      const outcome = spawnSync(
        bash,
        ['--noprofile', '--norc', '-c', 'test "$BROWSER_RESULT" = success'],
        { encoding: 'utf8', env: { ...process.env, BROWSER_RESULT: result } },
      );
      expect(outcome.status, result).toBe(status);
    }
  });

  it('pins every application Node setup to the checked-out exact version', () => {
    expect(readFileSync('.nvmrc', 'utf8').trim()).toMatch(/^\d+\.\d+\.\d+$/);
    for (const name of ['ci.yml', 'preview-access.yml', 'staging-sync.yml']) {
      const jobs = load(readWorkflow(name)).jobs;
      const setups = Object.values(jobs).flatMap((job) =>
        (job.steps ?? []).filter((step) =>
          step.uses?.startsWith('actions/setup-node@'),
        ),
      );
      expect(setups.length, name).toBeGreaterThan(0);
      for (const setup of setups) {
        expect(setup.with['node-version-file'], name).toBe('.nvmrc');
        expect(setup.with['node-version'], name).toBeUndefined();
        expect(setup.with.cache, name).toBeUndefined();
        expect(setup.with['package-manager-cache'], name).toBe(false);
      }
    }
  });

  it.each(['required', 'production_database'])(
    'retains a fresh lockfile install whenever full %s validation runs',
    (name) => {
      const steps = foundation.jobs[name].steps;
      const installs = steps.filter((step) => /^npm ci\b/.test(step.run ?? ''));
      expect(installs).toHaveLength(1);
      expect(installs[0].run).toBe('npm ci --prefer-offline');
      expect(installs[0].if).toBe(name === 'required' ? fullOnly : undefined);
      expect(installs[0]['continue-on-error']).toBeUndefined();
      expect(steps.find((step) => step.run?.includes('npm@11.11.0')).run).toBe(
        npmSetup,
      );
    },
  );

  it.each([
    ['11.11.0', 0, ''],
    ['11.10.0', 0, 'install --global npm@11.11.0\n'],
    ['', 1, 'install --global npm@11.11.0\n'],
    ['11.11.0', 1, 'install --global npm@11.11.0\n'],
  ])(
    'sets up exact npm from version %s and probe status %s',
    (version, status, output) => {
      const result = exerciseNpmSetup(version, status);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(output);
    },
  );

  it('fails npm setup when the required version cannot be installed', () => {
    const result = exerciseNpmSetup('11.10.0', 0, 23);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(23);
    expect(result.stdout).toBe('install --global npm@11.11.0\n');
  });

  it.each([
    [0, 0, 0, 0],
    [1, 0, 0, 1],
    [1, 27, 27, undefined],
  ])(
    'reuses the exact pilot image or pulls a miss (%s, %s)',
    (cachedStatus, pullStatus, status, pulls) => {
      const run = load(pilot).jobs.pilot.steps.find((step) =>
        step.run?.includes('docker pull'),
      ).run;
      const image = run.match(/image='(alpine@sha256:[a-f0-9]{64})'/)[1];
      const fragment = run.match(
        /if ! timeout 30s docker image inspect[^]*?\n\s*fi/,
      )[0];
      const bash =
        process.platform === 'win32'
          ? join(process.env.ProgramFiles, 'Git/bin/bash.exe')
          : 'bash';
      const result = spawnSync(
        bash,
        [
          '--noprofile',
          '--norc',
          '-e',
          '-o',
          'pipefail',
          '-c',
          `
      pulls=0
      timeout() { shift; "$@"; }
      docker() {
        if [ "$1" = image ]; then return "$FIXTURE_CACHED_STATUS"; fi
        if [ "$1" = pull ]; then pulls=$((pulls+1)); return "$FIXTURE_PULL_STATUS"; fi
        return 99
      }
      image='${image}'
      ${fragment}
      printf '%s' "$pulls"
    `,
        ],
        {
          encoding: 'utf8',
          timeout: 10_000,
          env: {
            ...process.env,
            FIXTURE_CACHED_STATUS: String(cachedStatus),
            FIXTURE_PULL_STATUS: String(pullStatus),
          },
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(status);
      if (pulls !== undefined) expect(result.stdout).toBe(String(pulls));
      expect(run).toContain('docker create --name "$container"');
      expect(run).toContain('docker start --attach "$container"');
      expect(run).toContain('docker rm "$container"');
    },
  );

  it('audits every job in every YAML workflow, including future files, without reusable workflow bypasses', () => {
    const workflows = readdirSync('.github/workflows').filter((name) =>
      /\.ya?ml$/i.test(name),
    );
    expect(workflows.length).toBeGreaterThan(0);
    let jobs = 0;
    for (const name of workflows)
      jobs += auditWorkflowRouting(name, readWorkflow(name));
    expect(jobs).toBeGreaterThan(0);
  });

  it.each([
    ['hosted scalar', 'runs-on: ubuntu-latest'],
    ['hosted array', 'runs-on: [ubuntu-latest, it-inventory-light]'],
    ['dynamic scalar', "runs-on: '${{ matrix.runner }}'"],
    ['dynamic profile', "runs-on: [self-hosted, '${{ inputs.runner }}']"],
    ['unapproved label', 'runs-on: [self-hosted, it-inventory-ephemeral]'],
    ['runner group', 'runs-on: {group: arbitrary, labels: it-inventory-light}'],
    ['missing routing', 'steps: []'],
    ['reusable workflow', 'uses: ./.github/workflows/ci.yml'],
    [
      'remote reusable workflow',
      'uses: owner/repo/.github/workflows/ci.yml@main',
    ],
    [
      'pilot expression outside reviewed job',
      `runs-on:\n      - self-hosted\n      - ${pilotLabel}`,
    ],
  ])('rejects a newly added workflow/job with %s', (_name, body) => {
    const futureWorkflow = `name: Newly added workflow\non: workflow_dispatch\njobs:\n  future_job:\n    ${body}\n`;
    expect(() => auditWorkflowRouting('future.yaml', futureWorkflow)).toThrow();
  });

  it('rejects a broadened hosted runner, deadline or added hosted sibling job', () => {
    expect(auditWorkflowRouting('ci.yml', ci)).toBe(4);
    for (const [from, to, error] of [
      [
        '    runs-on: ubuntu-24.04\n    timeout-minutes: 45\n    permissions:\n      contents: read\n      actions',
        '    runs-on: ubuntu-latest\n    timeout-minutes: 45\n    permissions:\n      contents: read\n      actions',
        'ci.yml:required: unapproved runs-on',
      ],
      [
        '    runs-on: ubuntu-24.04\n    timeout-minutes: 45\n    permissions:\n      contents: read\n      actions',
        '    runs-on: ubuntu-24.04\n    timeout-minutes: 120\n    permissions:\n      contents: read\n      actions',
        'ci.yml:required: unapproved hosted deadline',
      ],
      [
        '    runs-on: ubuntu-24.04\n    timeout-minutes: 20',
        '    runs-on: [self-hosted, it-inventory-light]\n    timeout-minutes: 20',
        'ci.yml:production_database: unapproved runs-on',
      ],
    ]) {
      expect(ci.split(from), from).toHaveLength(2);
      expect(() =>
        auditWorkflowRouting('ci.yml', ci.replace(from, to)),
      ).toThrow(error);
    }
    expect(() =>
      auditWorkflowRouting(
        'ci.yml',
        `${ci}  sibling:\n    runs-on: ubuntu-24.04\n    timeout-minutes: 45\n`,
      ),
    ).toThrow('ci.yml:sibling: unapproved runs-on');
    expect(() =>
      auditWorkflowRouting(
        'preview-access.yml',
        'jobs:\n  provision:\n    runs-on: ubuntu-24.04\n',
      ),
    ).toThrow('preview-access.yml:provision: unapproved runs-on');
    expect(() =>
      auditWorkflowRouting(
        'ci.yml',
        'jobs:\n  required:\n    runs-on: ubuntu-24.04\n    uses: owner/repo/.github/workflows/ci.yml@main\n',
      ),
    ).toThrow('unexamined reusable workflow job');
  });

  it('rejects a broadened room-isolation flag or a flag outside the browser shard step', () => {
    const flag = "          E2E_ISOLATE_ROOM: '1'";
    expect(ci.split(flag)).toHaveLength(2);
    expect(() =>
      auditWorkflowRouting(
        'ci.yml',
        ci.replace(flag, "          E2E_ISOLATE_ROOM: '0'"),
      ),
    ).toThrow('ci.yml:browser: unapproved browser room isolation');
    expect(() =>
      auditWorkflowRouting(
        'ci.yml',
        ci.replace('name: Validate browser shard', 'name: Other step'),
      ),
    ).toThrow('ci.yml:browser: unapproved browser room isolation');
    expect(() =>
      auditWorkflowRouting(
        'ci.yml',
        ci.replace(
          '          BROWSER_RESULT: ${{ needs.browser.result }}\n      - name: Stop',
          "          BROWSER_RESULT: ${{ needs.browser.result }}\n          E2E_ISOLATE_ROOM: '1'\n      - name: Stop",
        ),
      ),
    ).toThrow('ci.yml:required: room isolation outside reviewed step');
    expect(() =>
      auditWorkflowRouting(
        'ci.yml',
        ci.replace('  TESTED_SHA:', `  ${roomFlag}: '1'\n  TESTED_SHA:`),
      ),
    ).toThrow('ci.yml: room isolation outside reviewed step');
  });

  it('accepts fixed normal profiles for a new workflow but rejects an added hosted sibling job', () => {
    const futureWorkflow =
      'jobs:\n  future_job:\n    runs-on: [self-hosted, it-inventory-light]\n    steps:\n      - uses: actions/checkout@reviewed\n';
    expect(auditWorkflowRouting('future.yaml', futureWorkflow)).toBe(1);
    expect(() =>
      auditWorkflowRouting(
        'future.yaml',
        `${futureWorkflow}  overlooked_job:\n    runs-on: windows-latest\n`,
      ),
    ).toThrow('future.yaml:overlooked_job');
  });

  it('keeps the remaining self-hosted workflows on reviewed profiles without Actions cache', () => {
    const workflows = ['ci.yml', 'preview-access.yml'];
    const profiles = {
      reuse_evidence: 'hosted',
      browser: 'hosted',
      required: 'hosted',
      production_database: 'hosted',
      provision: 'light',
    };
    let jobs = 0;
    for (const name of workflows) {
      const workflow = readWorkflow(name);
      expect(workflow, name).not.toMatch(/\bcache:\s*npm|actions\/cache@/);
      for (const [job, body] of Object.entries(load(workflow).jobs)) {
        expect(profiles[job], `${name}:${job}`).toBeDefined();
        expect(body['runs-on'], `${name}:${job}`).toEqual(
          profiles[job] === 'hosted'
            ? hostedRunner
            : ['self-hosted', `it-inventory-${profiles[job]}`],
        );
        jobs += 1;
      }
      expect(workflow, name).not.toContain('it-inventory-ephemeral');
    }
    expect(jobs).toBe(5);
  });

  it('isolates the pilot on a SHA-specific runner label without the generic assignment', () => {
    const pilotJobs = pilot.split(/\r?\njobs:\r?\n/)[1];
    expect(pilotJobs.match(/^  [\w-]+:\s*$/gm)).toEqual(['  pilot:']);
    expect(pilotJobs.match(/^    runs-on:[\s\S]*?(?=^    \S)/gm)).toEqual([
      "    runs-on:\n      - self-hosted\n      - ${{ format('it-inventory-pilot-{0}', github.event.pull_request.head.sha || github.sha) }}\n".replaceAll(
        '\n',
        pilot.includes('\r\n') ? '\r\n' : '\n',
      ),
    ]);
    expect(pilot).not.toContain('it-inventory-ephemeral');
    expect(pilot).toContain(
      'github.event.pull_request.head.repo.full_name == github.repository',
    );
    expect(pilot).toContain(
      "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'",
    );
  });

  it('supersedes older pilot runs per PR while keeping PRs and manual main dispatches separate', () => {
    const { concurrency } = load(pilot);
    const expression = '${{ github.event.pull_request.number || github.ref }}';
    expect(concurrency).toEqual({
      group: `local-runner-pilot-${expression}`,
      'cancel-in-progress': true,
    });

    const groupFor = ({ pullRequestNumber, ref }) =>
      concurrency.group.replace(expression, String(pullRequestNumber || ref));
    expect(
      groupFor({
        pullRequestNumber: 53,
        ref: 'refs/pull/53/merge',
        headSha: 'older-head-sha',
      }),
    ).toBe(
      groupFor({
        pullRequestNumber: 53,
        ref: 'refs/pull/53/merge',
        headSha: 'newer-head-sha',
      }),
    );
    expect(
      groupFor({ pullRequestNumber: 54, ref: 'refs/pull/54/merge' }),
    ).not.toBe(groupFor({ pullRequestNumber: 53, ref: 'refs/pull/53/merge' }));
    expect(groupFor({ ref: 'refs/heads/main' })).toBe(
      'local-runner-pilot-refs/heads/main',
    );
    expect(pilot).not.toMatch(/uses:\s*actions\/checkout@|secrets\./);
  });

  it('bounds optional failure uploads without delaying or changing the required validation decision', () => {
    const steps = foundation.jobs.required.steps;
    const upload = steps.find((step) => step.id === 'failure_artifact');
    const decision = steps.find(
      (step) => step.run === 'node scripts/ci-required.mjs',
    );
    expect(upload).toMatchObject({
      if: 'failure() || cancelled()',
      'continue-on-error': true,
      'timeout-minutes': 2,
      with: { 'retention-days': 7 },
    });
    expect(decision).toBeDefined();
    expect(steps.indexOf(upload)).toBeGreaterThan(steps.indexOf(decision));
    expect(foundationGates).not.toContain('failure_artifact');
    const warning = steps[steps.indexOf(upload) + 1];
    expect(warning.if).toBe(
      "${{ always() && steps.failure_artifact.outcome == 'failure' }}",
    );
    expect(warning.run).toContain('::warning::Failure diagnostics');
  });

  it('makes only diagnostics and future-reuse inspection best-effort and preserves failing test gates', () => {
    const required = ci
      .split('  required:')[1]
      .split('  production_database:')[0];
    const artifact = required.split(
      '      - uses: actions/upload-artifact@',
    )[1];
    expect(artifact).toMatch(
      /id: failure_artifact[\s\S]*if: failure\(\) \|\| cancelled\(\)[\s\S]*continue-on-error: true/,
    );
    expect(artifact).toContain(
      "always() && steps.failure_artifact.outcome == 'failure'",
    );
    expect(artifact).toContain('::warning::Failure diagnostics');
    expect(required).toContain('run: npm run test:db');
    expect(required).not.toContain('run: npm run test:e2e');
    expect(ci.split('  browser:')[1].split('  required:')[0]).toContain(
      'run: npm run test:e2e',
    );
    expect(
      foundation.jobs.required.steps.find((step) => step.id === 'db_stop').if,
    ).toBe('${{ always() && ' + fullOnly + ' }}');
    expect(ci.match(/continue-on-error:/g)).toHaveLength(3);
    const workflow = load(ci);
    const steps = workflow.jobs.required.steps;
    const sourceInspection = steps.find(
      (step) => step.id === 'workflow_source_inspection',
    );
    const sourceMarker = steps.find((step) => step.id === 'workflow_source');
    expect(sourceInspection['continue-on-error']).toBe(true);
    expect(sourceInspection.if).toBe(fullOnly);
    expect(sourceInspection.run).toBe(
      'node scripts/ci-reuse.mjs --workflow-source',
    );
    expect(sourceMarker.if).toBe(
      fullOnly +
        " && steps.workflow_source_inspection.outcome == 'success' && steps.workflow_source_inspection.outputs.verified == 'true'",
    );
    expect(sourceMarker.name).toBe(
      workflowSourceStepPrefix + '${{ github.workflow_sha }}',
    );
    expect(sourceMarker['continue-on-error']).toBeUndefined();
    const completion = steps.find(
      (step) => step.run === 'node scripts/ci-gates.mjs',
    );
    expect(completion.if).toBe('${{ always() && ' + fullOnly + ' }}');
    for (const gate of foundationGates) {
      const step = steps.find((entry) => entry.id === gate);
      expect(step, gate).toBeDefined();
      expect(step['continue-on-error'], gate).not.toBe(true);
      expect(step.name, gate).toBe(
        gate === 'workflow_source'
          ? workflowSourceStepPrefix + '${{ github.workflow_sha }}'
          : foundationStepNames[gate],
      );
      expect(step.if, gate).toBe(
        ['checkout', 'node_setup'].includes(gate)
          ? undefined
          : gate === 'db_stop'
            ? '${{ always() && ' + fullOnly + ' }}'
            : fullOnly,
      );
      expect(completion.env['FOUNDATION_' + gate.toUpperCase()]).toBe(
        '${{ steps.' + gate + '.outcome }}',
      );
    }
    expect(
      steps.filter((step) => step.run === 'npm ci --prefer-offline'),
    ).toHaveLength(1);
    expect(steps.find((step) => step.id === 'app').run).toBe(
      'npm run validate:app',
    );
    expect(workflow.jobs.required.env).toBeUndefined();
    expect(steps.find((step) => step.id === 'app').env).toMatchObject({
      NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:1',
      APP_ENV: 'ci',
    });
    expect(steps.find((step) => step.id === 'e2e').env).toEqual({
      BROWSER_RESULT: '${{ needs.browser.result }}',
    });
    expect(workflow.jobs.required.environment).toBeUndefined();
    expect(JSON.stringify(workflow.jobs.required)).not.toContain('secrets.');
    expect(workflow.jobs.required.needs).toEqual(['reuse_evidence', 'browser']);
    expect(workflow.jobs.required.if).toBe('${{ always() && !cancelled() }}');
    const decision = steps.find(
      (step) => step.run === 'node scripts/ci-required.mjs',
    );
    expect(decision.if).toBe('always()');
    expect(steps.find((step) => step.id === 'recheck').run).toBe(
      'node scripts/ci-reuse.mjs --reverify',
    );
    expect(steps.find((step) => step.id === 'recheck').if).toBe(
      "github.event_name == 'push' && needs.reuse_evidence.outputs.reuse == 'true'",
    );
    expect(workflow.jobs.reuse_evidence.if).toBe(
      "${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}",
    );
    expect(workflow.jobs.reuse_evidence.permissions).toEqual({
      contents: 'read',
      actions: 'read',
      'pull-requests': 'read',
    });
    expect(workflow.jobs.required.permissions).toEqual(
      workflow.jobs.reuse_evidence.permissions,
    );
  });

  it('preserves exact-SHA and trusted-main secret boundaries', () => {
    expect(ci).toContain(
      'TESTED_SHA: ${{ github.event.pull_request.head.sha || github.sha }}',
    );
    expect(ci.match(/ref: \$\{\{ env\.TESTED_SHA \}\}/g)).toHaveLength(4);
    expect(
      ci.match(/test "\$\(git rev-parse HEAD\)" = "\$TESTED_SHA"/g),
    ).toHaveLength(2);
    expect(ci).toContain('environment: production-database');
    expect(ci).toContain('needs: [required]');
    expect(ci).toContain(
      "always() && github.event_name == 'push' && github.ref == 'refs/heads/main'",
    );
    expect(ci).toContain('run: test "$REQUIRED_RESULT" = success');
    expect(ci).not.toMatch(/paths(?:-ignore)?:/);
    expect(preview.match(/ref: refs\/heads\/main/g)).toHaveLength(1);
    expect(preview.match(/github.ref == 'refs\/heads\/main'/g)).toHaveLength(1);
    expect(preview).toContain('environment: preview-access');
    expect(load(preview).jobs.provision.needs).toBeUndefined();
    expect(load(preview).jobs.provision.strategy).toBeUndefined();
  });
});
