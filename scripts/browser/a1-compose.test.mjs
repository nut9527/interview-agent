import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { disposableCompose } from './a1-compose.mjs';

const opts = { project: 'zz-a1-0123456789abcdef', root: 'project', work: 'test-run',
  jar: 'build/app.jar', dist: 'dist', nginx: 'nginx:1.27-alpine' };
function fixture(split) {
  const services = {};
  for (const name of ['backend', 'frontend', 'embedding', 'mcp-reference', 'mysql', 'redis', 'redis-cache',
    'pgvector', 'global-vector-init', 'mq-store-init', 'mqnamesrv', 'mqbroker', 'mqproxy', 'mqinit', ...(split ? ['worker'] : [])]) {
    services[name] = { image: name, container_name: 'developer', ports: ['80:80'],
      volumes: [{ source: 'date' }], build: { context: '.' }, environment: {} };
  }
  const shared = { AI_PROVIDER: 'mock', RUN_DISPATCH_MODE: 'rocketmq', KNOWLEDGE_DISPATCH_MODE: 'rocketmq',
    INTERVIEW_RUNS_LOOP_POLICY: 'A1', INTERVIEW_RUNS_DECISION_PROTOCOL: 'phased-v2', INTERVIEW_ADAPTIVE_ROUTING_ENABLED: 'true' };
  services.backend.environment = { ...shared, INTERVIEW_RUNS_WORKER_ENABLED: String(!split) };
  if (split) {
    services.backend.environment.SPRING_PROFILES_ACTIVE = 'api';
    services.worker.environment = { ...shared, SPRING_PROFILES_ACTIVE: 'worker', INTERVIEW_RUNS_WORKER_ENABLED: 'true' };
  }
  return { name: opts.project, services, volumes: { shared: { external: true } } };
}

for (const split of [false, true]) test('A1 Compose isolates ports, paths, credentials and project volumes, split=' + split, () => {
  const result = disposableCompose(fixture(split), { ...opts, split });
  assert.equal(result.networks.default.internal, true);
  assert(!result.volumes.shared);
  for (const [name, service] of Object.entries(result.services)) {
    assert.equal(service.pull_policy, 'never');
    assert(!service.build && !service.container_name);
    for (const mount of service.volumes ?? []) {
      assert.notEqual(mount.source, 'date');
      if (mount.type === 'bind') assert(mount.read_only);
      else assert(Object.hasOwn(result.volumes, mount.source));
    }
    if (name === 'frontend') assert.deepEqual(service.ports, [{ host_ip: '127.0.0.1', target: 80 }]);
    else assert(!service.ports);
    if (name === 'backend' || name === 'worker') {
      assert.equal(service.environment.DEEPSEEK_BASE_URL, 'http://127.0.0.1:1');
      assert(service.volumes.some(m => m.source === join(opts.work, 'library')));
    }
  }
});
test('A1 Compose rejects wrong policy, non-mock mode, credentials and unknown services before startup', () => {
  const options = { ...opts, split: true };
  for (const change of [{ AI_PROVIDER: 'deepseek' }, { DEEPSEEK_API_KEY: 'test' }, { AI_API_KEY: 'test' },
    { INTERVIEW_RUNS_LOOP_POLICY: 'B0' }, { RUN_DISPATCH_MODE: 'database' }, { INTERVIEW_RUNS_WORKER_ENABLED: 'false' }]) {
    const model = fixture(true);
    Object.assign(model.services.worker.environment, change);
    assert.throws(() => disposableCompose(model, options));
  }
  const model = fixture(true);
  model.services.unexpected = {};
  assert.throws(() => disposableCompose(model, options));
  assert.throws(() => disposableCompose(fixture(true), { ...options, project: 'existing' }));
});
