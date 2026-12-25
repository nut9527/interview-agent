package cn.edu.whu.zhizhida.interview.execution;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.scheduling.annotation.EnableScheduling;

class ShadowReviewSchedulingTest {
    @TestConfiguration(proxyBeanMethods = false)
    @EnableScheduling
    static class Scheduling {}

    @Test
    void enabledWorkerDispatchesOnItsOwnSchedulerAndApiOnlyDeploymentDoesNotPoll() {
        var threadName = new CompletableFuture<String>();
        var reviews = mock(InterviewShadowReviews.class);
        doAnswer(
                        call -> {
                            threadName.complete(Thread.currentThread().getName());
                            return null;
                        })
                .when(reviews)
                .processNext();
        var context =
                new ApplicationContextRunner()
                        .withUserConfiguration(Scheduling.class, ShadowReviewScheduling.class)
                        .withBean(InterviewShadowReviews.class, () -> reviews)
                        .withPropertyValues("interview.shadow-review.enabled=true");
        context.withPropertyValues("interview.runs.worker-enabled=false")
                .run(
                        application ->
                                assertThat(application).doesNotHaveBean("shadowReviewScheduler"));
        context.withPropertyValues("interview.runs.worker-enabled=true")
                .run(
                        application -> {
                            assertThat(application).hasBean("shadowReviewScheduler");
                            assertThat(threadName.get(5, TimeUnit.SECONDS))
                                    .startsWith("interview-shadow-");
                        });
    }
}
