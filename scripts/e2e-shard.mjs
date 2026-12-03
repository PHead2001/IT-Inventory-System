// CI shards each full-suite project on its own machine. Playwright shards only
// top-level projects, so a shard selects one project; the parallel project skips
// its ordering dependency because each shard owns a fresh database.
export function shardArgs(env = process.env) {
  const project = env.E2E_PROJECT ?? '';
  const shard = env.E2E_SHARD ?? '';
  if (!project && !shard) return [];
  if (!['chromium-exclusive', 'chromium-parallel'].includes(project))
    throw new Error('E2E_PROJECT must name a full-suite browser project.');
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard);
  if (!match || Number(match[1]) > Number(match[2]))
    throw new Error('E2E_SHARD must be current/total, such as 1/6.');
  return [
    '--project=' + project,
    ...(project === 'chromium-parallel' ? ['--no-deps'] : []),
    '--shard=' + shard,
    '--pass-with-no-tests',
  ];
}
