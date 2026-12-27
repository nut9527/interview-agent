package cn.edu.whu.zhizhida.interview.execution;

import cn.edu.whu.zhizhida.common.BusinessException;
import cn.edu.whu.zhizhida.common.SourceRevokedException;
import cn.edu.whu.zhizhida.common.execution.RunFailureException;
import cn.edu.whu.zhizhida.interview.InterviewRunModel;
import cn.edu.whu.zhizhida.interview.InterviewSessionRepository;
import cn.edu.whu.zhizhida.interview.InterviewSourceGuard;
import cn.edu.whu.zhizhida.interview.InterviewStateMachine;
import cn.edu.whu.zhizhida.interview.api.InterviewRun;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.InterviewSession.InterviewTurn;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.interview.api.QuestionCatalog;
import cn.edu.whu.zhizhida.interview.domain.InterviewTransitions;
import cn.edu.whu.zhizhida.learning.api.LearningMemory.Observation;
import cn.edu.whu.zhizhida.learning.api.PracticeMemoryAccess;
import java.util.List;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;

final class InterviewContextStage {
    private final InterviewRunStore store;
    private final InterviewSessionRepository sessions;
    private final InterviewStateMachine machine;
    private final InterviewRunModel model;
    private final InterviewEvidenceTools tools;
    private final ObjectMapper json;
    private final InterviewSourceGuard sourceGuard;
    private final PracticeMemoryAccess memory;
    private final QuestionCatalog questions;
    private final MaterialDecisionHandoff materialAnalysis;

    InterviewContextStage(
            InterviewRunStore store,
            InterviewSessionRepository sessions,
            InterviewStateMachine machine,
            InterviewRunModel model,
            InterviewEvidenceTools tools,
            ObjectMapper json,
            InterviewSourceGuard sourceGuard,
            PracticeMemoryAccess memory,
            QuestionCatalog questions,
            MaterialDecisionHandoff materialAnalysis) {
        this.store = store;
        this.sessions = sessions;
        this.machine = machine;
        this.model = model;
        this.tools = tools;
        this.json = json;
        this.sourceGuard = sourceGuard;
        this.memory = memory;
        this.questions = questions;
        this.materialAnalysis = materialAnalysis;
    }

    RunInput restoreInput(InterviewRunStore.Claim c, InterviewRunStore.Row row) {
        boolean opening = row.operation().equals("START");
        var input = json.readTree(row.input());
        var memorySelection =
                input.has("practiceMemory")
                        ? json.treeToValue(
                                input.path("practiceMemory"), PracticeMemoryAccess.Selection.class)
                        : PracticeMemoryAccess.Selection.none();
        InterviewSession session =
                opening
                        ? json.treeToValue(input.path("session"), InterviewSession.class)
                        : sessions.findById(c.owner(), c.sessionId())
                                .orElseThrow(() -> new RunFailureException("RUN_SESSION_GONE"));
        sourceGuard.require(c.owner(), session);

        if (opening) requireOpeningQuestion(c.owner(), session);
        var verified = memory.read(c.owner(), memorySelection);
        var pending = opening ? null : pendingAnswer(session, input.path("answer"));
        boolean currentPair =
                pending != null
                        && session.agent() != null
                        && currentPair(
                                memorySelection, session.agent().activeCompetencyId(), verified);
        return new RunInput(input, session, pending, opening, memorySelection, currentPair);
    }

    // 授权目录覆盖整份能力计划。只传递两侧是否与当前能力一致，不把历史明细带入提示。
    static boolean currentPair(
            PracticeMemoryAccess.Selection selection, String current, List<Observation> verified) {
        var pair = selection.pair();
        if (!PracticeMemoryAccess.PAIRED_VERSION.equals(selection.version())
                || pair == null
                || current == null
                || !selection.competencies().contains(current)) return false;
        boolean gap = false, retry = false;
        for (var row : verified) {
            if (!current.equals(row.competencyId())) continue;
            gap |= row.id().equals(pair.gapId());
            retry |= row.id().equals(pair.retryId());
        }
        return gap && retry;
    }

    private void requireOpeningQuestion(long owner, InterviewSession session) {
        // 排队中的开场尚未创建会话，须重新核对题目资格；已开始的会话继续使用固定快照。
        if (session.agent() == null
                || session.agent().training() == null
                || session.agent().training().question() == null) return;
        var training = session.agent().training();
        var question = training.question();
        Integer expectedVersion = training.retry() == null ? question.version() : null;
        try {
            questions.requirePublishedForExecution(owner, question.id(), expectedVersion);
        } catch (BusinessException ex) {
            throw new SourceRevokedException();
        }
    }

    InterviewTransitions.PendingAnswer pendingAnswer(InterviewSession session, JsonNode input) {
        var answer = json.treeToValue(input, InterviewRun.Answer.class);
        var decision =
                new InterviewTransitions()
                        .answer(
                                session,
                                answer.answer(),
                                answer.requestId(),
                                answer.expectedTurn());
        if (!(decision instanceof InterviewTransitions.PendingAnswer pending))
            throw new RunFailureException("RUN_TURN_CHANGED");
        return pending;
    }

    RunContext prepareContext(
            InterviewRunStore.Claim c,
            InterviewRunStore.Row row,
            RunInput input,
            BudgetProfile budget,
            ObjectNode cp) {
        var session = input.session();
        var pending = input.pending();
        List<InterviewEvidenceTools.Section> materials =
                json.convertValue(
                        input.opening()
                                ? input.payload().path("materials")
                                : json.readTree(store.materials(c.owner(), c.sessionId())),
                        new TypeReference<>() {});
        List<InterviewTurn> turns = pending == null ? session.turns() : pending.turns();
        String query =
                turns.stream()
                        .filter(t -> t.speaker().equals("interviewer"))
                        .reduce((a, b) -> b)
                        .map(InterviewTurn::content)
                        .orElse(session.targetRole());
        var fixedSources =
                row.route().equals("LEGACY")
                        ? tools.fixed(session, query)
                        : List.<KnowledgeSnapshot.Reference>of();
        String context = machine.runContext(session, pending, fixedSources);
        boolean prefetch =
                row.route().equals("TOOL") && needsKnowledgePrefetch(tools.knowledge(session));
        if ("KNOWLEDGE_PREFETCH".equals(cp.path("stage").asString()) && !prefetch)
            throw new RunFailureException("RUN_CHECKPOINT_INVALID");
        var execution =
                new RunContext(
                        c,
                        session,
                        pending,
                        input.opening(),
                        input.memorySelection(),
                        materials,
                        turns,
                        query,
                        budget,
                        context,
                        cp);
        // 只为新任务构造初始消息；恢复任务沿用已持久化的模型响应、工具回执和修正次数。
        if (!cp.has("stage"))
            initializeCheckpoint(
                    execution, row.route(), fixedSources, prefetch, input.currentPair());
        if (model.bindsClaims(row.route(), session, pending) != cp.has("evidenceDirectory"))
            throw new RunFailureException("RUN_CHECKPOINT_INVALID");
        return execution;
    }

    void initializeCheckpoint(
            RunContext execution,
            String route,
            List<KnowledgeSnapshot.Reference> fixedSources,
            boolean prefetch,
            boolean currentPair) {
        var cp = execution.checkpoint();
        var memorySelection = execution.memorySelection();
        String stage = route.equals("FIXED") ? "FIXED" : "MODEL";
        cp.put("stage", prefetch ? "KNOWLEDGE_PREFETCH" : stage).put("repaired", false);
        cp.set("sources", json.valueToTree(fixedSources));
        var manifest =
                (ObjectNode)
                        tools.manifest(
                                execution.session(), execution.turns(), execution.materials());
        if (execution.pending() != null && "TOOL".equals(route)) {
            var findings = materialAnalysis.select(execution.claim().owner(), execution.session());
            if (findings != null) {
                var material = json.valueToTree(findings);
                cp.set(MaterialDecisionHandoff.CHECKPOINT, material);
                manifest.set(MaterialDecisionHandoff.CHECKPOINT, material);
                if (model.followUpGoalsEnabled()
                        && OrderFollowUpPolicy.applies(execution.session(), findings)) {
                    var goals = json.valueToTree(OrderFollowUpPolicy.initial(execution.session()));
                    cp.set(OrderFollowUpPolicy.CHECKPOINT, goals);
                    manifest.set(OrderFollowUpPolicy.CHECKPOINT, goals);
                    var evaluations = execution.session().agent().evaluations();
                    if (!evaluations.isEmpty()) {
                        var previous = evaluations.getLast().followUpGoals();
                        if (previous != null && previous.selectedGoalId() != null)
                            manifest.put("previousQuestionGoalId", previous.selectedGoalId());
                    }
                }
            }
        }
        if (memorySelection.available()) {
            cp.set("practiceMemory", json.valueToTree(memorySelection));
            manifest.set("historyCompetencies", json.valueToTree(memorySelection.competencies()));
            manifest.put("historySamples", memorySelection.references().size())
                    .put("historyVersion", memorySelection.version());
        }
        String phase = route.equals("TOOL") ? "ACTION" : "FINAL";
        cp.put("outputPhase", phase).put("actionRepaired", false);
        if (model.bindsClaims(route, execution.session(), execution.pending())) {
            cp.putObject("evidenceDirectory");
            cp.putObject("approvedClaims");
            if (currentPair) suggestPairedLookup(execution, manifest);
        }
        var binding = RunEvidence.binding(execution, List.of());
        if (binding != null) cp.set("evidenceDirectory", binding.directory());
        cp.set(
                "messages",
                json.valueToTree(
                        route.equals("FIXED") && execution.pending() != null
                                ? model.fixedReviewMessages(
                                        execution.session(),
                                        execution.pending(),
                                        execution.context(),
                                        manifest)
                                : model.phaseMessages(
                                        execution.session(),
                                        execution.pending(),
                                        execution.context(),
                                        manifest,
                                        phase,
                                        binding)));
        store.checkpoint(execution.claim(), cp.toString(), "CONTEXT", "context.ready", "面试材料已固定");
    }

    private void suggestPairedLookup(RunContext execution, ObjectNode manifest) {
        if (model.practiceTask(
                        execution.checkpoint(),
                        execution.session(),
                        execution.pending(),
                        execution.context())
                .isEmpty()) return;
        String current = execution.session().agent().activeCompetencyId();
        manifest.putObject("pairedLookup").put("competencyId", current).put("limit", 2);
    }

    static boolean needsKnowledgePrefetch(List<KnowledgeSnapshot> selected) {
        return selected.stream().anyMatch(doc -> doc.content() != null && !doc.content().isBlank())
                && selected.stream()
                        .flatMap(doc -> doc.excerpts().stream())
                        .noneMatch(
                                excerpt ->
                                        excerpt.content() != null && !excerpt.content().isBlank());
    }
}
