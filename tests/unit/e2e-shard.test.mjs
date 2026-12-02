import { describe, expect, it } from 'vitest';
import { shardArgs } from '../../scripts/e2e-shard.mjs';

describe('browser shard selection', () => {
  it('keeps ordinary runs unsharded', () => {
    expect(shardArgs({})).toEqual([]);
  });

  it('shards one full-suite project and drops only the parallel ordering dependency', () => {
    expect(
      shardArgs({ E2E_PROJECT: 'chromium-exclusive', E2E_SHARD: '2/6' }),
    ).toEqual([
      '--project=chromium-exclusive',
      '--shard=2/6',
      '--pass-with-no-tests',
    ]);
    expect(
      shardArgs({ E2E_PROJECT: 'chromium-parallel', E2E_SHARD: '1/2' }),
    ).toEqual([
      '--project=chromium-parallel',
      '--no-deps',
      '--shard=1/2',
      '--pass-with-no-tests',
    ]);
  });

  it.each([
    [{ E2E_SHARD: '1/6' }],
    [{ E2E_PROJECT: 'chromium-exclusive' }],
    [{ E2E_PROJECT: 'chromium', E2E_SHARD: '1/6' }],
    [{ E2E_PROJECT: 'chromium-parallel', E2E_SHARD: '3/2' }],
    [{ E2E_PROJECT: 'chromium-parallel', E2E_SHARD: '0/2' }],
    [{ E2E_PROJECT: 'chromium-parallel', E2E_SHARD: '1/2 --grep x' }],
  ])('rejects an incomplete or malformed shard %j', (env) => {
    expect(() => shardArgs(env)).toThrow();
  });
});
