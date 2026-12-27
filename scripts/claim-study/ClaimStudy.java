package cn.edu.whu.zhizhida.interview.execution;

import cn.edu.whu.zhizhida.ai.api.AiMode;
import cn.edu.whu.zhizhida.ai.api.ToolCallingChatClient;
import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentReference;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentResult;
import cn.edu.whu.zhizhida.interview.EvidenceReviewModel;
import cn.edu.whu.zhizhida.interview.InterviewClaimBinding;
import cn.edu.whu.zhizhida.interview.api.InterviewSession.InterviewTurn;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/** Runs offline. The calling script supplies only synthetic material, no account, DB or API credentials. */
public final class ClaimStudy {
    private static final JsonMapper JSON = new JsonMapper();
    private static final String RULE = "knowledge/mock/chunk-1";

    // Obtain the actual system/user messages without starting the web service or opening a connection.
    private static final class Capture implements ToolCallingChatClient {
        private Request request;
        @Override public Config configuration() { return new Config("deepseek-flash", "disabled", "deepseek-langchain4j-v1"); }
        @Override public Response complete(Request value) {
            request = value;
            if (value.toolsAllowed() || !value.tools().isEmpty()) throw new IllegalStateException("tools enabled");
            return new Response(JSON.createObjectNode(), "stop", null);
        }
    }

    private static ShadowReviewCandidate bind(JsonNode topic, JsonNode item) {
        // One synthetic observation per assessment. Deliberately admit unsupported upstream inferences.
        String answer = topic.get("answer").asString();
        String rule = topic.get("rule").asString();
        var ref = new AssessmentReference(RULE, 1, "KNOWLEDGE_EXCERPT", RULE, "1", rule, Sha256.hex(rule),
                AssessmentResult.Normalization.RAW_UTF16, AssessmentResult.Validity.VALID);
        var binding = new InterviewClaimBinding(List.of(new InterviewTurn("user",answer)), List.of(ref), JSON.createObjectNode());
        var action = JSON.createObjectNode().put("action","COMPLETE");
        var check = action.putArray("checks").addObject().put("dimension","TECHNICAL_CORRECTNESS")
                .put("claim",item.get("claim").asString()).put("status","SUPPORTED");
        var quotes = check.putArray("evidence");
        quotes.addObject().put("evidenceId","E1").put("quote",answer);
        quotes.addObject().put("evidenceId","E2").put("quote",rule);
        var sources = Map.of("answer-1",new EvidenceReview.Source(answer,false),RULE,new EvidenceReview.Source(rule,true));
        var prepared = binding.prepare(action);
        EvidenceReview.validate(prepared.action(),sources,false);
        var result = JSON.createObjectNode();
        result.putArray("claimIds").add("C1");
        InterviewClaimBinding.expand(result,prepared.claims());
        EvidenceReview.validateFinal(result,prepared.action().path("checks"),sources);
        var committed = result.at("/assessment/detail/items/0");
        var citations = new ArrayList<ShadowReviewCandidate.Source>();
        int i = 1;
        for (var evidence : committed.get("citations")) {
            String id = "E" + (i++);
            var anchor = binding.directory().get(id);
            if (!evidence.get("anchorId").equals(anchor.get("anchorId"))) throw new IllegalArgumentException();
            var quote = evidence.get("quote").asString();
            citations.add(new ShadowReviewCandidate.Source(id,anchor.get("sourceType").asString(),
                    anchor.get("sourceVersion").asString(),quote,quote));
        }
        // The two short excerpts span the entire synthetic sources, so no context truncation is needed.
        return new ShadowReviewCandidate(committed.get("dimension").asString(),committed.get("claimText").asString(),citations);
    }

    private static void verifyDraft(JsonNode item, ObjectNode out) {
        // A verbatim replay of the old final-phase gate, before selecting only bound claim identifiers.
        var draft = JSON.createObjectNode();
        draft.putObject("assessment").putObject("detail").putArray("items").addObject()
                .put("dimension","TECHNICAL_CORRECTNESS").put("claimStatus","SUPPORTED")
                .put("claimText",item.get("rendered").asString());
        var check = JSON.createArrayNode();
        check.addObject().put("dimension","TECHNICAL_CORRECTNESS").put("status","SUPPORTED")
                .put("claim",item.get("claim").asString());
        EvidenceReview.validateFinal(draft,check,Map.of());
        out.put("oldGateAccepted",true);
    }

    public static void main(String[] args) throws Exception {
        var input = JSON.readTree(System.in);
        var capture = new Capture();
        var policy = EvidenceReviewModel.Policy.valueOf(args.length == 0 ? "V2" : args[0]);
        var review = new EvidenceReviewModel(capture, JSON, AiMode.MODEL, policy);
        var out = JSON.createObjectNode().put("policy", review.policyVersion());
        var rows = out.putArray("rows");
        for (var topic : input) for (var item : topic.get("claims")) {
            var candidate = bind(topic,item);
            var row = rows.addObject().put("key",item.get("key").asString());
            if (item.has("rendered")) verifyDraft(item,row);
            String body = JSON.writeValueAsString(candidate);
            review.review("fixture",body);
            var messages = capture.request.messages();
            if (messages.size()!=2 || !messages.get(1).get("content").asString().equals(body))
                throw new IllegalStateException("unexpected protocol");
            out.put("system",messages.get(0).get("content").asString());
            row.put("body",body);
            if (item.has("verdict")) {
                try {
                    var value = JSON.reader().with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                            .readTree(item.get("verdict").asString());
                    row.set("validated", JSON.valueToTree(candidate.validate(value)));
                } catch (RuntimeException invalid) {
                    row.put("invalid", true);
                }
            }
        }
        JSON.writeValue(System.out,out);
    }
}
