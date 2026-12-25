import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parseBranchReplayArchive, replayContextSha256 } from './branchReplayArchive.ts';

const fixture = async (name = 'Example') =>
  JSON.parse(await readFile(new URL(`./branchReplay${name}.json`, import.meta.url), 'utf8'));
const runArchive = async () => {
  const archive = await fixture();
  archive.origin = 'MOCK_RUN';
  archive.parentSessionId = 'parent';
  for (const branch of archive.branches) {
    branch.sessionId = `session-${branch.id}`;
    branch.turns.forEach((turn, index) => {
      turn.runId = `${branch.id}-${index}`;
    });
  }
  return archive;
};

test('two authored examples share a frozen prefix and cite exact excerpts', async () => {
  const cases = await Promise.all(
    ['Example', 'Paraphrase'].map(async (name) => parseBranchReplayArchive(await fixture(name))),
  );
  assert.equal(cases[0].contextSha256, cases[1].contextSha256);
  for (const archive of cases) {
    assert.equal(archive.origin, 'EXAMPLE');
    assert.deepEqual(
      archive.branches.map((b) => b.turns.length),
      [2, 2],
    );
  }
  const followUps = (archive) => archive.branches.map((b) => b.turns[0].result.followUp);
  assert.notEqual(...followUps(cases[0]));
  assert.equal(...followUps(cases[1]));
  assert.notEqual(...cases[1].branches.map((b) => b.turns[0].answer));
});

test('hash is independent of object insertion order and covers the material and history versions', async () => {
  const sample = await fixture();
  sample.shared = Object.fromEntries(Object.entries(sample.shared).reverse());
  assert.equal(await replayContextSha256(sample.shared), sample.contextSha256);
  const canonical = JSON.stringify(sample.shared, (_, v) =>
    !v || typeof v !== 'object' || Array.isArray(v)
      ? v
      : Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((key) => [key, v[key]]),
        ),
  );
  assert.equal(sample.contextSha256, createHash('sha256').update(canonical).digest('hex'));
  sample.shared.materials[0].version = 'v2';
  await assert.rejects(parseBranchReplayArchive(sample), /指纹/);
  sample.shared.materials[0].version = 'v1';
  sample.shared.historyReferences.push({ id: 'h1', version: 'v1', text: '历史观察' });
  await assert.rejects(parseBranchReplayArchive(sample), /指纹/);
});

for (const [recorded, authored] of [
  ['Mock', 'Example'],
  ['ParaphraseMock', 'Paraphrase'],
]) {
  test(`recorded ${recorded} replay matches its frozen answers and includes a trace per turn`, async () => {
    const archive = await parseBranchReplayArchive(await fixture(recorded));
    const input = await fixture(authored);
    assert.equal(archive.origin, 'MOCK_RUN');
    assert.equal(archive.caseId, input.caseId);
    assert.equal(archive.shared.question, input.shared.question);
    assert.ok(archive.shared.modelConfig);
    assert.equal(archive.shared.materials[0].text, input.shared.materials[0].text);
    for (const [index, branch] of archive.branches.entries()) {
      assert.equal(branch.status, 'SUCCEEDED');
      assert.deepEqual(
        branch.turns.map((turn) => turn.answer),
        input.branches[index].turns.map((turn) => turn.answer),
      );
      for (const turn of branch.turns) {
        assert.ok(turn.runId);
        assert.ok(turn.trace.length);
      }
    }
  });
}

test('recorded DeepSeek cases retain the frozen inputs and outcomes of every attempted turn', async () => {
  const archives = [];
  for (const [recorded, authored] of [
    ['DeepSeek', 'Example'],
    ['ParaphraseDeepSeek', 'Paraphrase'],
    ['RetestDeepSeek', 'Example'],
  ]) {
    const archive = await parseBranchReplayArchive(await fixture(recorded));
    const input = await fixture(authored);
    assert.equal(archive.origin, 'MODEL_RUN');
    assert.match(archive.shared.model, /^deepseek/i);
    assert.match(archive.shared.modelConfig, /^[a-f0-9]{64}$/);
    assert.equal(archive.caseId, input.caseId);
    assert.ok(
      archive.branches.some((branch) =>
        branch.turns.some((turn) => turn.trace.some((event) => event.includes('model.started'))),
      ),
      'the archive records model invocation',
    );
    for (const key of ['question', 'role', 'forkTurn', 'history', 'historyReferences']) {
      assert.deepEqual(archive.shared[key], input.shared[key]);
    }
    for (const source of input.shared.materials) {
      assert.deepEqual(
        archive.shared.materials.find((item) => item.id === source.id),
        source,
      );
    }
    for (const [index, branch] of archive.branches.entries()) {
      const expected = input.branches[index].turns.map((turn) => turn.answer);
      assert.deepEqual(
        branch.turns.map((turn) => turn.answer),
        expected.slice(0, branch.turns.length),
      );
      for (const turn of branch.turns) {
        const terminal =
          turn.status === 'SUCCEEDED' ? / · turn\.committed · / : / · run\.(?:failed|expired|cancelled) · /;
        assert.ok(
          turn.trace.some((event) => terminal.test(event)),
          'trace matches the recorded outcome',
        );
      }
    }
    archives.push(archive);
  }
  // Runtime configuration is captured separately for each independent provider invocation.
  for (const key of [
    'question',
    'role',
    'plan',
    'forkTurn',
    'history',
    'historyReferences',
    'materials',
    'model',
    'promptVersion',
  ]) {
    for (const archive of archives.slice(1)) assert.deepEqual(archive.shared[key], archives[0].shared[key]);
  }
  assert.equal(new Set(archives.map((archive) => archive.parentSessionId)).size, archives.length);
});

test('foreign branch answers, fabricated quotes and split Unicode characters cannot serve as evidence', async () => {
  const sample = await fixture();
  const [a, b] = sample.branches.map((branch) => branch.turns[0]);
  a.result.citations = [structuredClone(b.result.citations[0])];
  await assert.rejects(parseBranchReplayArchive(sample), /原文位置/);
  a.result.citations[0].sourceId = 'B';
  await assert.rejects(parseBranchReplayArchive(sample), /来源/);
  a.answer = '🍊已回滚';
  a.result.citations = [{ sourceId: 'answer', start: 0, end: 1, quote: a.answer.slice(0, 1) }];
  await assert.rejects(parseBranchReplayArchive(sample), /原文位置/);
  a.result.citations[0] = { sourceId: 'answer', start: 0, end: 2, quote: '🍊' };
  await parseBranchReplayArchive(sample);
});

test('question chain, snapshot, branch IDs and run IDs cannot cross branches', async () => {
  for (const [change, message] of [
    [
      ([a, b]) => {
        a.turns[1].question = b.turns[1].question;
      },
      /上一条追问/,
    ],
    [
      ([a]) => {
        a.turns[0].question += '附加条件';
      },
      /上一条追问/,
    ],
    [
      ([a]) => {
        a.contextSha256 = 'x'.repeat(64);
      },
      /指纹/,
    ],
    [
      ([a, b]) => {
        a.turns[0].runId = b.turns[0].runId;
      },
      /运行 ID/,
    ],
    [
      ([a, b]) => {
        a.sessionId = b.sessionId;
      },
      /会话 ID/,
    ],
    [
      ([a]) => {
        a.sessionId = 'parent';
      },
      /会话 ID/,
    ],
  ]) {
    const sample = await runArchive();
    change(sample.branches);
    await assert.rejects(parseBranchReplayArchive(sample), message);
  }
});

test('a failed side preserves the successful path and its own exact failure point', async () => {
  const sample = await runArchive();
  const [a, b] = sample.branches,
    retained = structuredClone(b);
  a.status = 'FAILED';
  const failed = a.turns.pop();
  delete failed.result;
  Object.assign(failed, { status: 'FAILED', error: 'RUN_BUDGET', trace: ['任务达到本次调用上限'] });
  a.turns.push(failed);
  assert.deepEqual((await parseBranchReplayArchive(sample)).branches[1], retained);
  const again = await parseBranchReplayArchive(JSON.parse(JSON.stringify(sample)));
  assert.deepEqual(again.branches[0].turns[1], failed);
  a.turns.reverse();
  await assert.rejects(parseBranchReplayArchive(sample));
});

test('example and actual provenance cannot be silently interchanged', async () => {
  const sample = await fixture();
  sample.origin = 'MOCK_RUN';
  await assert.rejects(parseBranchReplayArchive(sample), /文本/);
  const real = await runArchive();
  await parseBranchReplayArchive(real);
  real.origin = 'EXAMPLE';
  await assert.rejects(parseBranchReplayArchive(real), /示例/);
});

test('an unchanged first answer is a valid repeatability control', async () => {
  const sample = await runArchive();
  const [a, b] = sample.branches.map((branch) => branch.turns[0]);
  b.answer = a.answer;
  b.result.citations = structuredClone(a.result.citations);
  await parseBranchReplayArchive(sample);
});

test('recorded runs identify the parent and each independent child session', async () => {
  for (const removeId of [
    (s) => {
      delete s.parentSessionId;
    },
    (s) => {
      delete s.branches[0].sessionId;
    },
    (s) => {
      delete s.branches[1].sessionId;
    },
  ]) {
    const sample = await runArchive();
    removeId(sample);
    await assert.rejects(parseBranchReplayArchive(sample));
  }
});

test('limits and discriminated status reject malformed archives before display', async () => {
  for (const change of [
    (s) => {
      s.schemaVersion = 0;
    },
    (s) => {
      s.origin = 'UNKNOWN';
    },
    (s) => {
      s.branches[1].status = 'FAILED';
    },
    (s) => {
      s.branches[0].turns.pop();
    },
    (s) => {
      s.branches[0].turns[0].error = 'duplicated';
    },
    (s) => {
      s.branches[0].turns[0].result.followUp = '';
    },
    (s) => {
      s.shared.history.push({ speaker: 'candidate', content: '未来回答' });
    },
    (s) => {
      s.shared.materials.push(s.shared.materials[0]);
    },
    (s) => {
      s.shared.materials[0].text = 'x'.repeat(262145);
    },
    (s) => {
      s.branches.push(s.branches[1]);
    },
    (s) => {
      s.shared.futureBranch = s.branches[0];
    },
  ]) {
    const sample = await fixture();
    change(sample);
    await assert.rejects(parseBranchReplayArchive(sample));
  }
});
