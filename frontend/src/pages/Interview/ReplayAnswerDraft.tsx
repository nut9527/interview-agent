import { useState } from 'react';
import { Button, Input } from 'antd';
import type { BranchReplayArchive } from './branchReplayArchive';
import styles from './ReplayAnswerDraft.module.css';

export default function ReplayAnswerDraft({ archive }: { archive: BranchReplayArchive }) {
  const branch = archive.branches.find((item) => item.id === 'B');
  const [first, setFirst] = useState(branch?.turns[0]?.answer ?? '');
  const [second, setSecond] = useState(branch?.turns[1]?.answer ?? '');
  const canExport = first.trim().length > 0 && second.trim().length > 0;

  function exportAnswers() {
    if (!canExport) return;
    const file = new Blob([JSON.stringify({ B: [first.trim(), second.trim()] }, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(file);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'branch-replay-answers.json';
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <details className={styles.draft}>
      <summary>从首轮换个答法</summary>
      <p>保留共同问题和答法 A，为 B 准备两轮新回答。第二轮的实际问题会随首次回答重新生成。</p>
      <label htmlFor="replay-first-answer">B 的首轮回答</label>
      <Input.TextArea
        id="replay-first-answer"
        value={first}
        maxLength={8000}
        autoSize={{ minRows: 2, maxRows: 8 }}
        onChange={(event) => setFirst(event.target.value)}
      />
      <label htmlFor="replay-second-answer">B 的第二轮预设回答</label>
      <Input.TextArea
        id="replay-second-answer"
        value={second}
        maxLength={8000}
        autoSize={{ minRows: 2, maxRows: 8 }}
        onChange={(event) => setSecond(event.target.value)}
      />
      <Button type="primary" onClick={exportAnswers} disabled={!canExport}>
        导出两轮回答
      </Button>
      <p>将文件放到项目根目录，在该目录运行下面的命令。完成后用「打开本地归档」查看新结果。</p>
      <code>node scripts/generate-branch-replay.mjs --answers branch-replay-answers.json</code>
    </details>
  );
}
