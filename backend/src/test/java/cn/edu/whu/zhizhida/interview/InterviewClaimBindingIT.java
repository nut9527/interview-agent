package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import cn.edu.whu.zhizhida.ai.api.ModelUsage;
import cn.edu.whu.zhizhida.ai.api.ToolCallingChatClient;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentResult;
import cn.edu.whu.zhizhida.evaluation.api.DetailedAssessment;
import java.util.Map;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import tools.jackson.databind.node.ObjectNode;

/** 只替换模型传输，保留默认主张绑定、真实命令受理、Worker 校验与事务提交。 */
@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "ai.provider=deepseek", "interview.runs.worker-enabled=false",
            "interview.runs.loop-policy=A1", "interview.agent.adaptive-routing-enabled=true"
        })
class InterviewClaimBindingIT extends InterviewRunScenario {
    @MockitoBean ToolCallingChatClient client;
    @Autowired InterviewSessionRepository sessions;

    private static final String QUOTE = "我负责接口设计";
    private static final String ANSWER = QUOTE + "，联调由同事完成。";
    private static final String CLAIM = "候选人自述负责接口设计。";

    private ToolCallingChatClient.Response reply(String content) {
        return new ToolCallingChatClient.Response(
                objectMapper.createObjectNode().put("role", "assistant").put("content", content),
                "stop",
                new ModelUsage(ModelUsage.Status.REPORTED, 50L, 30L, 80L));
    }

    @ParameterizedTest
    @ValueSource(strings = {"DUPLICATE", "REVISE"})
    void invalidActionRepairCannotIssueClaimsOrReopenTools(String second) throws Exception {
        when(client.configuration())
                .thenReturn(
                        new ToolCallingChatClient.Config(
                                "claim-binding-fixture", "disabled", "v1"));
        var duplicate =
                reply(
                        """
                {"version":"phased-v2","phase":"ACTION","action":"COMPLETE","reason":"检查职责边界",
                 "checks":[{"dimension":"RESPONSIBILITY","claim":"负责接口设计","status":"SUPPORTED",
                            "evidence":[{"evidenceId":"E1","quote":"我负责接口设计"}]},
                           {"dimension":"RESPONSIBILITY","claim":"同事负责联调","status":"SUPPORTED",
                            "evidence":[{"evidenceId":"E1","quote":"联调由同事完成"}]}]}
                """);
        var revise =
                reply(
                        """
                {"version":"phased-v2","phase":"ACTION","action":"REVISE","reason":"继续核实",
                 "checks":[{"dimension":"RESPONSIBILITY","claim":"职责边界","status":"INSUFFICIENT",
                            "evidence":[],"nextAction":"查阅项目记录"}]}
                """);
        when(client.complete(any()))
                .thenReturn(
                        reply(
                                """
                        {"version":"phased-v2","phase":"ACTION","action":"COMPLETE","reason":"开场","checks":[]}
                        """),
                        reply(
                                """
                        {"version":"phased-v2","phase":"FINAL","result":{
                         "question":"你负责哪些接口工作？","questionCompetencyId":"experience"}}
                        """),
                        duplicate,
                        second.equals("REVISE") ? revise : duplicate);
        String opening = acceptStart(Map.of("targetRole", "Java 后端", "totalRounds", 6));
        runSuccessfully(opening);
        String sessionId = store.get(owner, opening).sessionId();
        var before = sessions.findById(owner, sessionId).orElseThrow();
        String id = acceptAnswer(sessionId, "repair-action", 1, ANSWER);
        run(id);
        var row = store.get(owner, id);
        assertThat(row.error()).isEqualTo("MODEL_ACTION_INVALID");
        assertThat(row.attempts()).isEqualTo(2);
        var requests = ArgumentCaptor.forClass(ToolCallingChatClient.Request.class);
        verify(client, times(4)).complete(requests.capture());
        var repair = requests.getAllValues().getLast();
        assertThat(repair.toolsAllowed()).isFalse();
        assertThat(repair.messages().getLast().path("content").asString())
                .contains("checks[0]", "checks[1]", "RESPONSIBILITY", "COMPLETE")
                .doesNotContain("我负责接口设计", "联调由同事完成");
        assertThat(sessions.findById(owner, sessionId).orElseThrow()).isEqualTo(before);
    }

    @ParameterizedTest(name = "修正后引用 {0}，首版双问 {1}")
    @org.junit.jupiter.params.provider.CsvSource({"C1,false", "C2,false", "C1,true"})
    void onlyApprovedClaimsSurviveFinalRepair(String repairedId, boolean doubleQuestion)
            throws Exception {
        when(client.configuration())
                .thenReturn(
                        new ToolCallingChatClient.Config(
                                "claim-binding-fixture", "disabled", "v1"));
        var action =
                """
                {"version":"phased-v2","phase":"ACTION","action":"COMPLETE","reason":"已核对本人职责",
                 "checks":[{"dimension":"RESPONSIBILITY","claim":"%s","status":"SUPPORTED",
                            "evidence":[{"evidenceId":"E1","quote":"%s"}]}]}
                """
                        .formatted(CLAIM, QUOTE);
        var reviewed =
                """
                {"version":"phased-v2","phase":"FINAL","result":{
                  "claimIds":["%s"],"feedback":"已说明设计职责，仍需核对交接过程。",
                  "nextQuestion":"你用什么记录核对接口交接结果？",
                  "agentDecision":{"level":"PARTIAL","evidence":"%s","gap":"缺少交接记录",
                    "action":"FOLLOW_UP","nextCompetencyId":"experience","probe":"EVIDENCE",
                    "reason":"需要核实职责范围","practice":"补充交接记录","intent":"核实交接",
                    "focus":{"dimension":"RESPONSIBILITY","scenario":"CURRENT",
                             "claimToVerify":"接口交接的职责边界","expectedEvidence":"交接记录"}}}}
                """;
        // 同维度、同方向、同一条真实引文，却把同事的职责改写成了候选人的。
        var forged = objectMapper.readTree(reviewed.formatted("C1", QUOTE));
        var item =
                ((ObjectNode) forged.path("result"))
                        .putObject("assessment")
                        .putObject("detail")
                        .put("protocolVersion", InterviewOutputContract.SPARSE_ASSESSMENT_VERSION)
                        .putArray("items")
                        .addObject()
                        .put("dimension", "RESPONSIBILITY")
                        .put("status", "OBSERVED")
                        .put("claimStatus", "SUPPORTED")
                        .put("claimText", "候选人自述负责接口设计和联调。")
                        .put("limitation", "仅为自述");
        item.putArray("citations")
                .addObject()
                .put("sourceKey", "answer")
                .put("relation", "SELF_REPORT")
                .put("quote", QUOTE)
                .put("offsetStart", 0)
                .put("offsetEnd", QUOTE.length());

        when(client.complete(any()))
                .thenReturn(
                        reply(
                                """
                        {"version":"phased-v2","phase":"ACTION","action":"COMPLETE","reason":"可以开场","checks":[]}
                        """),
                        reply(
                                """
                        {"version":"phased-v2","phase":"FINAL","result":{
                         "question":"你负责哪些接口工作？","questionCompetencyId":"experience"}}
                        """),
                        reply(action),
                        reply(
                                doubleQuestion
                                        ? reviewed.formatted("C1", QUOTE)
                                                .replace("交接结果？", "交接结果？你怎么验证接口性能？")
                                        : forged.toString()),
                        reply(reviewed.formatted(repairedId, QUOTE)));

        String opening = acceptStart(Map.of("targetRole", "Java 后端", "totalRounds", 6));
        runSuccessfully(opening);
        String sessionId = store.get(owner, opening).sessionId();
        var before = sessions.findById(owner, sessionId).orElseThrow();
        String id = acceptAnswer(sessionId, "claim-binding-answer", 1, ANSWER);
        run(id);
        var row = store.get(owner, id);
        assertThat(objectMapper.readTree(row.config()).at("/claimBinding/version").asString())
                .isEqualTo(InterviewClaimBinding.VERSION);
        assertThat(row.attempts()).isEqualTo(3);
        assertThat(row.repairs()).isEqualTo(1);
        var captured = ArgumentCaptor.forClass(ToolCallingChatClient.Request.class);
        verify(client, times(5)).complete(captured.capture());
        var requests = captured.getAllValues();
        assertThat(requests.get(1).messages().getFirst().path("content").asString())
                .contains(InterviewDecisionContract.OPENING_FINAL)
                .doesNotContain(InterviewDecisionContract.FINAL_PROMPT);
        assertThat(requests.get(2).messages().get(1).path("content").asString())
                .contains("\"evidenceId\":\"E1\"")
                .doesNotContain("citationAnchors", "assessmentSources");
        assertThat(requests.get(3).messages().getLast().path("content").asString())
                .contains("approvedClaims", "\"claimId\":\"C1\"", CLAIM);
        assertThat(requests.get(4).toolsAllowed()).isFalse();
        assertThat(requests.get(4).messages().getLast().path("content").asString())
                .contains(
                        (doubleQuestion
                                        ? InterviewReviewRejected.singleQuestion()
                                        : InterviewReviewRejected.boundClaims())
                                .repairFeedback());

        var after = sessions.findById(owner, sessionId).orElseThrow();
        if ("C2".equals(repairedId)) {
            assertThat(row.status()).isEqualTo("FAILED");
            assertThat(row.error()).isEqualTo("MODEL_OUTPUT_INVALID");
            assertThat(after.turnCount()).isEqualTo(before.turnCount());
            assertThat(after.turns()).isEqualTo(before.turns());
            assertThat(after.agent().evaluations()).isEmpty();
            return;
        }
        assertThat(row.status()).isEqualTo("SUCCEEDED");
        assertThat(after.turnCount()).isEqualTo(before.turnCount() + 1);
        assertThat(after.agent().evaluations()).hasSize(1);
        var detail = after.agent().evaluations().getFirst().assessment().detail();
        assertThat(detail.evidence()).hasSize(1);
        var evidence = detail.evidence().getFirst();
        assertThat(evidence.sourceId()).isEqualTo(sessionId + ":answer:1");
        assertThat(evidence.quote()).isEqualTo(QUOTE);
        assertThat(detail.items())
                .filteredOn(i -> i.status() == AssessmentResult.Observation.OBSERVED)
                .singleElement()
                .satisfies(
                        observed -> {
                            assertThat(observed.dimension())
                                    .isEqualTo(DetailedAssessment.Dimension.RESPONSIBILITY);
                            assertThat(observed.claim().claimText()).isEqualTo(CLAIM);
                            assertThat(observed.claim().evidenceIds())
                                    .containsExactly(evidence.evidenceId());
                        });
    }
}
