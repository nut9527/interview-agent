"""在正例的同一重排配置上补测 11 道历史资料不足题，单独保存结果。"""
import argparse
import hashlib
import json
import multiprocessing
import os
from pathlib import Path
import re
import runpy
import time

RUNNER = Path(__file__).with_name("phase3-rerank.py")
SHARED = runpy.run_path(str(RUNNER))
require = SHARED["require"]


def infer(task):
    return SHARED["infer"](task)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("folder", type=Path)
    folder = parser.parse_args().folder.resolve(strict=True)
    require(folder.parent == SHARED["ROOT"] / ".runtime" and re.fullmatch(r"phase3-pool-[\w-]+", folder.name),
            "Expected the project-local phase3 pool")
    os.environ.update(TOKENIZERS_PARALLELISM="false", PYTHONDONTWRITEBYTECODE="1")
    baseline, path, output = (folder / name for name in ("rerank.json", "rank-140.json", "rerank-negative.json"))
    require(all(p.resolve() == p for p in (baseline, path, output)), "Unexpected paths")
    positive = json.loads(baseline.read_bytes())
    model = positive["model"]
    base = runpy.run_path(str(SHARED["BASE"]))
    digest, setup = base["digest"], base["SETUP"]
    require(len(positive["rows"]) == 140 and digest(RUNNER) == model["runnerSha256"]
            and digest(SHARED["BASE"]) == model["codeSha256"], "Incomplete or incompatible positive run")
    require(model["files"] == setup["FILES"] and all(
        digest(setup["MODEL_DIR"] / Path(name).name) == expected for name, expected in model["files"].items()
    ), "Reranker checksum mismatch")
    raw = path.read_bytes()
    batch = json.loads(raw)
    anchor = folder / "rank-0.json"
    require(anchor.resolve() == anchor and digest(anchor) == model["poolSha256"][anchor.name]
            and batch["fixture"] == json.loads(anchor.read_bytes())["fixture"], "Mixed corpora")
    model.update(poolSha256={path.name: hashlib.sha256(raw).hexdigest()}, negativeRunnerSha256=digest(__file__))
    tasks = {}
    for row in batch["rows"]:
        key, ids = row["id"], row["ranks"]["hybrid"]
        require(row["cohort"] == "negative" and key not in tasks and not row["labels"]
                and len(ids) == len(set(ids)) == 30 and all(type(i) is int and i > 0 for i in ids), "Invalid pool")
        texts = []
        for i in ids:
            chunk = batch["chunks"][str(i)]
            heading = chunk["heading"] or ""
            texts.append((heading + "\n" if heading.strip() else "") + chunk["body"])
        tasks[key] = (key, row["query"], ids, texts)
    require(len(tasks) == 11, "Expected 11 historical negatives")
    rows = {}
    if output.exists():
        previous = json.loads(output.read_bytes())
        require(previous["model"] == model, "Refusing to mix runs")
        for row in previous["rows"]:
            key = row["id"]
            require(key not in rows and sorted(row["rankedIds"]) == sorted(tasks[key][2]), "Invalid checkpoint")
            rows[key] = row
    pending = [task for key, task in tasks.items() if key not in rows]
    if not pending:
        print("Complete: 11/11")
        return
    with multiprocessing.get_context("spawn").Pool(min(model["workers"], len(pending))) as workers:
        results = workers.imap_unordered(infer, pending)
        deadline = time.monotonic() + 260
        for _ in pending:
            row = results.next(timeout=max(0, deadline - time.monotonic()))
            rows[row["id"]] = row
            SHARED["checkpoint"](output, model, tasks, rows)
            print(f"{len(rows)}/11 {row['id']} {row['ms']:.1f} ms overflow={row['overflow']}", flush=True)


if __name__ == "__main__":
    main()
