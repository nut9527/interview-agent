package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Chunk;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import java.util.List;
import org.junit.jupiter.api.Test;

class PublicExcerptTest {
    private static Hit hit(String id, int version, int ordinal, String heading, String text) {
        var chunk = new Chunk(id + ":" + ordinal, ordinal, heading, 0, text.length(), 1, 1, text);
        return new Hit(id, "题名", "公共资料", version, chunk, 0);
    }

    private static Hit body(String text) {
        return hit("global:a", 1, 1, "", text);
    }

    @Test
    void retainsOnlyTheSummaryThatWasActuallyRetrievedForThisSource() {
        String note = "这份资料仅有阅读摘要。";
        var notes = List.of(hit("global:a", 1, 0, "仅供检索的别名", note));
        assertThat(PublicExcerpt.select("别名", "题名", note, notes)).isEqualTo(note);
        assertThat(PublicExcerpt.select("别名", "题名", "旧版简介", notes)).isEmpty();
        assertThat(PublicExcerpt.select("别名", "题名", note, List.of())).isEmpty();
    }

    @Test
    void prefersDetailedEvidenceToAFixedCatalogSummaryAndARepeatedGenericTitle() {
        String summary = "器材借用时可以延长归还日期。";
        String detail = "归还日期遇到闭馆日时，顺延到下一个开放日。";
        var hits =
                List.of(
                        hit("global:a", 1, 0, "闭馆日 延长归还日期", summary),
                        body("器材借用登记。".repeat(40)),
                        hit("global:a", 1, 3, "日期规则", detail));
        assertThat(PublicExcerpt.select("器材借用的归还日期遇到闭馆日怎么办？", "器材借用", summary, hits))
                .isEqualTo(detail);
    }

    @Test
    void picksTheDensePassageLateInALongBlockAndRetainsTheAttachedException() {
        String facts = "退费申请需要在开课前办理。\n\n但是**停课**时，学员可以在开课后申请。";
        String body = "退费窗口。".repeat(100) + facts + "其他常见问题。".repeat(54);
        String selected =
                PublicExcerpt.select("开课后遇到停课，退费申请有例外吗？", "退费", null, List.of(body(body)));
        assertThat(selected).contains(facts).hasSizeLessThanOrEqualTo(360);
        assertThat(body).contains(selected);
    }

    @Test
    void excludesMarkdownNavigationAndDoesNotJoinTextAcrossHeadings() {
        String facts = "补考成绩按最高分登记。\r\n通过者  无须再次考试。";
        String text =
                "成绩须经审核。\r\n## 补考成绩\r\n1. [成绩审核与登记](#top)\r\n"
                        + "![补考成绩](https://example.org/scores.png)\r\n"
                        + facts;
        assertThat(PublicExcerpt.select("补考成绩如何登记？", "成绩", null, List.of(body(text))))
                .isEqualTo(facts);
        assertThat(
                        PublicExcerpt.select(
                                "成绩",
                                "题名",
                                null,
                                List.of(body("题名\n目录\n成绩登记…….... 18\n### 成绩\n- [成绩](#分数)"))))
                .isEmpty();
    }

    @Test
    void skipsUnrelatedTextBeneathMatchingHeadingsAndFallsBackToAnEligibleSummary() {
        var headingOnly = hit("global:a", 1, 1, "报到时间", "## 报到时间\n\n本文由教研组编写。");
        String note = "新生报到时间是上午九点。";
        assertThat(PublicExcerpt.select("报到时间", "校历", null, List.of(headingOnly))).isEmpty();
        assertThat(
                        PublicExcerpt.select(
                                "报到时间",
                                "校历",
                                note,
                                List.of(headingOnly, hit("global:a", 1, 0, "校历", note))))
                .isEqualTo(note);
    }

    @Test
    void neverSplicesEvidenceFromDifferentSourcesVersionsOrChunks() {
        String left = "实习生每月报销一次。";
        String right = "兼职人员每季度报销一次。";
        String other = "实习生与兼职人员能否报销由主管决定。";
        var hits =
                List.of(
                        body(left),
                        hit("global:b", 1, 1, "", other),
                        hit("global:a", 2, 1, "", other),
                        hit("global:a", 1, 2, "", right));
        String query = "实习生与兼职人员能否报销，谁决定？";
        assertThat(PublicExcerpt.select(query, "报销", null, hits)).isIn(left, right);
        assertThat(PublicExcerpt.select(query, "报销", null, List.of(hits.get(1)))).isEqualTo(other);
    }

    @Test
    void prefersAnExplicitExceptionAndRetainsCandidateOrderOnTies() {
        var ordinary = body("馆内场地每周一关闭。");
        var special = hit("global:a", 1, 2, "", "馆内场地每周一关闭，但是假期照常开放。");
        var hits = List.of(ordinary, special);
        assertThat(PublicExcerpt.select("馆内场地每周一关闭有例外吗？", "规则", null, hits))
                .isEqualTo(special.chunk().content());
        assertThat(PublicExcerpt.select("馆内场地每周一关闭", "规则", null, hits))
                .isEqualTo(ordinary.chunk().content());
    }

    @Test
    void usesWholeIdentifiersAndKeepsTheOriginalCase() {
        var hits = List.of(body("NoSQL 产品的部署选项。"), body("使用 SQL 查询数据。"));
        assertThat(PublicExcerpt.select("sql", "数据访问", null, hits)).isEqualTo("使用 SQL 查询数据。");
    }

    @Test
    void aLongFirstClauseCannotHideTheDistinguishingTermOfTheLastQuestion() {
        String query = "排演时已经完成过好多轮彩排的演员都可以凭入场证在入口等待核对，替补人员怎样登记？";
        String guide = "凭入场证在入口等待核对。";
        String exception = "凭入场证在入口等待核对。替补人员须先登记。";
        var hits = List.of(body(guide), hit("global:a", 1, 2, "", exception));
        assertThat(PublicExcerpt.select(query, "入场", null, hits)).isEqualTo(exception);
    }

    @Test
    void readingSeparatesContrastingConditionsWithoutChangingTheSingleQuote() {
        String query = "演出取消时，车票能退和不能退的情况各怎样申请交通补助？";
        String first = "演出取消时，没法退车票的人员可以申请交通补助。";
        String main = "演出取消时，车票能退的情况应办理退票，再申请交通补助。";
        var hits = List.of(body(first), hit("global:a", 1, 2, "", main));
        assertThat(PublicExcerpt.select(query, "出行", null, hits)).isEqualTo(main);
        assertThat(PublicExcerpt.reading(query, "出行", null, hits))
                .isEqualTo(main + "\n〔节选间隔〕\n" + first);
    }

    @Test
    void supplementaryReadingFitsTheCombinedLimitWithoutClippingThePrimaryOrALongSentence() {
        String query = "Alpha Beta Gamma Delta Epsilon，Alpha Beta Zeta Eta Theta Iota？";
        String extra = "Alpha Beta Gamma Delta Epsilon 进场检验。";
        String first = extra + "🌿".repeat(240) + "。";
        String main = "Alpha Beta Zeta Eta Theta Iota 按序放行。" + "🌿".repeat(159);
        var second = hit("global:a", 1, 3, "", main);
        var hits = List.of(body(first), second);
        String primary = PublicExcerpt.select(query, "流程", null, hits);
        assertThat(primary)
                .startsWith("Alpha Beta Zeta Eta Theta Iota")
                .hasSizeLessThanOrEqualTo(360);
        assertThat(PublicExcerpt.reading(query, "流程", null, hits))
                .isEqualTo(primary + PublicExcerpt.BREAK + extra)
                .hasSizeLessThanOrEqualTo(600);
        var incomplete = body(first.replace("。", ""));
        assertThat(PublicExcerpt.reading(query, "流程", null, List.of(incomplete, second)))
                .isEqualTo(primary);
        assertThat(PublicExcerpt.reading(query.replace("，", " "), "流程", null, hits))
                .isEqualTo(primary);
    }

    @Test
    void readingExcludesOtherSourcesVersionsAndRestatedTopics() {
        String query = "钢琴调音结束后，钢琴搬运如何验收？";
        var first = body("钢琴搬运按规定验收。");
        var actual = hit("global:a", 1, 4, "", "钢琴搬运如何验收？按规定验收。");
        String outside = "钢琴调音结束后须核对琴键。";
        var hits =
                List.of(
                        first,
                        hit("global:b", 1, 2, "", outside),
                        hit("global:a", 2, 3, "", outside),
                        actual);
        String result = PublicExcerpt.reading(query, "流程", null, hits);
        assertThat(result).doesNotContain(PublicExcerpt.BREAK, outside);
        assertThat(PublicExcerpt.reading(query, "流程", null, List.of())).isEmpty();
    }

    @Test
    void fillsMissingContextInsideOneApprovedPassageEvenForARestrictedQuery() {
        String first = "入馆登记按当日票价办理。" + "🌿".repeat(160);
        String full = first + "遇到闭馆时，已购票者可申请全额退票。";
        var hits = List.of(body("## 退票\r\n" + full + "\n## 住宿\n其他内容。"));
        assertThat(PublicExcerpt.extend(first, "票务", hits)).isEqualTo(full);
        assertThat(PublicExcerpt.enrich("退票", "票务", first, hits)).isEqualTo(full);
        assertThat(PublicExcerpt.extend("未获批准的摘录", "票务", hits)).isEqualTo("未获批准的摘录");
    }

    @Test
    void keepsTheExistingExtractAndOnlyAddsVerbatimBodyFromTheSameVersion() {
        String note = "工场使用 Alpha 工艺。";
        String query = "Alpha Beta Gamma Delta";
        String update = "Alpha 转换为 Beta 后，Gamma 通过 Delta 校验。";
        String heading = "Beta Gamma Delta";
        var blocked =
                List.of(
                        hit("global:a", 1, 0, "", note),
                        hit("global:b", 1, 1, heading, update),
                        hit("global:a", 2, 1, heading, update),
                        hit("global:a", 1, 0, heading, update),
                        hit(
                                "global:a",
                                1,
                                3,
                                heading,
                                "## " + heading + "\n- [" + update + "](#top)"));
        assertThat(PublicExcerpt.enrich(query, "流程", note, blocked)).isEqualTo(note);
        assertThat(PublicExcerpt.extend(note, "流程", blocked)).isEqualTo(note);
        var eligible = List.of(blocked.getFirst(), hit("global:a", 1, 9, heading, update));
        String result = PublicExcerpt.enrich(query, "流程", note, eligible);
        assertThat(result).isEqualTo(note + PublicExcerpt.BREAK + update);
        assertThat(PublicExcerpt.enrich(query, "流程", result, eligible)).isEqualTo(result);
        assertThat(PublicExcerpt.enrich(query, "流程", note, List.of(eligible.getLast())))
                .isEqualTo(note);
    }

    @Test
    void keepsSupplementWithinTheBudgetAndNeverAddsHalfOfALongSentence() {
        String query = "Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa";
        String primary = "Alpha。" + "🌿".repeat(175);
        String fact = "Beta 和 Gamma 由 Delta 复核，Epsilon Zeta Eta Theta Iota Kappa 转交下一组。";
        var extra = hit("global:a", 1, 2, query, fact + "🌿".repeat(180));
        var longText = "🌿".repeat(170) + primary + "🌿".repeat(171);
        String selected = PublicExcerpt.extend(primary, "流程", List.of(body(longText)));
        assertThat(longText).contains(selected);
        assertThat(selected).contains(primary).hasSizeLessThanOrEqualTo(600);
        assertThat(Character.isLowSurrogate(selected.charAt(0))).isFalse();
        assertThat(Character.isHighSurrogate(selected.charAt(selected.length() - 1))).isFalse();
        var same = hit("global:a", 1, 3, "Alpha", primary);
        String enriched = PublicExcerpt.enrich(query, "流程", primary, List.of(same, extra));
        assertThat(enriched)
                .isEqualTo(primary + PublicExcerpt.BREAK + fact)
                .hasSizeLessThanOrEqualTo(600);
        assertThat(PublicExcerpt.enrich(query, "流程", primary, List.of(same, same)))
                .isEqualTo(primary);
    }

    @Test
    void removesUnrelatedOuterSentencesAndPreservesTheAdjacentExceptionVerbatim() {
        String before = "工作人员请从展厅东侧入口进馆。".repeat(8);
        String terms = "退票请求提交后，由窗口工作人员核对票号，原路退还票款。";
        String exception = "但是遇到节假日，到账时间可能顺延。";
        String after = "本场展览接受社会各界的志愿服务报名。".repeat(8);
        String primary = before + terms + exception + after;
        String selected = PublicExcerpt.enrich("退票请求", "服务指南", primary, List.of(body(primary)));
        assertThat(primary).contains(selected);
        assertThat(selected).contains(terms + exception).doesNotContain(before, after);
    }

    @Test
    void keepsTheFirstPassageWhenAnAuthorizedSentenceCoversAMissingPhrase() {
        String query = "雨天展馆开放时间调整后，预约取消流程有什么要求？";
        String first = "雨天展馆开放时间调整为上午十点。";
        String old = "预约可以提前办理。";
        String before = first + PublicExcerpt.BREAK + old;
        String detail = "雨天展馆临时关闭，预约取消流程由服务窗口办理。";
        var initial = List.of(body(first), hit("global:a", 1, 2, "", old));
        var outside = hit("global:a", 2, 3, "", detail);
        var allowed = hit("global:a", 1, 4, "", detail);
        assertThat(
                        PublicExcerpt.enrich(
                                query,
                                "预约",
                                before,
                                List.of(initial.getFirst(), initial.getLast(), outside)))
                .isEqualTo(before);
        assertThat(
                        PublicExcerpt.enrich(
                                query,
                                "预约",
                                before,
                                List.of(initial.getFirst(), initial.getLast(), allowed)))
                .isEqualTo(first + PublicExcerpt.BREAK + detail);
    }

    @Test
    void anExtraParagraphRepeatingAllTermsDoesNotMakeADoubleExcerpt() {
        String primary = "Alpha Beta Gamma 三项检查已完成。";
        String restatement = "三项检查包括 Alpha、Beta 和 Gamma。";
        var hits = List.of(body(primary), hit("global:a", 1, 2, "Alpha Beta Gamma", restatement));
        assertThat(PublicExcerpt.enrich("Alpha Beta Gamma", "检查", primary, hits))
                .isEqualTo(primary);
    }

    @Test
    void normalizesForScoringOnlyAndNeverCutsSurrogatePairs() {
        String prefix = "字段使用ＡＢＣ协议。";
        String body = prefix + "x".repeat(359 - prefix.length()) + "🌿".repeat(270);
        String selected =
                PublicExcerpt.select("ABC", "题名", null, List.of(body("无关内容。"), body(body)));
        assertThat(selected).startsWith(prefix).hasSize(359);
        String tail = "🌿".repeat(440) + "尾部必读。";
        String end = PublicExcerpt.select("尾部必读", "题名", null, List.of(body(tail)));
        assertThat(end).endsWith("尾部必读。").hasSizeLessThanOrEqualTo(360);
        assertThat(Character.isLowSurrogate(end.charAt(0))).isFalse();
    }
}
