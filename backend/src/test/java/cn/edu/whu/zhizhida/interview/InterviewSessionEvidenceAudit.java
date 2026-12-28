package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.interview.InterviewPromptBuilder.Layout;
import cn.edu.whu.zhizhida.interview.InterviewPromptLayoutTest.Round;
import cn.edu.whu.zhizhida.interview.api.InterviewFollowUpGoals.Status;
import java.util.ArrayList;
import java.util.List;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/** 对照的是实际组装的出站消息和归档原话。批准主张、改口标记等由回放夹具给定。 */
final class InterviewSessionEvidenceAudit {
    private final JsonMapper json = new JsonMapper();
    private final ObjectNode totals = json.createObjectNode();
    private final List<Integer> requestBytes = new ArrayList<>();
    private final List<String> disputed = new ArrayList<>();
    private final List<String> separate = new ArrayList<>();

    // 只在副本上关闭夹具给定的改口标记。检查历史与新答是否实际进入同一范围的冲突判断。
    void checkCorrection(JsonNode row, Round round, JsonNode reviewed) {
        var copy = reviewed.deepCopy();
        ((ObjectNode) copy.required("fact")).put("correction", false);
        var plan = InterviewFactPlanning.plan(copy, round.pending(), round.context());
        assertThat(plan.fact().status()).isIn(Status.DISPUTED, Status.CLARIFIED);
        var ids = plan.fact().status() == Status.DISPUTED ? disputed : separate;
        ids.add(row.required("id").asString());
    }

    void check(JsonNode row, Round round, Layout layout, JsonNode cp, List<JsonNode> sent) {
        int n = round.pending().answeredCount();
        var steps = row.required("rounds");
        var current = steps.get(n - 1);
        var phase = cp.required("outputPhase").asString();
        boolean action = phase.equals("ACTION");
        boolean compact = layout == Layout.SESSION_PREFIX_V3;
        var counts = totals.withObject(layout.name()).withObject(phase);
        assertThat(current.required("round").asInt()).isEqualTo(n);
        assertThat(sent).hasSize(action ? 2 : compact ? 3 : 4);
        var text = sent.get(1).required("content").asString().split("\n本场证据目录：", 2);
        var body = json.readTree(text[0]);
        assertThat(body.required("answeredCount").asInt()).isEqualTo(n);
        assertThat(body.required("finalRound").asBoolean()).isEqualTo(n == 6);
        var turns = body.required("transcript");
        assertThat(turns.size()).isEqualTo(compact ? 2 * n : 3 * n - 1);
        for (int i = 0; i < n; i++) {
            int q = i * (compact ? 2 : 3);
            var step = steps.get(i);
            assertThat(turns.get(q).required("speaker").asString()).isEqualTo("interviewer");
            assertThat(turns.get(q + 1).required("speaker").asString()).isEqualTo("user");
            assertThat(turns.get(q).required("content")).isEqualTo(step.required("question"));
            assertThat(turns.get(q + 1).required("content")).isEqualTo(step.required("answer"));
        }
        add(counts, "requests", 1);
        add(counts, "dialoguePairs", n);
        if (compact && row.path("id").asString().equals("e01"))
            calibrate(
                    row.required("calls").get(requestBytes.size()), round, action, cp, sent, text);
        if (action) {
            var catalog = body.required("evidenceCatalog");
            assertThat(catalog.size()).isEqualTo(n);
            for (int i = 0; i < n; i++) {
                var entry = catalog.get(i);
                assertThat(entry.required("evidenceId").asString()).isEqualTo("E" + (i + 1));
                assertThat(entry.required("answerRound").asInt()).isEqualTo(i == 0 ? n : i);
            }
            var prior = json.readTree(text[1]).path("priorFacts");
            assertThat(prior.size()).isEqualTo(n == 2 ? 1 : 0);
            if (n == 2) {
                var expected = (ObjectNode) steps.get(0).required("facts").deepCopy();
                expected.remove("quote");
                assertThat(prior.get(0)).isEqualTo(expected);
                add(counts, "priorFacts", 1);
            }
            return;
        }
        var control = sent.getLast().required("content").asString();
        var answer = current.required("answer");
        var citation = cp.at("/approvedClaims/C1/citations/0");
        assertThat(citation.required("quote")).isEqualTo(answer);
        assertThat(citation.required("anchorId"))
                .isEqualTo(cp.at("/evidenceDirectory/E1/anchorId"));
        assertThat(citation.required("sourceKey").asString()).isEqualTo("answer");
        var claims = field(control, "approvedClaims");
        assertThat(claims)
                .isEqualTo(InterviewClaimBinding.describe(cp.required("approvedClaims"), false));
        assertThat(claims.at("/0/claim")).isEqualTo(answer);
        var sources = field(control, "answerSources");
        var expected = json.createArrayNode();
        for (int i = n == 6 ? 1 : n; i <= n; i++)
            expected.addObject().put("round", i).set("answer", steps.get(i - 1).required("answer"));
        assertThat(sources).isEqualTo(expected);
        add(counts, "sourceRows", sources.size());
        if (n == 6) {
            assertThat(control).containsOnlyOnce("feedback 只取表中 round=6 的回答");
            add(counts, "summaryRows", sources.size());
        } else assertThat(control).doesNotContain("feedback 只取表中");
        var routing =
                json.readTree(
                                control.lines()
                                        .filter(s -> s.startsWith("{\"finalRoundControls\":"))
                                        .findFirst()
                                        .orElseThrow())
                        .required("finalRoundControls");
        assertThat(routing.required("answeredRound").asInt()).isEqualTo(n);
        assertThat(routing.required("allowedActions")).isEqualTo(current.required("allowed"));
        if (n <= 2) {
            var fact = current.required("facts");
            var plan = cp.required("factPlan");
            var goal = plan.required("fact");
            assertThat(plan.required("routing")).isEqualTo(current.required("routing"));
            assertThat(goal.required("answerRound").asInt()).isEqualTo(n);
            assertThat(goal.required("quote")).isEqualTo(fact.required("quote"));
            assertThat(goal.required("status")).isEqualTo(fact.required("status"));
            assertThat(goal.required("id").asString())
                    .isEqualTo("FACT_" + fact.required("relation").asString());
            assertThat(goal.required("label")).isEqualTo(fact.required("subject"));
            assertThat(goal.required("condition").asString())
                    .isEqualTo(
                            fact.required("stage").asString()
                                    + "｜"
                                    + fact.required("condition").asString()
                                    + "｜"
                                    + fact.required("value").asString());
            add(counts, "boundFacts", 1);
            if (n == 1) {
                assertThat(field(control, "factPlan")).isEqualTo(plan);
                if (compact)
                    assertThat(field(control, "allowedTargetIds"))
                            .isEqualTo(
                                    json.valueToTree(plan.required("candidates").propertyNames()));
            } else {
                assertThat(control).endsWith(InterviewFactPlanning.NO_FOLLOW_UP);
                add(counts, row.required("change").asString(), 1);
            }
        } else assertThat(cp.has("factPlan")).isFalse();
        if (n > 1) assertThat(control).doesNotContain("\nfactPlan=", "\nallowedTargetIds=");
    }

    // 和预算脚本反向交叉核算。保留当前 V3 的系统段、问答和取证路由。
    // 用同题已结算的外壳、目录、生成路由和交接原长度替代夹具；保留 V3 实际交接字节变化。
    private void calibrate(
            JsonNode call,
            Round round,
            boolean action,
            JsonNode cp,
            List<JsonNode> sent,
            String[] text) {
        var trace = call.required("trace");
        int bytes =
                json.writeValueAsBytes(sent).length
                        + call.required("bytes").asInt()
                        - trace.required("bytes").asInt();
        assertThat(call.required("phase").asString()).isEqualTo(action ? "ACTION" : "FINAL");
        for (var part : trace.required("parts")) {
            var label = part.required("label").asString();
            if (action && label.equals("manifest"))
                bytes += part.required("bytes").asInt() - escaped("}\n本场证据目录：" + text[1]);
            if (!action && label.equals("agentRouting"))
                bytes +=
                        part.required("bytes").asInt()
                                - escaped(
                                        ",\"agentRouting\":"
                                                + json.readTree(text[0]).required("agentRouting"));
            if (!action && part.path("i").asInt() == 3 && label.equals("message"))
                bytes +=
                        part.required("bytes").asInt()
                                - 1
                                - json.writeValueAsBytes(cp.at("/messages/3")).length;
        }
        // 归档交接段用的是原话表旧规则，补入本次规则变化，避免把新提示算成旧版长度。
        if (!action)
            bytes +=
                    escaped(InterviewAnswerSources.render(json, round.pending(), true))
                            - escaped(InterviewAnswerSources.render(json, round.pending(), false));
        requestBytes.add(bytes);
    }

    private int escaped(String text) {
        return json.writeValueAsBytes(text).length - 2;
    }

    private JsonNode field(String control, String key) {
        String prefix = key + "=";
        var lines = control.lines().filter(s -> s.startsWith(prefix)).toList();
        assertThat(lines).as(key).hasSize(1);
        return json.readTree(lines.getFirst().substring(prefix.length()));
    }

    private static void add(ObjectNode counts, String key, int value) {
        counts.put(key, counts.path(key).asInt() + value);
    }

    void verifyTotals() {
        assertThat(disputed).containsExactlyInAnyOrder("a01", "a03", "a09", "a11");
        assertThat(separate).containsExactlyInAnyOrder("a05", "a07");
        var baseline = totals.required("FINAL_PREFIX");
        assertThat(totals.required("SESSION_PREFIX_V3")).isEqualTo(baseline);
        for (String phase : List.of("ACTION", "FINAL")) {
            assertThat(baseline.path(phase).required("requests").asInt()).isEqualTo(72);
            assertThat(baseline.path(phase).required("dialoguePairs").asInt()).isEqualTo(252);
        }
        assertThat(baseline.at("/ACTION/priorFacts").asInt()).isEqualTo(12);
        assertThat(baseline.at("/FINAL/sourceRows").asInt()).isEqualTo(132);
        assertThat(baseline.at("/FINAL/summaryRows").asInt()).isEqualTo(72);
        assertThat(baseline.at("/FINAL/boundFacts").asInt()).isEqualTo(24);
        for (String change : List.of("CORRECTION", "SUPPLEMENT"))
            assertThat(baseline.path("FINAL").required(change).asInt()).isEqualTo(6);
        System.out.println("SESSION_EVIDENCE_JSON=" + totals);
    }

    void verifyCalibration() {
        assertThat(separate).containsExactly("e01");
        // e01 与 12 场历史样本隔离。p0-v3-budget.mjs 保留旧版事前估算。
        System.out.println("SESSION_FIX_BYTES=" + requestBytes);
        assertThat(requestBytes)
                .containsExactly(
                        7055, 8414, 7630, 7704, 7697, 7858, 8177, 8060, 8617, 8230, 9064, 8874);
    }
}
