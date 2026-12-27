package cn.edu.whu.zhizhida.learning.api;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.time.Instant;
import java.util.List;
import java.util.function.Supplier;

/** 供可信业务调用方按账号读取历史观察；命令只固定标识和修订号，不额外复制个人证据正文。 */
public interface PracticeMemoryAccess {
    String VERSION = "practice-memory-v1";
    String LEGACY_PAIRED_VERSION = "practice-memory-paired-v1";
    String PAIRED_HINT_VERSION = "practice-memory-paired-v2";
    String PAIRED_QUESTION_VERSION = "practice-memory-paired-v3";
    String PAIRED_VERSION = "practice-memory-paired-v4";

    record Reference(String id, long revision, String sourceSessionId, String sourceVersion) {}

    record Pair(String gapId, String retryId, String target, String relation) {}

    record Selection(
            String version,
            String executionMode,
            Instant since,
            List<String> competencies,
            List<Reference> references,
            @JsonInclude(JsonInclude.Include.NON_NULL) Pair pair) {
        public Selection(
                String version,
                String mode,
                Instant since,
                List<String> competencies,
                List<Reference> refs) {
            this(version, mode, since, competencies, refs, null);
        }

        public Selection {
            competencies = List.copyOf(competencies);
            references = List.copyOf(references);
        }

        public static Selection none() {
            return new Selection(VERSION, "", Instant.EPOCH, List.of(), List.of());
        }

        public boolean available() {
            return !references.isEmpty();
        }

        public boolean usesPairs() {
            return providesPairHints(version) || LEGACY_PAIRED_VERSION.equals(version);
        }
    }

    static boolean providesPairHints(String version) {
        return providesQuestionTask(version) || PAIRED_HINT_VERSION.equals(version);
    }

    static boolean providesQuestionTask(String version) {
        return PAIRED_VERSION.equals(version) || PAIRED_QUESTION_VERSION.equals(version);
    }

    /** 按能力与执行模式固定可用引用，并排除当前会话；功能或个性化未开启、无匹配记录时返回空选择。 */
    Selection freeze(
            long owner, List<String> competencies, String executionMode, String excludedSession);

    Selection freeze(
            long owner,
            List<String> competencies,
            String executionMode,
            String excludedSession,
            Supplier<PracticeEvidenceSource.Context> context);

    /** 复用回执或恢复检查点时重新核对权限与修订；任一引用不再可用即拒绝整次读取，不静默替换。 */
    List<LearningMemory.Observation> read(long owner, Selection selection);

    /** 必须已有事务；复核同一选择并持锁至调用方提交，失效时拒绝整次提交，此事务内不得调用模型。 */
    void lockForCommit(long owner, Selection selection);
}
