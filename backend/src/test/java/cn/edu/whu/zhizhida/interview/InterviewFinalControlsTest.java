package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.interview.InterviewPromptBuilder.Layout;
import cn.edu.whu.zhizhida.interview.InterviewPromptLayoutTest.Round;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.zip.GZIPInputStream;
import org.junit.jupiter.api.Test;
import org.springframework.test.util.ReflectionTestUtils;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/** 固定五轮和末问，回放实际 ACTION / FINAL 出站构造。批准引文由测试提供，不推断生成结果。 */
class InterviewFinalControlsTest {
    private final JsonMapper json = new JsonMapper();
    private final InterviewFinalPrefixTest replay = new InterviewFinalPrefixTest();
    private final InterviewPromptLayoutTest fixture = new InterviewPromptLayoutTest();
    private final InterviewRunModel model = fixture.model(Layout.SESSION_PREFIX_V3);
    private final JsonNode groups =
            json.readTree(getClass().getResourceAsStream("/p0-final-controls.json"));

    InterviewFinalControlsTest() {
        ReflectionTestUtils.setField(model, "factPlanningEnabled", true);
    }

    private ObjectNode history(JsonNode group) throws Exception {
        String name = group.required("archive").asString();
        var file = Path.of("../docs/evidence/p0-prefix", name + ".json.gz");
        try (var in = new GZIPInputStream(Files.newInputStream(file))) {
            var row = (ObjectNode) json.readTree(in).required("row");
            assertThat(row.required("id").asString()).isEqualTo("e01");
            assertThat(row.required("change").asString()).isEqualTo("CORRECTION");
            assertThat(row.at("/rounds/0/facts/value").asString()).isEqualTo("AFTER");
            assertThat(row.at("/rounds/1/facts/value").asString()).isEqualTo("BEFORE");
            ((ObjectNode) row.at("/rounds/4")).set("next", group.required("question"));
            return row;
        }
    }

    @Test
    void preserveRequiredFactsWithoutLeakingAlternativesOrLabels() throws Exception {
        int visible = 0;
        for (var group : groups) {
            var row = history(group);
            var session = replay.beforeLast(row);
            assertThat(session.turns().getLast().content())
                    .isEqualTo(group.required("question").asString());
            for (var sample : group.required("cases")) {
                String answer = sample.required("answer").asString();
                var sources = project(row, replay.round(session, answer), answer);
                assertThat(sources.size()).isEqualTo(6);
                for (var fact : sample.required("required")) {
                    assertThat(sources.at("/5/answer").asString()).contains(fact.asString());
                    visible++;
                }
            }
        }
        assertThat(visible).isEqualTo(11);
    }

    @Test
    void keepTranscriptEvenWhenTableDropsCurrentOrCorrectedAnswer() throws Exception {
        var group = groups.get(0);
        var row = history(group);
        var session = replay.beforeLast(row);
        String quote = group.at("/cases/0/answer").asString();
        String text = quote + "\"换行\n\"";
        var last = json.createObjectNode().put("round", 6).put("answer", text);
        String fits = text + "甲".repeat(1400 - 2 - last.toString().length());
        var exact = project(row, replay.round(session, fits), quote);
        assertThat(exact.toString()).hasSize(1400);
        assertThat(exact.size()).isEqualTo(1);
        assertThat(project(row, replay.round(session, fits + "乙"), quote).size()).isZero();

        // 第 2 至 6 轮恰好入表。加一字后旧答仍装得下，但不得跨过更正重用旧答。
        int prior = 0;
        for (int i = 2; i <= 5; i++) prior += rowCost(row, i);
        String withCorrection = fits.substring(0, fits.length() - prior);
        var corrected = project(row, replay.round(session, withCorrection), quote);
        assertThat(corrected.toString()).hasSize(1400);
        assertThat(corrected.size()).isEqualTo(5);
        assertThat(corrected.at("/0/round").asInt()).isEqualTo(2);
        var tail = project(row, replay.round(session, withCorrection + "乙"), quote);
        int space = 1400 - tail.toString().length();
        assertThat(space).isEqualTo(rowCost(row, 2) - 1).isGreaterThanOrEqualTo(rowCost(row, 1));
        assertThat(tail.size()).isEqualTo(4);
        assertThat(tail.at("/0/round").asInt()).isEqualTo(3);
    }

    private int rowCost(JsonNode row, int n) {
        var source = json.createObjectNode().put("round", n);
        source.set("answer", row.required("rounds").get(n - 1).required("answer"));
        return source.toString().length() + 1;
    }

    private JsonNode project(JsonNode row, Round round, String quote) {
        var cp = fixture.action(model, round).put("outputPhase", "ACTION");
        cp.set("evidenceDirectory", round.binding().directory());
        checkMessages(row, round, cp, 2);

        var action = json.createObjectNode().put("action", "COMPLETE");
        action.putArray("checks")
                .addObject()
                .put("dimension", "EVIDENCE_SUFFICIENCY")
                .put("status", "SUPPORTED")
                .put("claim", quote)
                .putArray("evidence")
                .addObject()
                .put("evidenceId", "E1")
                .put("quote", quote);
        var proposal = round.binding().prepare(action);
        cp.set("approvedClaims", proposal.claims());
        cp.set("evidenceReview", proposal.action());
        cp.withArray("evidenceHistory").add(proposal.action());
        cp.withArray("messages")
                .addObject()
                .put("role", "assistant")
                .put("content", action.toString());
        model.enterFinal(cp, round.session(), round.pending(), round.context(), round.binding());
        String control = checkMessages(row, round, cp, 3);
        assertThat(control).contains("finalSummary", "按最后一次明确更正", "未决之处保留未知");
        var sources = field(control, "answerSources");
        assertThat(field(control, "approvedClaims").at("/0/claim").asString()).isEqualTo(quote);
        if (sources.isEmpty()) {
            assertThat(control).contains("本轮过长未入表").doesNotContain("feedback 只取表中");
        } else {
            assertThat(control).containsOnlyOnce("feedback 只取表中 round=6 的回答，建议须逐字引用");
            var answers =
                    round.pending().turns().stream()
                            .filter(t -> t.speaker().equals("user"))
                            .toList();
            int n = 7 - sources.size();
            for (var source : sources) {
                assertThat(source.required("round").asInt()).isEqualTo(n);
                assertThat(source.required("answer").asString())
                        .isEqualTo(answers.get(n - 1).content());
                n++;
            }
        }
        return sources;
    }

    private JsonNode field(String control, String key) {
        return json.readTree(control.split("\n" + key + "=", 2)[1].split("\n", 2)[0]);
    }

    private String checkMessages(JsonNode row, Round round, ObjectNode cp, int count) {
        List<JsonNode> sent = json.convertValue(cp.path("messages"), new TypeReference<>() {});
        model.projectOutbound(round.session(), round.pending(), round.binding(), cp, sent);
        assertThat(sent).hasSize(count);
        String input = sent.toString();
        String answer = round.pending().turns().getLast().content();
        assertThat(input)
                .doesNotContain(
                        row.at("/rounds/5/answer").asString(),
                        row.at("/rounds/5/feedback").asString());
        for (var group : groups) {
            assertThat(input).doesNotContain(group.required("focus").asString());
            for (var other : group.required("cases")) {
                String branch = other.required("answer").asString();
                if (!answer.startsWith(branch)) assertThat(input).doesNotContain(branch);
            }
        }
        var body =
                json.readTree(sent.get(1).required("content").asString().split("\n本场证据目录：", 2)[0]);
        assertThat(body.required("answeredCount").asInt()).isEqualTo(6);
        assertThat(body.required("finalRound").asBoolean()).isTrue();
        var turns = body.required("transcript");
        assertThat(turns.size()).isEqualTo(12);
        for (int i = 0; i < 6; i++) {
            var step = row.required("rounds").get(i);
            var question = turns.get(2 * i);
            var reply = turns.get(2 * i + 1);
            assertThat(question.required("speaker").asString()).isEqualTo("interviewer");
            assertThat(reply.required("speaker").asString()).isEqualTo("user");
            assertThat(question.required("content").asString())
                    .isEqualTo(
                            i == 5
                                    ? row.at("/rounds/4/next").asString()
                                    : step.required("question").asString());
            assertThat(reply.required("content").asString())
                    .isEqualTo(i == 5 ? answer : step.required("answer").asString());
        }
        if (count == 2) {
            assertThat(body.at("/evidenceCatalog/0/answerRound").asInt()).isEqualTo(6);
            assertThat(body.at("/evidenceCatalog/0/evidenceId").asString()).isEqualTo("E1");
        }
        return sent.getLast().required("content").asString();
    }
}
