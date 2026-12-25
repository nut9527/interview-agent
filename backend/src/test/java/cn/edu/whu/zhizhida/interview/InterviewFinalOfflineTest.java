package cn.edu.whu.zhizhida.interview;

import static cn.edu.whu.zhizhida.interview.InterviewPromptLayoutTest.ANSWER;
import static cn.edu.whu.zhizhida.interview.InterviewPromptLayoutTest.DOCUMENT;
import static cn.edu.whu.zhizhida.interview.InterviewPromptLayoutTest.RETRIEVED;
import static cn.edu.whu.zhizhida.interview.InterviewPromptLayoutTest.RULE;
import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.interview.InterviewPromptBuilder.Layout;
import cn.edu.whu.zhizhida.interview.InterviewPromptLayoutTest.Round;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Action;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Level;
import java.nio.charset.StandardCharsets;
import java.util.EnumMap;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** 固定已核验的取证结果，只调用消息构造器。字符和字节是本地结构指标，不能折算为缓存命中。 */
class InterviewFinalOfflineTest {
    private static final List<Layout> LAYOUTS =
            List.of(Layout.QUALITY, Layout.SCOPED, Layout.SCOPED_PREFIX, Layout.CONTEXTUAL);
    private final InterviewPromptLayoutTest fixture = new InterviewPromptLayoutTest();
    private final JsonMapper json = new JsonMapper();

    private record Sample(String mode, Round round) {}

    private record Rendered(
            ArrayNode messages,
            String finalJson,
            String repairJson,
            String repair,
            JsonNode controls) {}

    @Test
    void compareFinalAndRepairWithTheSameDecisionsAndEvidence() {
        var rounds = fixture.rounds(ANSWER, ANSWER);
        var samples =
                List.of(
                        new Sample(
                                "FIND_FACT",
                                fixture.rounds(List.of("我记不清了。"), 3, Level.INSUFFICIENT)
                                        .getFirst()),
                        new Sample(
                                "ASK_PRACTICE",
                                fixture.rounds(List.of("我只看到了测试通过。"), 3, Level.PARTIAL).getFirst()),
                        new Sample(
                                "RECONCILE",
                                fixture.rounds(List.of("我在事务提交之前确认消息。"), 3, Level.PARTIAL)
                                        .getFirst()),
                        new Sample("TEST_BOUNDARY", rounds.getFirst()),
                        new Sample("ADVANCE_ONLY", rounds.get(1)),
                        new Sample("FINISH", rounds.getLast()));
        var report = json.createObjectNode().put("schema", "final-offline-v1").put("modelCalls", 0);
        var rows = report.putArray("scenarios");
        var models = new EnumMap<Layout, InterviewRunModel>(Layout.class);
        LAYOUTS.forEach(layout -> models.put(layout, fixture.model(layout)));
        var previous = new EnumMap<Layout, Rendered>(Layout.class);
        for (var sample : samples) {
            int round = sample.round().pending().answeredCount();
            var layouts =
                    rows.addObject()
                            .put("mode", sample.mode())
                            .put("round", round)
                            .putObject("layouts");
            var baseline = render(models.get(Layout.QUALITY), sample);
            for (var layout : LAYOUTS) {
                var current =
                        layout == Layout.QUALITY ? baseline : render(models.get(layout), sample);
                var metrics = layouts.putObject(layout.name());
                boolean sameSystem = current.messages().get(0).equals(baseline.messages().get(0));
                boolean sameUser = current.messages().get(1).equals(baseline.messages().get(1));
                metrics.put("sameSystemAsQuality", sameSystem).put("sameUserAsQuality", sameUser);
                measure(metrics, "final", current.finalJson());
                measure(metrics, "tail", current.messages().at("/2/content").asString());
                measure(metrics, "repair", current.repairJson());
                measure(metrics, "repairTail", current.repair());
                measure(
                        metrics,
                        "qualityPrefix",
                        common(baseline.finalJson(), current.finalJson()));
                measure(metrics, "retryPrefix", common(current.finalJson(), current.repairJson()));
                if (round > 1) {
                    var prior = previous.get(layout);
                    assertThat(current.messages().get(0)).isEqualTo(prior.messages().get(0));
                    measure(
                            metrics,
                            "priorRoundPrefix",
                            common(prior.finalJson(), current.finalJson()));
                }
                previous.put(layout, current);
                assertThat(sameUser).isTrue();
                if (layout != Layout.SCOPED) assertThat(sameSystem).isTrue();
                if (layout == Layout.CONTEXTUAL) {
                    assertThat(current.finalJson().length())
                            .isLessThan(baseline.finalJson().length());
                    assertThat(current.repairJson().length())
                            .isLessThan(baseline.repairJson().length());
                    var expected = (ObjectNode) baseline.controls().deepCopy();
                    expected.remove("untrustedLatestAnswer");
                    assertThat(current.controls()).isEqualTo(expected);
                }
            }
            var previousLayout = layouts.path(Layout.SCOPED_PREFIX.name());
            var candidate = layouts.path(Layout.CONTEXTUAL.name());
            for (String unit : List.of("utf16", "utf8")) {
                for (String key : List.of("final", "repair")) {
                    assertThat(candidate.path(key).path(unit).asInt())
                            .as("%s %s %s", sample.mode(), key, unit)
                            .isLessThan(previousLayout.path(key).path(unit).asInt());
                }
                if (round > 1)
                    assertThat(candidate.path("priorRoundPrefix").path(unit).asInt())
                            .as("%s priorRoundPrefix %s", sample.mode(), unit)
                            .isGreaterThanOrEqualTo(
                                    previousLayout.path("priorRoundPrefix").path(unit).asInt());
            }
        }
        System.out.println("FINAL_OFFLINE_JSON=" + report);
    }

    @Test
    void longAnswerRemainsVerbatimInTranscriptThroughRepair() {
        String answer = "补充说明".repeat(210) + "😄\r\n" + ANSWER;
        var round = fixture.rounds(List.of(answer), 3, Level.PARTIAL).getFirst();
        var sample = new Sample("FIND_FACT", round);
        var before = render(fixture.model(Layout.SCOPED_PREFIX), sample);
        var after = render(fixture.model(Layout.CONTEXTUAL), sample);
        assertThat(after.messages().get(1)).isEqualTo(before.messages().get(1));
        assertThat(after.controls()).isEqualTo(before.controls());
        assertThat(after.controls().has("untrustedLatestAnswer")).isFalse();
        var user = json.readTree(after.repairJson()).at("/1/content").asString();
        assertThat(
                        json.readTree(user.substring(0, user.indexOf("\n本场证据目录：")))
                                .at("/transcript/1/content")
                                .asString())
                .isEqualTo(answer);
    }

    @Test
    void withoutClaimBindingLatestAnswerAndAnchorRemainAvailableOnFinalAndRepair() {
        var round = fixture.rounds(List.of(ANSWER), 3, Level.PARTIAL).getFirst();
        var outputs = new EnumMap<Layout, String>(Layout.class);
        for (var layout : List.of(Layout.SCOPED_PREFIX, Layout.CONTEXTUAL)) {
            var model = fixture.model(layout);
            var cp = json.createObjectNode();
            cp.set(
                    "messages",
                    json.valueToTree(
                            model.phaseMessages(
                                    round.session(),
                                    round.pending(),
                                    round.context(),
                                    json.createObjectNode(),
                                    "ACTION")));
            cp.putArray("evidenceReview");
            model.enterFinal(cp, round.session(), round.pending(), round.context());
            var controls = fixture.controls(cp);
            assertThat(controls.path("untrustedLatestAnswer").asString()).isEqualTo(ANSWER);
            assertThat(controls.path("latestAnswerAnchorId").asString())
                    .isEqualTo(round.binding().directory().at("/E1/anchorId").asString());
            var repair =
                    model.finalRepairPrompt(
                            InterviewReviewRejected.singleQuestion(),
                            false,
                            round.pending(),
                            round.context(),
                            cp.path("evidenceReview"));
            assertThat(repair).contains(ANSWER, controls.path("latestAnswerAnchorId").asString());
            outputs.put(layout, cp.path("messages").toString() + repair);
        }
        assertThat(outputs.get(Layout.CONTEXTUAL)).isEqualTo(outputs.get(Layout.SCOPED_PREFIX));
    }

    private Rendered render(InterviewRunModel model, Sample sample) {
        var round = sample.round();
        var pending = round.pending();
        var answer = pending.turns().getLast().content();
        var cp = fixture.action(model, round);
        cp.withArray("messages").addObject().put("role", "tool").put("content", "RAW_TOOL");
        var check = json.createObjectNode().put("action", "COMPLETE");
        var checks = check.putArray("checks");
        if (!sample.mode().equals("FIND_FACT")) {
            var evidence =
                    checks.addObject()
                            .put("dimension", "TECHNICAL_CORRECTNESS")
                            .put(
                                    "status",
                                    sample.mode().equals("RECONCILE")
                                            ? "CONTRADICTED"
                                            : "SUPPORTED")
                            .put("claim", "UNVERIFIED_CLAIM")
                            .putArray("evidence");
            if (!sample.mode().equals("ASK_PRACTICE"))
                evidence.addObject().put("evidenceId", "E1").put("quote", answer);
            evidence.addObject().put("evidenceId", "E2").put("quote", RULE);
        }
        var proposal = round.binding().prepare(check);
        cp.set("approvedClaims", proposal.claims());
        cp.set("evidenceReview", proposal.action());
        cp.withArray("evidenceHistory").add(proposal.action());
        model.enterFinal(cp, round.session(), pending, round.context(), round.binding());
        var messages = cp.withArray("messages");
        var controls = fixture.controls(cp);
        var target = controls.path("followUpTarget");
        assertThat(controls.path("allowedActions"))
                .isEqualTo(json.valueToTree(round.routing().allowedActions()));
        assertThat(controls.path("allowedProbes"))
                .isEqualTo(json.valueToTree(round.routing().allowedProbes()));
        assertThat(controls.path("finalRound").asBoolean()).isEqualTo(pending.finalRound());
        var transcript = fixture.input(cp).path("transcript");
        assertThat(transcript.get(transcript.size() - 1).path("content").asString())
                .isEqualTo(answer);
        if (sample.mode().equals("ADVANCE_ONLY")) {
            assertThat(round.routing().allowedActions()).containsExactly(Action.ADVANCE);
            assertThat(target.isMissingNode()).isTrue();
        } else if (pending.finalRound()) {
            assertThat(target.isMissingNode()).isTrue();
        } else {
            assertThat(target.path("mode").asString()).isEqualTo(sample.mode());
        }
        if (sample.mode().equals("RECONCILE") || sample.mode().equals("TEST_BOUNDARY"))
            assertThat(target.path("answerAtIssue").asString()).isEqualTo(answer);
        if (target.has("condition"))
            assertThat(target.path("condition").asString()).isEqualTo(RULE);
        var tail = messages.at("/2/content").asString();
        if (sample.mode().equals("FIND_FACT")) assertThat(tail).doesNotContain(RULE);
        else assertThat(tail).contains(RULE);
        if (pending.finalRound())
            assertThat(tail).contains("finalSummary").containsSubsequence("省略", "nextQuestion");
        else assertThat(tail).contains("nextQuestion", "action");

        // 模拟一次相同的无效主张编号响应，按模型阶段与校验阶段的顺序追加两条消息。
        var repair = fixture.repair(model, round, cp);
        assertThat(repair).contains("claimIds");
        assertThat(
                        json.readTree(
                                        repair.substring(
                                                repair.lastIndexOf("{\"finalRoundControls\"")))
                                .path("finalRoundControls"))
                .isEqualTo(controls);
        ArrayNode retry = messages.deepCopy();
        retry.addObject()
                .put("role", "assistant")
                .put(
                        "content",
                        "{\"version\":\"phased-v2\",\"phase\":\"FINAL\",\"result\":{\"claimIds\":[\"C999\"]}}");
        retry.addObject().put("role", "user").put("content", repair);
        assertThat(retry.toString())
                .doesNotContain(
                        "RAW_TOOL",
                        "UNVERIFIED_CLAIM",
                        "ONLY_ACTION",
                        DOCUMENT,
                        RETRIEVED,
                        "evidenceCatalog",
                        "answerScope");
        return new Rendered(messages, messages.toString(), retry.toString(), repair, controls);
    }

    private static void measure(ObjectNode row, String key, String text) {
        row.putObject(key)
                .put("utf16", text.length())
                .put("utf8", text.getBytes(StandardCharsets.UTF_8).length);
    }

    private static String common(String a, String b) {
        int n = 0;
        while (n < a.length() && n < b.length() && a.charAt(n) == b.charAt(n)) n++;
        if (n > 0 && Character.isHighSurrogate(a.charAt(n - 1))) n--;
        return a.substring(0, n);
    }
}
