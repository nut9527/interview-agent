package cn.edu.whu.zhizhida.interview;

import tools.jackson.databind.JsonNode;

/** 只投影服务端确认的追问范围，不把引文、观察文本或标识拼入指令。 */
final class PracticeQuestion {
    private PracticeQuestion() {}

    private static final String RULE =
            "\n只约束 FOLLOW_UP 的 nextQuestion，历史不作评分依据。只提一个具体问题，用一个问号结尾。"
                    + "业务对象和操作沿用本轮回答原词，不能把笼统的动作改成更具体的业务行为。"
                    + "未说明的做法、故障或结果只能求证或明确假设，不能断言已发生、已定位或已解决。";
    private static final String CURRENT = "本轮没有可直接沿用的成对明细，只依据当前问答追问尚未核实的处理或验证，不套用其他任务的手段和结论。";

    static String task(JsonNode cp, String competency, int round) {
        var pair = cp.path("pairedEvidence");
        if (!pair.isObject() || !pair.equals(cp.at("/practiceMemory/pair"))) return RULE + CURRENT;
        String gap = pair.path("gapId").asString("");
        String retry = pair.path("retryId").asString("");
        if (gap.isBlank() || retry.isBlank() || gap.equals(retry)) return RULE + CURRENT;
        boolean original = false, later = false;
        for (var ref : cp.path("memoryUses")) {
            if (ref.path("usedAtRound").asInt(-1) != round
                    || !competency.equals(ref.path("competencyId").asString(""))) continue;
            String id = ref.path("observationId").asString("");
            original |= gap.equals(id);
            later |= retry.equals(id);
        }
        if (!original || !later) return RULE + CURRENT;
        String topic =
                switch (pair.path("target").asString("")) {
                    case "FACT_ORDER" -> "操作先后顺序";
                    case "FACT_BOUNDARY" -> "临界值是否包含";
                    case "FACT_VERSION" -> "实际使用的版本";
                    case "RETRY_ROUND" -> "前后自述的差异";
                    default -> "";
                };
        if (topic.isEmpty()) return RULE + CURRENT;
        String task =
                switch (pair.path("relation").asString("")) {
                    case "CLARIFICATION_CANDIDATE" ->
                            "复练已说明" + topic + "。不要再问这一点，也不要要求复述。改问尚未交代的失败风险如何防范或怎样验证。";
                    case "DISPUTED" -> "关于" + topic + "有分歧。不选边，不假设用户曾做错。先中性核对当前适用的说法，本轮已澄清则只问验证依据。";
                    case "NEW_SELF_REPORT" -> "复练补充了自述，跳过已说明的步骤，只核实仍缺的证据。";
                    default -> "";
                };
        if (task.isEmpty()) return RULE + CURRENT;
        String order =
                "FACT_ORDER".equals(pair.path("target").asString(""))
                        ? switch (pair.path("relation").asString("")) {
                            case "CLARIFICATION_CANDIDATE" ->
                                    "沿用复练中两个动作的原词和先后，假设前一步成功、后一步未完成，询问如何发现或处置。不得颠倒已说明的顺序。";
                            case "DISPUTED" -> "沿用两次自述中两个具体动作的原词，直接问当前哪个在前、哪个在后。不能把某一步换成涵盖整个流程的泛称。";
                            default -> "";
                        }
                        : "";
        return RULE + "仅对同项目、同任务、同条件适用。" + task + order;
    }
}
