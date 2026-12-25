package cn.edu.whu.zhizhida.interview.execution;

import static org.assertj.core.api.Assertions.*;

import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentResult;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentResult.*;
import cn.edu.whu.zhizhida.evaluation.api.DetailedAssessment;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.InterviewTraining;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import java.time.Instant;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class ShadowReviewBoundaryTest {
    private static final String ANSWER = "前😀" + "甲".repeat(239) + "提交" + "乙".repeat(239) + "😀后";
    private static final String HASH = Sha256.hex(ANSWER);
    private static final String REF = "knowledge/doc/part";
    private static final KnowledgeSnapshot DOC =
            new KnowledgeSnapshot(
                    "doc",
                    "事务",
                    "讲义",
                    2,
                    HASH,
                    ANSWER,
                    List.of(new KnowledgeSnapshot.Excerpt("part", "事务边界", 1, 1, ANSWER)));

    private Evidence quote(
            String kind,
            String source,
            String version,
            String hash,
            int start,
            int end,
            String text,
            Validity validity) {
        return new Evidence(
                "E",
                7,
                kind,
                source,
                version,
                hash,
                Normalization.RAW_UTF16,
                start,
                end,
                text,
                Instant.EPOCH,
                validity);
    }

    private Evidence self(
            String id,
            String version,
            String hash,
            int start,
            int end,
            String text,
            Validity validity) {
        return quote("ANSWER_SELF_REPORT", id, version, hash, start, end, text, validity);
    }

    private Claim claim(ClaimStatus status, String... ids) {
        return new Claim("C", "我实现了提交逻辑", List.of(ids), status, "", "");
    }

    private InterviewSession session(Evidence evidence, Claim claim) {
        var assessment =
                new AssessmentResult(
                        "v1",
                        null,
                        "MOCK",
                        List.of(evidence),
                        List.of(
                                new AssessmentItem(
                                        Dimension.RESPONSIBILITY, Observation.OBSERVED, claim)),
                        "");
        return session(assessment, 1);
    }

    private InterviewSession session(AssessmentResult assessment, int round) {
        var evaluation =
                new InterviewAgentState.Evaluation(round, "c", null, null, null, null, assessment);
        var agent =
                new InterviewAgentState(
                        "v1",
                        "MOCK",
                        List.of(),
                        "c",
                        List.of(evaluation),
                        List.of(),
                        List.of(),
                        new InterviewTraining(
                                InterviewTraining.Topic.DATABASE, null, null, List.of(DOC)));
        return new InterviewSession(
                        "s",
                        "开发",
                        null,
                        "",
                        null,
                        2,
                        List.of(
                                new InterviewSession.InterviewTurn("assistant", "何时确认？"),
                                new InterviewSession.InterviewTurn("user", ANSWER)))
                .withAgent(agent);
    }

    @Test
    void roundAndOwnershipCannotBeInferredFromPlausibleText() {
        var valid = self("s:answer:1", HASH, HASH, 242, 244, "提交", Validity.VALID);
        var s = session(valid, claim(ClaimStatus.SUPPORTED, "E"));
        var selected = ShadowReviewCandidate.select(7, s, 1, false);
        assertThat(selected.trigger()).isEqualTo("SELF_REPORT");
        assertThat(selected.candidate().sources().getFirst().excerpt())
                .isEqualTo(ANSWER.substring(1, ANSWER.length() - 1));
        assertThat(ShadowReviewCandidate.select(8, s, 1, true)).isNull();
        assertThat(ShadowReviewCandidate.select(7, s.withAgent(null), 1, true)).isNull();
        assertThat(ShadowReviewCandidate.select(7, s, 2, true)).isNull();
        assertThat(ShadowReviewCandidate.select(7, session(null, 1), 1, true)).isNull();
        var assessment = s.agent().evaluations().getFirst().assessment();
        for (int n : List.of(0, 2))
            assertThat(ShadowReviewCandidate.select(7, session(assessment, n), n, true)).isNull();
        assertThat(ShadowReviewCandidate.select(7, session(valid, null), 1, true)).isNull();
        for (var c :
                List.of(
                        claim(ClaimStatus.INSUFFICIENT, "E"),
                        claim(ClaimStatus.SUPPORTED),
                        claim(ClaimStatus.DISPUTED, "E", "missing")))
            assertThat(ShadowReviewCandidate.select(7, session(valid, c), 1, true)).isNull();
    }

    @Test
    void invalidOffsetsRevisionsAndRevokedEvidenceNeverReachReviewer() {
        for (var e :
                List.of(
                        self("s:answer:2", HASH, HASH, 242, 244, "提交", Validity.VALID),
                        self("s:answer:1", "old", HASH, 242, 244, "提交", Validity.VALID),
                        self("s:answer:1", HASH, "old", 242, 244, "提交", Validity.VALID),
                        self("s:answer:1", HASH, HASH, -1, 1, "前", Validity.VALID),
                        self(
                                "s:answer:1",
                                HASH,
                                HASH,
                                0,
                                ANSWER.length() + 1,
                                ANSWER,
                                Validity.VALID),
                        self("s:answer:1", HASH, HASH, 242, 242, "", Validity.VALID),
                        self("s:answer:1", HASH, HASH, 242, 244, "撤销", Validity.VALID),
                        self("s:answer:1", HASH, HASH, 242, 244, "提交", Validity.REVOKED),
                        quote(
                                "KNOWLEDGE_EXCERPT",
                                REF,
                                "1@" + HASH,
                                HASH,
                                0,
                                1,
                                "前",
                                Validity.VALID),
                        quote(
                                "KNOWLEDGE_EXCERPT",
                                "other",
                                "2@" + HASH,
                                HASH,
                                0,
                                1,
                                "前",
                                Validity.VALID))) {
            assertThat(
                            ShadowReviewCandidate.select(
                                    7, session(e, claim(ClaimStatus.SUPPORTED, "E")), 1, true))
                    .as("source=%s offset=%d", e.sourceId(), e.offsetStart())
                    .isNull();
        }
    }

    @Test
    void controlSamplingCannotOverrideConflictOrMajorCorrection() {
        var ref =
                quote(
                        "KNOWLEDGE_EXCERPT",
                        REF,
                        "2@" + HASH,
                        HASH,
                        0,
                        ANSWER.length(),
                        ANSWER,
                        Validity.VALID);
        var control = session(ref, claim(ClaimStatus.SUPPORTED, "E"));
        assertThat(ShadowReviewCandidate.select(7, control, 1, false)).isNull();
        assertThat(ShadowReviewCandidate.select(7, control, 1, true).trigger())
                .isEqualTo("CONTROL");
        for (var status : List.of(ClaimStatus.DISPUTED, ClaimStatus.CONTRADICTED))
            assertThat(
                            ShadowReviewCandidate.select(
                                            7, session(ref, claim(status, "E")), 1, false)
                                    .trigger())
                    .isEqualTo("CONFLICT");
        var detail =
                new DetailedAssessment(
                        "v1",
                        null,
                        List.of(ref),
                        List.of(
                                new DetailedAssessment.Item(
                                        DetailedAssessment.Dimension.TECHNICAL_CORRECTNESS,
                                        Observation.OBSERVED,
                                        claim(ClaimStatus.CONTRADICTED, "E"),
                                        true,
                                        "",
                                        List.of())),
                        "");
        var assessed = control.agent().evaluations().getFirst().assessment().withDetail(detail);
        assertThat(ShadowReviewCandidate.select(7, session(assessed, 1), 1, true).trigger())
                .isEqualTo("MAJOR_CORRECTION");
    }

    @Test
    void verdictRequiresUniqueWholeCharacterCitationsAndIndependentReason() {
        var json = new JsonMapper();
        var text = "重复重复😀提交" + "甲".repeat(1201);
        var candidate =
                new ShadowReviewCandidate(
                        "RESPONSIBILITY",
                        "本人开发",
                        List.of(
                                new ShadowReviewCandidate.Source(
                                        "E", "ANSWER_SELF_REPORT", "v1", "提交", text)));
        var verdict = json.createObjectNode().put("status", "INSUFFICIENT").put("reason", "未说明负责人");
        var citations = verdict.putArray("citations");
        assertThat(candidate.validate(verdict).status()).isEqualTo("INSUFFICIENT");
        verdict.put("status", "SUPPORTED");
        var cite = citations.addObject().put("sourceId", "E").put("quote", "😀提交");
        assertThat(candidate.validate(verdict).status()).isEqualTo("SUPPORTED");
        for (String q :
                List.of(
                        " ",
                        "重复",
                        "甲".repeat(1201),
                        "😀提交".substring(1),
                        "重复重复😀".substring(0, 5),
                        "未出现")) {
            cite.put("quote", q);
            reject(candidate, verdict);
        }
        cite.put("quote", "提交");
        for (String reason : List.of(" ", " 本人开发 ", "提交", "理".repeat(1601)))
            reject(candidate, verdict.deepCopy().put("reason", reason));
        reject(candidate, json.createArrayNode());
        reject(candidate, verdict.deepCopy().put("extra", 1));
        reject(candidate, verdict.deepCopy().put("status", "UNKNOWN"));
        reject(candidate, verdict.deepCopy().put("reason", 1));
        reject(candidate, verdict.deepCopy().put("citations", "E"));
        for (var invalid :
                List.of(
                        cite.deepCopy().put("sourceId", "other"),
                        cite.deepCopy().put("quote", 1),
                        cite.deepCopy().put("extra", 1))) {
            var copy = verdict.deepCopy();
            copy.putArray("citations").add(invalid);
            reject(candidate, copy);
        }
        var malformed = verdict.deepCopy();
        malformed.putArray("citations").add(1);
        reject(candidate, malformed);
        citations.add(cite.deepCopy());
        reject(candidate, verdict);
        while (citations.size() < 13) citations.add(cite.deepCopy());
        reject(candidate, verdict);
    }

    private void reject(ShadowReviewCandidate candidate, tools.jackson.databind.JsonNode value) {
        assertThatThrownBy(() -> candidate.validate(value))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessage("INVALID_REVIEW");
    }
}
