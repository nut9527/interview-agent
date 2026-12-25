package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import cn.edu.whu.zhizhida.ai.api.ModelUsage;
import cn.edu.whu.zhizhida.ai.api.ToolCallingChatClient;
import cn.edu.whu.zhizhida.interview.api.InterviewState;
import java.util.Map;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import tools.jackson.databind.node.ObjectNode;

/** 仅替换模型传输，固定检索、校验、修正与会话提交均使用真实执行路径。 */
@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "ai.provider=deepseek",
            "interview.runs.worker-enabled=false",
            "interview.runs.route=FIXED",
            "interview.runs.loop-policy=A1",
            "interview.agent.adaptive-routing-enabled=true"
        })
class InterviewFixedReviewIT extends InterviewRunScenario {
    @MockitoBean ToolCallingChatClient client;
    @Autowired InterviewSessionRepository sessions;
    @Autowired InterviewRunModel model;

    private ToolCallingChatClient.Response reply(String content) {
        return new ToolCallingChatClient.Response(
                objectMapper.createObjectNode().put("role", "assistant").put("content", content),
                "stop",
                new ModelUsage(ModelUsage.Status.REPORTED, 50L, 30L, 80L));
    }

    @ParameterizedTest
    @ValueSource(ints = {1, 6})
    void fixedRetrievalCannotAuthorizeAConclusionEvenWithAnExactQuote(int rounds) throws Exception {
        when(client.configuration())
                .thenReturn(new ToolCallingChatClient.Config("fixed-fixture", "disabled", "v1"));
        var output =
                objectMapper.readTree(
                        """
                {"version":"phased-v2","phase":"FINAL","result":{
                  "feedback":"已说明接口职责，仍需核实交接。",
                  "agentDecision":{"level":"PARTIAL","evidence":"我负责接口设计","gap":"缺少交接记录",
                    "reason":"核实职责范围","practice":"补充交接记录","intent":"核实交接",
                    "focus":{"dimension":"RESPONSIBILITY","scenario":"CURRENT",
                             "claimToVerify":"接口交接的职责边界","expectedEvidence":"交接记录"}}}}
                """);
        var result = (ObjectNode) output.path("result");
        if (rounds == 1) {
            result.put("finalSummary", "已说明设计职责，后续可补充交接记录。");
        } else {
            result.put("nextQuestion", "你用什么记录核对接口交接结果？");
            ((ObjectNode) result.path("agentDecision"))
                    .put("action", "FOLLOW_UP")
                    .put("nextCompetencyId", "experience")
                    .put("probe", "EVIDENCE");
        }
        var corrected = reply(output.toString());
        var item =
                result.putObject("assessment")
                        .putObject("detail")
                        .put("protocolVersion", InterviewOutputContract.SPARSE_ASSESSMENT_VERSION)
                        .putArray("items")
                        .addObject()
                        .put("dimension", "RESPONSIBILITY")
                        .put("status", "OBSERVED")
                        .put("claimStatus", "SUPPORTED")
                        .put("claimText", "自述负责接口设计")
                        .put("limitation", "仅为自述");
        item.putArray("citations")
                .addObject()
                .put("sourceKey", "answer")
                .put("relation", "SELF_REPORT")
                .put("quote", "我负责接口设计")
                .put("offsetStart", 0)
                .put("offsetEnd", "我负责接口设计".length());
        when(client.complete(any()))
                .thenReturn(
                        reply(
                                """
                {"version":"phased-v2","phase":"FINAL","result":{
                  "question":"你负责哪些接口工作？","questionCompetencyId":"experience"}}
                """),
                        reply(output.toString()),
                        corrected);

        String start = acceptStart(Map.of("targetRole", "Java 后端", "totalRounds", rounds));
        runSuccessfully(start);
        String sessionId = store.get(owner, start).sessionId();
        String answer = acceptAnswer(sessionId, "fixed-answer", 1, "我负责接口设计。");
        runSuccessfully(answer);
        var row = store.get(owner, answer);
        assertThat(row.route()).isEqualTo("FIXED");
        assertThat(row.tools()).isOne();
        assertThat(row.repairs()).isOne();
        assertThat(row.attempts()).isEqualTo(2);
        var config = (ObjectNode) objectMapper.readTree(row.config());
        assertThat(config.path("fixedReviewSha256").asString()).matches("[a-f0-9]{64}");
        config.remove("fixedReviewSha256");
        assertThatThrownBy(() -> model.requireConfiguration(config.toString()))
                .hasMessage("MODEL_CONFIG_CHANGED");

        var requests = ArgumentCaptor.forClass(ToolCallingChatClient.Request.class);
        verify(client, times(3)).complete(requests.capture());
        var sent = requests.getAllValues();
        assertThat(sent).allSatisfy(request -> assertThat(request.toolsAllowed()).isFalse());
        assertThat(sent.getFirst().messages().getFirst().path("content").asString())
                .doesNotContain("本轮为 FIXED");
        var initial = sent.get(1).messages();
        assertThat(initial.getFirst().path("content").asString())
                .contains(
                        "本轮为 FIXED",
                        "省略可选的 assessment",
                        "action、nextCompetencyId、probe",
                        "\"agentDecision\"",
                        "\"focus\"",
                        rounds == 1 ? "\"finalSummary\"" : "\"nextQuestion\"")
                .doesNotContain("\"assessment\"", "sparse-six-dimensions-v1", "claimIds");
        assertThat(initial.getLast().path("content").asString()).contains("应用固定检索");
        assertThat(sent.getLast().messages().getLast().path("content").asString())
                .contains("省略可选的 assessment")
                .doesNotContain("evidenceReview", "checkedConclusions", "claimIds");
        var session = sessions.findById(owner, sessionId).orElseThrow();
        assertThat(session.state())
                .isEqualTo(rounds == 1 ? InterviewState.FINISHED : InterviewState.WAITING_ANSWER);
        var assessment = session.agent().evaluations().getFirst().assessment();
        assertThat(assessment.detail()).isNull();
        assertThat(assessment.items())
                .allSatisfy(i -> assertThat(i.claim().semanticCheck()).isEqualTo("NOT_EVALUATED"));
    }
}
