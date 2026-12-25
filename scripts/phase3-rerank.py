"""对冻结的全库混合 Top 30 做离线交叉编码排序，只保存编号与时延。"""
import argparse
import hashlib
import json
import math
import multiprocessing
import os
from pathlib import Path
import re
import runpy
import tempfile
import time

ROOT = Path(__file__).resolve().parents[1]
BASE = ROOT / "scripts/evaluate-reference-reranker.py"
MODEL = None


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def load_pool(folder):
    tasks = {}
    fixture = None
    hashes = {}
    for start in (0, 40, 80, 110):
        path = folder / f"rank-{start}.json"
        require(path.resolve().parent == folder, "Unexpected ranking file location")
        raw = path.read_bytes()
        hashes[path.name] = hashlib.sha256(raw).hexdigest()
        batch = json.loads(raw)
        fixture = fixture or batch["fixture"]
        require(fixture and fixture == batch["fixture"], "Mixed corpora")
        for row in batch["rows"]:
            if row["cohort"] not in ("anchor", "local"):
                continue
            key = row["id"]
            ids = row["ranks"]["hybrid"]
            require(key not in tasks and len(set(ids)) == len(ids) == 30, "Invalid candidate pool")
            require(all(type(i) is int and i > 0 for i in ids), "Expected numeric chunk ids")
            texts = []
            for i in ids:
                chunk = batch["chunks"][str(i)]
                heading = chunk["heading"] or ""
                texts.append((heading + "\n" if heading.strip() else "") + chunk["body"])
            tasks[key] = (key, row["query"], ids, texts)
    require(len(tasks) == 140, "Expected 140 positive questions")
    return tasks, hashes


def infer(task):
    global MODEL
    key, query, ids, texts = task
    if MODEL is None:
        MODEL = runpy.run_path(str(BASE))["Reranker"]()
        MODEL.score(query, texts)
    start = time.perf_counter_ns()
    scores, encoded = MODEL.score(query, texts)
    ranked = [ids[i] for i in sorted(range(len(ids)), key=lambda i: (-scores[i], i))]
    ms = (time.perf_counter_ns() - start) / 1e6
    require(len(encoded) == len(scores) == len(ids) and all(map(math.isfinite, scores)), "Invalid logits")
    return dict(id=key, rankedIds=ranked, ms=ms, overflow=sum(bool(e.overflowing) for e in encoded))


def checkpoint(output, model, tasks, rows):
    data = {"model": model, "rows": [rows[key] for key in tasks if key in rows]}
    with tempfile.NamedTemporaryFile("w", dir=output.parent, delete=False, encoding="utf-8") as tmp:
        json.dump(data, tmp, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    os.replace(tmp.name, output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    parser.add_argument("--workers", type=int, default=4, choices=range(1, 5))
    parser.add_argument("--count", type=int, default=24, help="本批最多题数，重复运行自动续跑")
    args = parser.parse_args()
    folder = args.folder.resolve(strict=True)
    require(folder.parent == ROOT / ".runtime" and re.fullmatch(r"phase3-pool-[\w-]+", folder.name),
            "Expected the project-local phase3 pool")
    require(1 <= args.count <= 140, "Invalid batch size")
    os.environ.update(TOKENIZERS_PARALLELISM="false", PYTHONDONTWRITEBYTECODE="1")
    base = runpy.run_path(str(BASE))
    setup, digest = base["SETUP"], base["digest"]
    for name, expected in setup["FILES"].items():
        require(digest(setup["MODEL_DIR"] / Path(name).name) == expected, "Reranker checksum mismatch")
    tasks, hashes = load_pool(folder)
    model = dict(repository=setup["REPOSITORY"], revision=setup["REVISION"], files=setup["FILES"],
                 poolSha256=hashes, codeSha256=digest(BASE), runnerSha256=digest(__file__),
                 provider="CPUExecutionProvider", workers=args.workers, intraOpThreads=2, interOpThreads=1,
                 batchSize=8, maxTokens=512, truncation="only_second", warmupQueriesPerWorker=1,
                 timing="Tokenization, CPU inference and stable sort; excludes queue, initialization and warmup")
    output = folder / "rerank.json"
    require(output.resolve() == output, "Unexpected output path")
    rows = {}
    if output.exists():
        previous = json.loads(output.read_bytes())
        require(model == previous["model"], "Refusing to mix different runs")
        for row in previous["rows"]:
            key = row["id"]
            require(key not in rows and sorted(row["rankedIds"]) == sorted(tasks[key][2]),
                    "Invalid checkpoint ranking")
            require(0 <= row["overflow"] <= 30 and math.isfinite(row["ms"]) and row["ms"] > 0,
                    "Invalid checkpoint measurements")
            rows[key] = row
    pending = [task for key, task in tasks.items() if key not in rows][:args.count]
    if not pending:
        print("Complete: 140/140")
        return
    print(f"Resuming at {len(rows)}/140, this batch {len(pending)}", flush=True)
    with multiprocessing.get_context("spawn").Pool(min(args.workers, len(pending))) as workers:
        results = workers.imap_unordered(infer, pending)
        deadline = time.monotonic() + 260
        for _ in pending:
            row = results.next(timeout=max(0, deadline - time.monotonic()))
            rows[row["id"]] = row
            checkpoint(output, model, tasks, rows)
            print(f"{len(rows)}/140 {row['id']} {row['ms']:.1f} ms overflow={row['overflow']}", flush=True)


if __name__ == "__main__":
    main()
