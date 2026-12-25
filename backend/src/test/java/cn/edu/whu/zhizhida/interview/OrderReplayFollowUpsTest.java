package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;

import org.junit.jupiter.api.Test;

class OrderReplayFollowUpsTest {
    @Test
    void concurrentSupplementOnlyCoversTheCompetingInsertMechanism() {
        String question = "两个消费者同时通过 Redis 预筛，如何保证订单只改一次？插入冲突时怎么办？";
        assertThat(OrderReplayFollowUps.targets("B", question)).isEmpty();
        assertThat(OrderReplayFollowUps.concurrentTargets(question))
                .containsExactly(OrderReplayFollowUps.Target.CONCURRENT_DEDUPLICATION);
        assertThat(OrderReplayFollowUps.concurrentTargets(question + "你怎么验证的？")).isEmpty();
        assertThat(OrderReplayFollowUps.concurrentTargets(question + "如果 ACK 丢失了呢？")).isEmpty();
        assertThat(OrderReplayFollowUps.concurrentTargets("事务提交前是否发 ACK？")).isEmpty();
    }

    @Test
    void selectsTheFrozenWriteOrderFactsOnlyForAnOrderQuestionTheyAnswer() {
        assertThat(OrderReplayFollowUps.targets("A", "Redis 筛查与数据库写入是怎样的顺序？"))
                .containsExactly(OrderReplayFollowUps.Target.REDIS_AND_DATABASE_WRITE_ORDER);
        assertThat(
                        OrderReplayFollowUps.targets(
                                "A",
                                "请按执行顺序说明：收到重复消息后，Redis 去重记录、订单更新和 ACK 分别在哪一步发生？若 Redis 不可用或去重键已过期，订单更新会怎样？"))
                .containsExactlyInAnyOrder(
                        OrderReplayFollowUps.Target.REDIS_AND_DATABASE_WRITE_ORDER,
                        OrderReplayFollowUps.Target.ACK_ORDER,
                        OrderReplayFollowUps.Target.CACHE_OR_TRANSACTION_FAILURE);
        assertThat(OrderReplayFollowUps.targets("A", "Redis 去重记录在哪一步写入，系统并发量是多少？")).isEmpty();
    }

    @Test
    void matchesBothParaphrasesAndRejectsPremisesThatOnlyMentionAckAndDuplicates() {
        for (String branch : new String[] {"B", "B_PARAPHRASE"}) {
            assertThat(
                            OrderReplayFollowUps.targets(
                                    branch, "如果订单事务已经提交但 ACK 丢失，Broker 重投后怎样避免重复更新？"))
                    .containsExactly(OrderReplayFollowUps.Target.AFTER_COMMIT_REDELIVERY);
            assertThat(OrderReplayFollowUps.targets(branch, "如何验证重复投递时订单只更新一次？"))
                    .containsExactly(OrderReplayFollowUps.Target.AFTER_COMMIT_REDELIVERY);
            assertThat(
                            OrderReplayFollowUps.targets(
                                    branch, "你说提交后才 ACK，那么这个去重表结构或事务边界是你自己改的吗？你用哪些重复消息场景验证过？"))
                    .isEmpty();
            assertThat(OrderReplayFollowUps.targets(branch, "提交前崩溃时你如何验证重投？")).isEmpty();
            assertThat(
                            OrderReplayFollowUps.targets(
                                    branch,
                                    "当同一条消息被并发重投、Redis 尚未写入去重键时，你的去重判断链路具体怎么走？请说明 Redis 命中与未命中分别怎么处理、事务提交后 Redis 键何时删除。"))
                    .isEmpty();
        }
    }

    @Test
    void matchesTheNewRecoveryAnswerOnlyWhenTheCommittedQuestionAsksForRecovery() {
        assertThat(
                        OrderReplayFollowUps.asksAfterCommitRecovery(
                                "如果数据库已经提交，但 ACK 丢失导致消息重投，你们怎么避免再次更新订单？"))
                .isTrue();
        assertThat(
                        OrderReplayFollowUps.asksAfterCommitRecovery(
                                "假设事务成功提交，消费者在发送 ACK 前宕机，消息再次投递后如何确保订单不会被重复更新？"))
                .isTrue();
        assertThat(OrderReplayFollowUps.asksAfterCommitRecovery("数据库提交后 ACK 丢失导致重投，如何验证订单只更新一次？"))
                .isFalse();
        assertThat(
                        OrderReplayFollowUps.asksAfterCommitRecovery(
                                "同一条消息同时到两个消费者时怎么避免重复更新？Redis 去重键何时删除？"))
                .isFalse();
    }
}
