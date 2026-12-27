package cn.edu.whu.zhizhida.interview;

import cn.edu.whu.zhizhida.ai.api.ChatInput;
import cn.edu.whu.zhizhida.common.StructuredOutput;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentReference;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState;
import cn.edu.whu.zhizhida.interview.api.InterviewDifficulty;
import cn.edu.whu.zhizhida.interview.api.InterviewSession.InterviewTurn;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.function.Consumer;
import tools.jackson.core.JacksonException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** 面试模型的纯提示词构造逻辑。 */
public final class InterviewPromptBuilder {
    enum Layout {
        LEGACY,
        RULES,
        PREFIX,
        RECOVERY,
        HYBRID,
        QUALITY,
        SCOPED,
        SCOPED_PREFIX,
        CONTEXTUAL,
        HISTORY,
        FINAL_PREFIX,
        ROUND_PREFIX,
        RULES_PREFIX,
        FACT_PREFIX,
        SESSION_PREFIX,
        SESSION_PREFIX_V3;

        boolean roundHistory() {
            return this == FINAL_PREFIX || actionHistory();
        }

        boolean actionHistory() {
            return this == ROUND_PREFIX || rulesFirst();
        }

        boolean rulesFirst() {
            return this == RULES_PREFIX || this == FACT_PREFIX || sessionPrefix();
        }

        boolean sessionPrefix() {
            return this == SESSION_PREFIX || this == SESSION_PREFIX_V3;
        }

        boolean contextual() {
            return this == CONTEXTUAL || this == HISTORY;
        }

        boolean scoped() {
            return this == SCOPED || this == SCOPED_PREFIX || contextual();
        }

        boolean qualityControls() {
            return this == QUALITY || scoped();
        }

        boolean separatePhases() {
            return this == HYBRID || roundHistory() || qualityControls();
        }

        Layout actionLayout() {
            return separatePhases() ? LEGACY : this;
        }

        Layout finalLayout() {
            if (this == HISTORY) return HISTORY;
            return separatePhases() ? RECOVERY : this;
        }

        boolean recoveryFinal() {
            return finalLayout() == RECOVERY || finalLayout() == HISTORY;
        }
    }

    private static final int MAX_INPUT_CHARS = 30000;

    private static String normalizeNullable(String value) {
        return value == null ? "" : value.trim();
    }

    private final ObjectMapper objectMapper;
    private final InterviewPromptTemplates templates;

    public InterviewPromptBuilder(ObjectMapper objectMapper) {
        this(objectMapper, InterviewPromptTemplates.defaults());
    }

    InterviewPromptBuilder(ObjectMapper objectMapper, InterviewPromptTemplates templates) {
        this.objectMapper = Objects.requireNonNull(objectMapper);
        this.templates = Objects.requireNonNull(templates);
    }

    /** context 兼容普通材料文本和 InterviewAgentContext.encode 的带前缀 JSON 封装。 */
    public ChatInput openingInput(String targetRole, String context, String reason) {
        ObjectNode input = objectMapper.createObjectNode();
        input.put("targetRole", targetRole.trim());
        var agent = putContext(input, context, InterviewAgentContext.decode(context));
        putRepairFeedback(input, reason);
        return new ChatInput(
                templates.get("opening")
                        + (agent ? templates.get("agent") : "")
                        + ("adaptive-v1"
                                        .equals(
                                                input.path("agentRouting")
                                                        .path("strategy")
                                                        .asString())
                                ? templates.get("adaptiveRouting")
                                : "")
                        + (input.path("untrustedEvidence").has("knowledgeReferences")
                                ? templates.get("knowledgeOpening")
                                : "")
                        + InterviewOutputContract.prompt(true, agent, false, planning(input))
                        + (reason == null ? "" : templates.get("repair")),
                agent ? boundedInput(input) : input.toString(),
                0.55,
                600);
    }

    public ChatInput reviewInput(
            String targetRole,
            String context,
            List<InterviewTurn> transcript,
            int answeredCount,
            boolean finalRound,
            String reason) {
        return reviewInput(
                targetRole, context, transcript, answeredCount, finalRound, reason, false);
    }

    ChatInput reviewInput(
            String targetRole,
            String context,
            List<InterviewTurn> transcript,
            int answeredCount,
            boolean finalRound,
            String reason,
            boolean runAssessment) {
        var agentContext = InterviewAgentContext.decode(context);
        var references =
                agentContext == null || agentContext.checkpoint() == null
                        ? List.<AssessmentReference>of()
                        : InterviewAssessmentSources.references(
                                0, agentContext.checkpoint().training());
        return reviewInput(
                targetRole,
                context,
                agentContext,
                transcript,
                answeredCount,
                finalRound,
                reason,
                references,
                runAssessment && templates.bundled(),
                null,
                false,
                Layout.LEGACY);
    }

    ChatInput reviewInput(
            String targetRole,
            String context,
            List<InterviewTurn> transcript,
            int answeredCount,
            boolean finalRound,
            String reason,
            List<AssessmentReference> references) {
        return reviewInput(
                targetRole,
                context,
                InterviewAgentContext.decode(context),
                transcript,
                answeredCount,
                finalRound,
                reason,
                references,
                false,
                null,
                false,
                Layout.LEGACY);
    }

    ChatInput boundReviewInput(
            String targetRole,
            String context,
            List<InterviewTurn> transcript,
            int answeredCount,
            boolean finalRound,
            Consumer<ObjectNode> binding,
            Layout layout) {
        return reviewInput(
                targetRole,
                context,
                InterviewAgentContext.decode(context),
                transcript,
                answeredCount,
                finalRound,
                null,
                List.of(),
                false,
                Objects.requireNonNull(binding),
                false,
                layout);
    }

    ChatInput fixedReviewInput(
            String targetRole,
            String context,
            List<InterviewTurn> transcript,
            int answeredCount,
            boolean finalRound) {
        return reviewInput(
                targetRole,
                context,
                InterviewAgentContext.decode(context),
                transcript,
                answeredCount,
                finalRound,
                null,
                List.of(),
                false,
                null,
                true,
                Layout.LEGACY);
    }

    private ChatInput reviewInput(
            String targetRole,
            String context,
            InterviewAgentContext agentContext,
            List<InterviewTurn> transcript,
            int answeredCount,
            boolean finalRound,
            String reason,
            List<AssessmentReference> references,
            boolean sparseAssessment,
            Consumer<ObjectNode> binding,
            boolean fixedReview,
            Layout layout) {
        ObjectNode input = objectMapper.createObjectNode();
        input.put("targetRole", targetRole);
        var agent = putContext(input, context, agentContext);
        input.put("answeredCount", answeredCount);
        input.put("finalRound", finalRound);
        input.set("transcript", objectMapper.valueToTree(transcript));
        String assessmentPrompt = "";
        if (binding != null) {
            binding.accept(input);
        } else if (!fixedReview) {
            input.put("citationProtocol", InterviewCitationAnchors.VERSION);
            input.set(
                    "citationAnchors",
                    objectMapper.valueToTree(
                            InterviewCitationAnchors.catalog(transcript, references)));
            for (var anchor : input.path("citationAnchors")) {
                // 最新回答已完整保留在 transcript；避免最坏 JSON 转义时复制正文耗尽输入预算。
                if (anchor.path("sourceKey").asString().equals("answer")) {
                    ((ObjectNode) anchor).remove("content");
                    ((ObjectNode) anchor).put("contentPath", "transcript 中最新 user 的完整 content");
                }
            }
            if (agent) {
                assessmentPrompt =
                        sparseAssessment
                                ? InterviewOutputContract.SPARSE_ASSESSMENT_PROMPT
                                : templates.get("assessment");
                var catalog =
                        ((ObjectNode) input.path("untrustedEvidence"))
                                .putArray("assessmentSources");
                for (var source : references)
                    catalog.addObject()
                            .put("sourceKey", source.key())
                            .put("sourceType", source.sourceType())
                            .put("sourceVersion", source.version())
                            .put("sha256", source.sha256())
                            .put("content", source.text());
            }
        }
        putRepairFeedback(input, reason);
        boolean stable = agent && binding != null && layout != Layout.LEGACY;
        String routing =
                !agent
                        ? ""
                        : stable
                                ? templates
                                        .get("routing")
                                        .formatted(
                                                "agentRouting.allowedActions 中的一项",
                                                "agentRouting.allowedProbes")
                                : templates
                                        .get("routing")
                                        .formatted(
                                                input.at("/agentRouting/allowedActions"),
                                                input.at("/agentRouting/allowedProbes"));
        return new ChatInput(
                templates.get("review")
                        + (agent ? templates.get("agent") : "")
                        + assessmentPrompt
                        + ("adaptive-v1"
                                        .equals(
                                                input.path("agentRouting")
                                                        .path("strategy")
                                                        .asString())
                                ? templates.get("adaptiveRouting")
                                : "")
                        + routing
                        + (stable
                                ? InterviewOutputContract.boundRoundPrompt(planning(input))
                                : fixedReview
                                        ? InterviewOutputContract.fixedReviewPrompt(
                                                agent, finalRound, planning(input))
                                        : InterviewOutputContract.prompt(
                                                false,
                                                agent,
                                                finalRound,
                                                planning(input),
                                                sparseAssessment,
                                                binding != null))
                        + (reason == null ? "" : templates.get("repair")),
                !agent
                        ? input.toString()
                        : stable && (layout == Layout.PREFIX || layout.recoveryFinal())
                                ? prefixInput(input, layout)
                                : boundedInput(input),
                0.35,
                agent ? 2000 : 1400);
    }

    // 先按原规则截断和校验。变更只影响出站投影，不改变检查点、原始引文或历史回放。
    private String prefixInput(ObjectNode input, Layout layout) {
        for (var turn : input.path("transcript")) ((ObjectNode) turn).remove("requestId");
        return orderHistory(input, boundedInput(input), layout);
    }

    // 普通面试保留取证对话。仅重排 ACTION 实际发送过的副本，不能用重建后的目录补回已裁剪的证据。
    String finalPrefix(String bounded) {
        return roundPrefix(bounded, null);
    }

    // 布尔开关与条件提示必须同时生效。添加开关后超限时，调用方沿用原本的分轮提示。
    String roundPrefix(String bounded, Boolean factRequired) {
        var input = objectMapper.readTree(bounded);
        String fallback = factRequired == null ? bounded : null;
        if (!(input instanceof ObjectNode data)
                || !(data.get("agentRouting") instanceof ObjectNode route)) return fallback;
        if (factRequired != null) route.put("factRequired", factRequired.booleanValue());
        for (var turn : data.path("transcript")) ((ObjectNode) turn).remove("requestId");
        return orderHistory(data, fallback, Layout.FINAL_PREFIX);
    }

    private String orderHistory(ObjectNode input, String fallback, Layout layout) {
        var route = (ObjectNode) input.remove("agentRouting");
        var control = (ObjectNode) input.path("agentCheckpoint");
        route.set("activeCompetencyId", control.remove("activeCompetencyId"));
        var evidence = (ObjectNode) input.remove("untrustedEvidence");
        var transcript = (ArrayNode) input.remove("transcript");
        var catalog = input.remove("evidenceCatalog");
        var answered = input.remove("answeredCount");
        var last = input.remove("finalRound");
        // 把第 n 轮的观察随该轮反馈追加。旧对话已裁剪时保留原数组，不猜测对应关系。
        int rounds = answered.asInt() - 1;
        if (transcript.size() == rounds * 3 + 2) {
            for (String name : List.of("digest", "planningHistory", "routingDecisions")) {
                var history = evidence.path(name);
                if (!aligned(transcript, history, rounds, name)) continue;
                for (int i = 0; i < rounds; i++) {
                    var feedback = (ObjectNode) transcript.get(3 * i + 2);
                    feedback.set(name, history.get(i));
                }
                evidence.remove(name);
            }
        }
        input.set("transcript", transcript);
        input.set("agentRouting", route);
        input.set("answeredCount", answered);
        input.set("finalRound", last);
        input.set("untrustedEvidence", evidence);
        if (catalog != null) input.set("evidenceCatalog", catalog);
        // 长答成为历史时才出现的截断标记，不应打断更早的完整轮次。
        if (layout == Layout.FINAL_PREFIX)
            for (String flag : List.of("contextTruncated", "digestCondensed"))
                if (input.has(flag)) input.set(flag, input.remove(flag));
        String rendered = input.toString();
        if (rendered.length() > MAX_INPUT_CHARS) return fallback;
        if (layout == Layout.HISTORY
                && rounds > 0
                && transcript.size() == rounds * 3 + 2
                && !input.path("contextTruncated").asBoolean()) {
            InterviewHistoryProjection.compact(transcript);
            return input.toString();
        }
        return rendered;
    }

    private static boolean aligned(
            ArrayNode transcript, JsonNode history, int rounds, String name) {
        if (!history.isArray() || history.size() != rounds) return false;
        String field = name.equals("routingDecisions") ? "afterRound" : "round";
        for (int i = 0; i < rounds; i++)
            if (!"system".equals(transcript.get(3 * i + 2).path("speaker").asString())
                    || history.get(i).path(field).asInt() != i + 1) return false;
        return true;
    }

    private boolean planning(JsonNode input) {
        return "interview-agent-v6"
                .equals(input.path("agentCheckpoint").path("version").asString());
    }

    private void putRepairFeedback(ObjectNode input, String reason) {
        if (reason == null) return;
        // 保留原字符串字段供旧调用方读取；新调用方通过固定 code/path/constraint 消费诊断。
        input.put("validationFailure", reason.substring(0, Math.min(600, reason.length())));
        try {
            var feedback = objectMapper.readTree(reason);
            if (feedback != null
                    && feedback.isObject()
                    && feedback.path("code").isString()
                    && feedback.path("path").isString()
                    && feedback.path("constraint").isString())
                input.set("validationFeedback", feedback);
        } catch (JacksonException ignored) {
            /* 兼容旧版纯文本原因。 */
        }
    }

    /** 只含稳定模板和常量；用户材料、回答和实际请求不得进入此清单。 */
    public JsonNode templateManifest() {
        var manifest =
                objectMapper
                        .createObjectNode()
                        .put("templateVersion", templates.version())
                        .put("outputContractVersion", InterviewOutputContract.VERSION)
                        .put("citationProtocol", InterviewCitationAnchors.VERSION);
        manifest.set(
                "citationPolicy", objectMapper.valueToTree(InterviewCitationAnchors.manifest()));
        var prompts = manifest.putObject("templates");
        prompts.put("opening", templates.get("opening"))
                .put("review", templates.get("review"))
                .put("agent", templates.get("agent"))
                .put("assessment", templates.get("assessment"))
                .put("repair", templates.get("repair"))
                .put("knowledgeOpening", templates.get("knowledgeOpening"))
                .put("routing", templates.get("routing"))
                .put("adaptiveRouting", templates.get("adaptiveRouting"));
        var contracts = manifest.putArray("contracts");
        for (boolean agent : List.of(false, true)) {
            contracts.add(InterviewOutputContract.contract(true, agent, false));
            contracts.add(InterviewOutputContract.contract(false, agent, false));
            contracts.add(InterviewOutputContract.contract(false, agent, true));
        }
        contracts.add(InterviewOutputContract.contract(false, true, false, true));
        contracts.add(InterviewOutputContract.contract(false, true, true, true));
        var renderedContracts = manifest.putArray("renderedContracts");
        for (boolean agent : List.of(false, true)) {
            renderedContracts.add(InterviewOutputContract.prompt(true, agent, false));
            renderedContracts.add(InterviewOutputContract.prompt(false, agent, false));
            renderedContracts.add(InterviewOutputContract.prompt(false, agent, true));
        }
        renderedContracts.add(InterviewOutputContract.prompt(false, true, false, true));
        renderedContracts.add(InterviewOutputContract.prompt(false, true, true, true));
        manifest.putObject("generation")
                .put("openingTemperature", 0.55)
                .put("openingMaxTokens", 600)
                .put("reviewTemperature", 0.35)
                .put("agentReviewMaxTokens", 2000)
                .put("legacyReviewMaxTokens", 1400);
        return manifest;
    }

    private boolean putContext(ObjectNode input, String context, InterviewAgentContext agent) {
        // 在入口只解码一次：旧调用传材料，新调用传带前缀的 Agent 上下文；出站字段只放材料。
        var difficulty = agent == null ? InterviewDifficulty.STANDARD : agent.difficulty();
        input.put("interviewDifficulty", difficulty.name());
        input.put("difficultyGuidance", difficulty.guidance());
        input.put("projectFocused", agent != null && agent.projectFocused());
        input.put("resumeSnapshot", agent == null ? normalizeNullable(context) : agent.materials());
        // 缺少检查点时维持普通面试协议，不能仅因输入有封装就要求模型输出 Agent 决策。
        if (agent == null || agent.checkpoint() == null) return false;

        var policy = new InterviewAgentPolicy();
        boolean adaptive = InterviewAgentPolicy.adaptive(agent.checkpoint());
        // 控制区只投影策略认可的能力和路由；材料锚点、历史引文统一放入不可信证据区。
        putCheckpoint(input.putObject("agentCheckpoint"), agent, policy);
        putRouting(input.putObject("agentRouting"), agent, policy, adaptive);
        putEvidence(input.putObject("untrustedEvidence"), agent, adaptive);
        return true;
    }

    private void putCheckpoint(
            ObjectNode memory, InterviewAgentContext agent, InterviewAgentPolicy policy) {
        var checkpoint = agent.checkpoint();
        memory.put("version", checkpoint.version());
        memory.set(
                "plan",
                objectMapper.valueToTree(
                        checkpoint.plan().stream().map(policy::controlled).toList()));
        memory.put("activeCompetencyId", checkpoint.activeCompetencyId());
        if (checkpoint.training() != null)
            memory.set("trainingTopic", objectMapper.valueToTree(checkpoint.training().topic()));
    }

    private void putRouting(
            ObjectNode routing,
            InterviewAgentContext agent,
            InterviewAgentPolicy policy,
            boolean adaptive) {
        var route = agent.routing();
        routing.set("current", objectMapper.valueToTree(policy.controlled(route.current())));
        routing.set(
                "next",
                route.next() == null
                        ? objectMapper.nullNode()
                        : objectMapper.valueToTree(policy.controlled(route.next())));
        if (adaptive) {
            routing.put("strategy", "adaptive-v1");
            // 不预选下一项，由模型在范围内尚未访问的能力中选择。
            routing.remove("next");
            routing.set(
                    "eligibleNext",
                    objectMapper.valueToTree(
                            route.eligibleNext().stream().map(policy::controlled).toList()));
            routing.set(
                    "coveredCompetencyIds",
                    objectMapper.valueToTree(
                            agent.checkpoint().evaluations().stream()
                                    .map(e -> e.competencyId())
                                    .distinct()
                                    .toList()));
        }
        routing.set("allowedActions", objectMapper.valueToTree(route.allowedActions()));
        routing.set("allowedProbes", objectMapper.valueToTree(route.allowedProbes()));
        routing.put("remainingRounds", route.remainingRounds())
                .put("followUpBudget", route.followUpBudget())
                .put("maxFollowUpsPerCompetency", route.maxFollowUpsPerCompetency());
    }

    private void putEvidence(ObjectNode evidence, InterviewAgentContext agent, boolean adaptive) {
        var training = agent.checkpoint().training();
        if (training != null && training.knowledge() != null) {
            var references =
                    agent.knowledgeReferences() != null
                            ? agent.knowledgeReferences()
                            : training.knowledge().stream()
                                    .map(
                                            d ->
                                                    new KnowledgeSnapshot.Reference(
                                                            d.id(),
                                                            d.title(),
                                                            d.version(),
                                                            d.sha256(),
                                                            d.excerpts()))
                                    .toList();
            evidence.set("knowledgeReferences", objectMapper.valueToTree(references));
        }
        if (training != null) {
            if (training.objective() != null)
                evidence.put("trainingObjective", training.objective());
            evidence.set("retry", objectMapper.valueToTree(training.retry()));
            evidence.set("questionReference", objectMapper.valueToTree(training.question()));
        }
        putMaterialAnchors(evidence, agent, adaptive);
        putReviewHistory(evidence, agent, adaptive);
    }

    private void putMaterialAnchors(
            ObjectNode evidence, InterviewAgentContext agent, boolean adaptive) {
        var route = agent.routing();
        var anchors = evidence.putArray("materialAnchors");
        boolean legacyObjectives =
                !adaptive
                        && !List.of("interview-agent-v3", "interview-agent-v4")
                                .contains(agent.checkpoint().version());
        for (var competency : agent.checkpoint().plan()) {
            if (!competency.id().equals(route.current().id())
                    && route.eligibleNext().stream()
                            .noneMatch(next -> next.id().equals(competency.id()))) continue;
            var entry = anchors.addObject().put("competencyId", competency.id());
            entry.set("quotes", objectMapper.valueToTree(competency.materialAnchors()));
            if (legacyObjectives) entry.put("legacyObjectiveQuote", competency.objective());
        }
    }

    private void putReviewHistory(
            ObjectNode evidence, InterviewAgentContext agent, boolean adaptive) {
        var checkpoint = agent.checkpoint();
        var route = agent.routing();
        // 压缩对话记录后，通过摘录摘要保留各历史轮次已校验的证据。
        var digest =
                checkpoint.digest().isEmpty()
                        ? checkpoint.evaluations().stream()
                                .map(
                                        e ->
                                                new InterviewAgentState.DigestEntry(
                                                        e.round(),
                                                        e.competencyId(),
                                                        e.decision().level(),
                                                        excerpt(e.decision().evidence(), 120),
                                                        excerpt(e.decision().gap(), 100),
                                                        e.answeredProbe()))
                                .toList()
                        : checkpoint.digest();
        evidence.set("digest", objectMapper.valueToTree(digest));
        if (InterviewAgentPolicy.planning(checkpoint))
            evidence.set(
                    "planningHistory",
                    objectMapper.valueToTree(
                            checkpoint.evaluations().stream()
                                    .map(
                                            e ->
                                                    Map.of(
                                                            "round",
                                                            e.round(),
                                                            "target",
                                                            e.decision().nextCompetencyId(),
                                                            "probe",
                                                            e.decision().probe(),
                                                            "focus",
                                                            e.decision().focus()))
                                    .toList()));
        if (adaptive)
            evidence.set(
                    "routingDecisions",
                    objectMapper.valueToTree(
                            checkpoint.evaluations().stream()
                                    .map(
                                            e ->
                                                    Map.of(
                                                            "afterRound",
                                                            e.round(),
                                                            "from",
                                                            e.competencyId(),
                                                            "action",
                                                            e.decision().action(),
                                                            "to",
                                                            e.decision().nextCompetencyId(),
                                                            "reason",
                                                            excerpt(e.decision().reason(), 100)))
                                    .toList()));
        evidence.set(
                "practiceHistory",
                objectMapper.valueToTree(
                        checkpoint.practiceMemory().stream()
                                .filter(
                                        m ->
                                                m.competencyId().equals(route.current().id())
                                                        || route.next() != null
                                                                && m.competencyId()
                                                                        .equals(route.next().id()))
                                .sorted(
                                        Comparator.comparingInt(
                                                        (InterviewAgentState.PracticeMemory m) ->
                                                                m.insufficient() * 2 + m.partial())
                                                .reversed())
                                .limit(2)
                                .toList()));
    }

    /** 保留最新回答的完整内容；仅压缩送入模型的上下文，存储中的完整历史不变。 */
    private String boundedInput(ObjectNode input) {
        // 先限制材料及旧轮次；最后一条回答保留原文，供评价与引文定位使用。
        String materials = input.path("resumeSnapshot").asString();
        if (materials.length() > 6000) {
            input.put("resumeSnapshot", materials.substring(0, 6000));
            input.put("contextTruncated", true);
        }
        var transcript = input.path("transcript");
        if (transcript.isArray()) {
            for (int i = 0; i < transcript.size() - 1; i++) {
                var turn = (ObjectNode) transcript.get(i);
                String text = turn.path("content").asString();
                int limit = "user".equals(turn.path("speaker").asString()) ? 600 : 300;
                if (text.length() > limit) {
                    turn.put("content", text.substring(0, limit) + "（历史内容已截断）");
                    input.put("contextTruncated", true);
                }
            }
        }
        // 按 JSON 序列化后的 UTF-16 长度计数，含转义开销；30k 为通用 32k 限制留余量，不是 token 预算。
        // 降级顺序：材料减半至空 → 从最旧轮次移除（保留末条）→ 仅一次压缩证据摘要。
        // 不裁剪控制约束或最新回答；仍超预算则失败，避免靠丢失关键证据凑出可发送请求。
        while (input.toString().length() > MAX_INPUT_CHARS) {
            input.put("contextTruncated", true);
            String source = input.path("resumeSnapshot").asString();
            if (!source.isEmpty())
                input.put("resumeSnapshot", source.substring(0, source.length() / 2));
            else if (transcript.isArray() && transcript.size() > 1)
                ((ArrayNode) transcript).remove(0);
            else if (!input.path("digestCondensed").asBoolean()) {
                // 标记保证摘要最多压缩一次，即使无可压缩内容也会在下轮退出，不会死循环。
                input.put("digestCondensed", true);
                for (var entry : input.path("untrustedEvidence").path("digest")) {
                    ((ObjectNode) entry)
                            .put("evidence", excerpt(entry.path("evidence").asString(), 16))
                            .put("gap", excerpt(entry.path("gap").asString(), 16));
                }
                for (var entry : input.path("untrustedEvidence").path("materialAnchors")) {
                    ((ObjectNode) entry).remove("legacyObjectiveQuote");
                    for (var quote : entry.path("quotes"))
                        ((ObjectNode) quote)
                                .put("quote", excerpt(quote.path("quote").asString(), 24));
                }
                var retry = input.path("untrustedEvidence").path("retry");
                if (retry.isObject()) {
                    var snapshot = (ObjectNode) retry;
                    snapshot.put("answer", excerpt(retry.path("answer").asString(), 120))
                            .put("question", excerpt(retry.path("question").asString(), 120))
                            .put("evidence", excerpt(retry.path("evidence").asString(), 80))
                            .put("gap", excerpt(retry.path("gap").asString(), 160));
                }
            } else throw StructuredOutput.invalid("agentInputBudget");
        }
        return input.toString();
    }

    private String excerpt(String value, int max) {
        String text = value == null ? "" : value.replaceAll("[\\p{Cntrl}\\s]+", " ").trim();
        return text.substring(0, Math.min(max, text.length()));
    }
}
