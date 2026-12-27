package cn.edu.whu.zhizhida.learning.api;

import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;

/** 由学习模块定义的证据来源接口；身份由调用方提供，不能来自模型参数。 */
public interface PracticeEvidenceSource {
    record SourceRef(long owner, String sessionId, String version) {}

    /** 提示只用于查找候选；真正的关联必须由锁定后的来源重新证明。 */
    record RetryHint(String sessionId, String originalSessionId, int originalRound) {}

    record Retry(
            String originalSessionId, int originalRound, String competencyId, String roundHash) {}

    record Target(
            int round,
            String type,
            String subjectHash,
            String valueHash,
            String status,
            String quote,
            boolean currentCompetency) {}

    record Context(
            String materialsHash,
            String topic,
            Retry retry,
            Map<Integer, String> roundHashes,
            Map<Integer, String> answerHashes,
            List<Target> targets) {
        public Context {
            roundHashes = Map.copyOf(roundHashes);
            answerHashes = Map.copyOf(answerHashes);
            targets = List.copyOf(targets);
        }
    }

    record Snapshot(SourceRef source, List<LearningMemory.Fact> facts, Context context) {
        public Snapshot(SourceRef source, List<LearningMemory.Fact> facts) {
            this(source, facts, null);
        }

        public Snapshot {
            facts = List.copyOf(facts);
        }
    }

    List<RetryHint> retryHints(
            long owner,
            List<String> competencies,
            String mode,
            Instant since,
            String excludedSession);

    /** 必须已有事务；锁定本人来源，缺失、未完成或授权已失效时返回 Optional.empty()，并发撤销也可能抛出来源失效异常。 */
    Optional<Snapshot> lock(long owner, String sessionId);

    /** 仅在成对召回和复验时额外解析材料、问答与目标，避免增加旧版投影及普通读取的开销。 */
    Optional<Snapshot> lockForPair(long owner, String sessionId);

    /** 仅供后台跨账号对账，按会话标识游标扫描；结果不代表当前授权，处理前必须再次调用 lock。 */
    List<SourceRef> scan(String afterSessionId, int limit);
}
