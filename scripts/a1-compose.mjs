// 从默认 Compose 解析结果派生隔离拓扑。保留服务依赖，替换所有宿主路径和固定名称。
import assert from 'node:assert/strict';
import { join } from 'node:path';

const bind = (source, target) => ({ type: 'bind', source, target, read_only: true, bind: { create_host_path: false } });
const volume = (source, target) => ({ type: 'volume', source, target });
const jre = 'eclipse-temurin:21-jre';

export function disposableCompose(model, { project, split, root, work, jar, dist, nginx }) {
  assert.match(project, /^zz-a1-[a-f0-9]{16}$/);
  assert.equal(model.name, project);
  const services = model.services;
  const apps = split ? ['backend', 'worker'] : ['backend'];
  const mq = ['mq-store-init', 'mqnamesrv', 'mqbroker', 'mqproxy', 'mqinit'];
  const expected = [...apps, ...mq, 'mysql', 'redis', 'redis-cache', 'mcp-reference', 'embedding',
    'pgvector', 'global-vector-init', 'frontend'];
  assert.deepEqual(Object.keys(services).sort(), expected.sort());
  for (const service of Object.values(services)) {
    for (const key of ['container_name', 'ports', 'volumes', 'profiles', 'build', 'restart']) delete service[key];
    service.networks = { default: {} };
    service.pull_policy = 'never';
  }
  for (const name of mq) services[name].image = 'apache/rocketmq:5.3.2';
  for (const name of ['mqbroker', 'mqproxy', 'mqinit']) {
    services[name].volumes = [bind(join(root, 'services/rocketmq'), '/dispatch')];
  }
  for (const name of ['mq-store-init', 'mqbroker']) {
    (services[name].volumes ??= []).push(volume('mq-store', '/home/rocketmq/store'));
  }
  services.mysql.volumes = [volume('mysql-data', '/var/lib/mysql')];
  services.redis.volumes = [volume('coordination', '/data')];
  const sql = (file, path) => bind(join(root, 'services/embedding', file), path);
  services.pgvector.volumes = [volume('vectors', '/var/lib/postgresql/data'),
    sql('init-vectors.sql', '/docker-entrypoint-initdb.d/01-vectors.sql'),
    sql('global-vectors.sql', '/docker-entrypoint-initdb.d/02-global-vectors.sql')];
  services['global-vector-init'].volumes = [sql('global-vectors.sql', '/global-vectors.sql')];
  Object.assign(services.embedding, {
    image: jre, volumes: [bind(join(work, 'embedding'), '/app')],
    entrypoint: ['java', '-Xmx768m', '-XX:ActiveProcessorCount=2', '-Dembedding.host=0.0.0.0',
      '-cp', '/app:/app/lib/*', 'cn.edu.whu.zhizhida.embedding.EmbeddingServer'],
    healthcheck: { test: ['CMD', 'java', '-cp', '/app', 'Healthcheck', 'http://127.0.0.1:18092/health'],
      interval: '5s', timeout: '5s', retries: 15 },
  });
  Object.assign(services['mcp-reference'], {
    image: 'public.ecr.aws/docker/library/node:22.14.0-alpine', user: 'node',
    volumes: [bind(join(root, 'services/mcp-reference'), '/app')], command: ['node', '/app/server.mjs'],
  });
  for (const name of apps) {
    const app = services[name], env = app.environment;
    assert.equal(env.AI_PROVIDER, 'mock');
    assert(!env.AI_API_KEY && !env.DEEPSEEK_API_KEY);
    assert.equal(env.RUN_DISPATCH_MODE, 'rocketmq');
    assert.equal(env.KNOWLEDGE_DISPATCH_MODE, 'rocketmq');
    assert.equal(env.INTERVIEW_RUNS_LOOP_POLICY, 'A1');
    assert.equal(env.INTERVIEW_RUNS_DECISION_PROTOCOL, 'phased-v2');
    assert.equal(env.INTERVIEW_ADAPTIVE_ROUTING_ENABLED, 'true');
    assert.equal(env.INTERVIEW_RUNS_WORKER_ENABLED, String(!split || name === 'worker'));
    assert.equal(env.SPRING_PROFILES_ACTIVE, split ? (name === 'worker' ? 'worker' : 'api') : undefined);
    // 高频合成操作只提高测试配额，保留协调 Redis、缓存和提交频控。
    Object.assign(env, { DEEPSEEK_BASE_URL: 'http://127.0.0.1:1', QUOTA_AI_PER_MINUTE: '100',
      QUOTA_AI_UNITS_PER_DAY: '1000', QUOTA_REGISTER_PER_MINUTE: '20', REDIS_SUBMISSION_LIMIT: '30' });
    Object.assign(app, {
      healthcheck: { ...app.healthcheck, start_period: '90s', retries: 8 },
      image: jre, working_dir: '/app', entrypoint: ['java', '-XX:ActiveProcessorCount=4', '-XX:TieredStopAtLevel=1', '-jar', '/app/app.jar'],
      volumes: [bind(jar, '/app/app.jar'), bind(join(work, 'embedding'), '/app/healthcheck'),
        bind(join(work, 'library'), '/app/data/global-library'), volume('control', '/app/data/global-control'),
        volume('imports', '/app/data/knowledge-imports')],
    });
  }
  Object.assign(services.frontend, {
    image: nginx, networks: { default: {}, browser: {} },
    ports: [{ host_ip: '127.0.0.1', target: 80 }],
    volumes: [bind(dist, '/usr/share/nginx/html'), bind(join(root, 'frontend/nginx.conf'), '/etc/nginx/conf.d/default.conf')],
  });
  return { name: project, services, networks: { default: { internal: true }, browser: {} },
    volumes: { 'mq-store': {}, 'mysql-data': {}, coordination: {}, vectors: {}, imports: {}, control: {} } };
}
