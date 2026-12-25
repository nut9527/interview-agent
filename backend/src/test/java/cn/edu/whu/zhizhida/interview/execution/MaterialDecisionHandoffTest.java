package cn.edu.whu.zhizhida.interview.execution;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import cn.edu.whu.zhizhida.interview.InterviewDecisionContract;
import cn.edu.whu.zhizhida.interview.InterviewReviewRejected;
import cn.edu.whu.zhizhida.interview.InterviewSourceGuard;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState;
import cn.edu.whu.zhizhida.interview.api.InterviewMaterialAnalysisAccess.Finding;
import cn.edu.whu.zhizhida.interview.api.InterviewMaterialAnalysisAccess.Side;
import cn.edu.whu.zhizhida.interview.api.InterviewMaterialReview.Status;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.InterviewSourceAccess;
import cn.edu.whu.zhizhida.interview.api.InterviewState;
import cn.edu.whu.zhizhida.interview.api.InterviewTraining;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class MaterialDecisionHandoffTest {
    private static final Finding FINDING =
            new Finding(
                    "pair:0",
                    "CONFLICT",
                    new Side("old", 1, "ack", "收到即 ACK", "当前处理链路"),
                    new Side("current", 2, "ack", "提交后 ACK", "当前处理链路"),
                    "两段描述是否对应不同上线版本");
    private static final String ANSWER = "甲是旧版，当前线上在事务提交后 ACK。";
    private static final List<KnowledgeSnapshot> DOCUMENTS =
            List.of(
                    document("old", 1, FINDING.left().quote()),
                    document("current", 2, FINDING.right().quote()));
    private final JsonMapper json = new JsonMapper();

    @Test
    void requiresExactVersionAndSelectedEvidenceAndCanRemainOff() {
        var wrongVersion =
                new Finding(
                        "other:0",
                        FINDING.kind(),
                        new Side(
                                "old",
                                2,
                                "ack",
                                FINDING.left().quote(),
                                FINDING.left().condition()),
                        FINDING.right(),
                        FINDING.clarification());
        var handoff =
                new MaterialDecisionHandoff(
                        (owner, docs) -> {
                            assertThat(owner).isEqualTo(7);
                            assertThat(docs).isEqualTo(DOCUMENTS);
                            return List.of(wrongVersion, FINDING);
                        },
                        true);
        assertThat(handoff.select(7, session()).finding()).isEqualTo(FINDING);
        assertThat(
                        new MaterialDecisionHandoff(
                                        (owner, docs) -> {
                                            throw new AssertionError(
                                                    "Disabled experiment read producer results");
                                        },
                                        false)
                                .select(7, session()))
                .isNull();
    }

    @Test
    void checksCandidateQuoteAndCarriesClarificationIntoSubsequentTurns() {
        var frozen = new MaterialDecisionHandoff.Frozen(FINDING, null);
        var ask = check("ASK", "");
        assertThat(MaterialDecisionHandoff.review(frozen, ask, ANSWER, 1, false).status())
                .isEqualTo(Status.ASK);
        assertThat(MaterialDecisionHandoff.review(frozen, ask, ANSWER, 1, true).status())
                .isEqualTo(Status.DEFER);
        assertThat(
                        MaterialDecisionHandoff.review(
                                        frozen, check("CLARIFIED", "已按新版本上线"), ANSWER, 1, false)
                                .status())
                .isEqualTo(Status.DEFER);
        var clarified =
                MaterialDecisionHandoff.review(
                        frozen, check("CLARIFIED", ANSWER), ANSWER, 1, false);
        assertThat(clarified.status()).isEqualTo(Status.CLARIFIED);
        assertThat(clarified.answerQuote()).isEqualTo(ANSWER);
        var handoff =
                new MaterialDecisionHandoff(
                        (owner, docs) -> {
                            throw new AssertionError("Don't replace the frozen finding");
                        },
                        true);
        var original = session();
        var updated = original.withAgent(original.agent().withMaterialReview(1, clarified));
        var next = handoff.select(7, updated);
        assertThat(MaterialDecisionHandoff.review(next, ask, "失败时由 Broker 重投", 2, false))
                .isEqualTo(clarified);
    }

    @Test
    void revocationRedactsBothSidesOfAssociatedMaterialReview() {
        var access = mock(InterviewSourceAccess.class);
        when(access.unavailable(7, List.of("current", "old"))).thenReturn(List.of("old"));
        var session = session();
        var frozen = new MaterialDecisionHandoff.Frozen(FINDING, null);
        var reviewed =
                session.withAgent(
                        session.agent()
                                .withMaterialReview(
                                        1,
                                        MaterialDecisionHandoff.review(
                                                frozen,
                                                check("CLARIFIED", ANSWER),
                                                ANSWER,
                                                1,
                                                false)));
        var publicReview = new InterviewSourceGuard(access).view(7, reviewed);
        assertThat(publicReview.sourceRevoked()).isTrue();
        assertThat(publicReview.agent().evaluations().getFirst().materialReview()).isNull();
    }

    @Test
    void materialEnvelopeKeepsExistingFinalContractStrictForTheControl() {
        String input =
                """
                {"version":"phased-v2","phase":"FINAL","result":{},"materialCheck":{}}
                """;
        assertThat(
                        InterviewDecisionContract.parseMaterialFinal(json, input)
                                .path("result")
                                .isObject())
                .isTrue();
        assertThatThrownBy(() -> InterviewDecisionContract.parse(json, input, "FINAL"))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    private tools.jackson.databind.node.ObjectNode check(String status, String quote) {
        return json.createObjectNode()
                .put("findingId", FINDING.id())
                .put("status", status)
                .put("answerQuote", quote);
    }

    private static InterviewSession session() {
        var training =
                new InterviewTraining(InterviewTraining.Topic.DATABASE, null, null, DOCUMENTS);
        var agent =
                new InterviewAgentState(
                                "v",
                                "model",
                                List.of(),
                                "ack",
                                List.of(new InterviewAgentState.Evaluation(1, "ack", null)))
                        .withTraining(training);
        return new InterviewSession(
                        "fixture", "Java", null, "", InterviewState.WAITING_ANSWER, 2, List.of())
                .withAgent(agent);
    }

    private static KnowledgeSnapshot document(String id, int version, String text) {
        return new KnowledgeSnapshot(
                id,
                id,
                "",
                version,
                "",
                text,
                List.of(new KnowledgeSnapshot.Excerpt("ack", "", 1, 1, text)));
    }
}
