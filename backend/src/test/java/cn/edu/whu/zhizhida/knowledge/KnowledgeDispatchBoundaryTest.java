package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.messaging.RocketTransport;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class KnowledgeDispatchBoundaryTest {
    final KnowledgeTaskDispatchTest fixture = new KnowledgeTaskDispatchTest();

    @Test
    void noticesAreBoundedPerKindAndReservationConflictsDoNotStarveIndexing() {
        fixture.env.withProperty("agent.vector.enabled", "true");
        var dispatch = fixture.dispatch(true, "api");
        when(fixture.worker.profile()).thenReturn("current");
        when(fixture.imports.pending()).thenReturn(List.of("busy", fixture.id, "later"));
        when(fixture.imports.reserveNotice(fixture.id)).thenReturn(true);
        when(fixture.imports.reference(fixture.id)).thenReturn(fixture.id + "/source.upload");
        when(fixture.indexes.pending("current", true)).thenReturn(List.of(1L, 2L, 3L));
        when(fixture.indexes.reserveNotice(2L)).thenReturn(true);
        doThrow(new IllegalStateException())
                .when(fixture.transport)
                .send(eq("knowledge-import"), anyString(), any());
        dispatch.publish();
        verify(fixture.imports, never()).reserveNotice("later");
        verify(fixture.indexes, never()).reserveNotice(3L);
        verify(fixture.transport).send(eq("knowledge-index"), eq("index:2"), any());
        assertThat(
                        fixture.metrics
                                .get("knowledge.dispatch.publish")
                                .tags("kind", "import", "outcome", "unavailable")
                                .counter()
                                .count())
                .isOne();
        when(fixture.imports.pending()).thenReturn(List.of());
        when(fixture.indexes.pending("current", true)).thenReturn(List.of());
        dispatch.publish();
        verify(fixture.indexes).reconcile("current");
        dispatch.archived(new KnowledgeRepository.Archived("doc", 2));
        verify(fixture.indexes).enqueueVersion("doc", 2, "current");
    }

    @Test
    void disabledPublisherCannotReserveAndFailedScansExposeUnknownBacklog() {
        fixture.dispatch(false, "worker").publish();
        verifyNoInteractions(fixture.imports, fixture.indexes, fixture.transport);
        var dispatch = fixture.dispatch(true, "api");
        dispatch.archived(new KnowledgeRepository.Archived("doc", 2));
        dispatch.publish();
        verifyNoInteractions(fixture.indexes);
        when(fixture.imports.pendingCount()).thenThrow(new IllegalStateException());
        dispatch.publish();
        assertThat(
                        fixture.metrics
                                .get("knowledge.dispatch.poll")
                                .tag("outcome", "unavailable")
                                .counter()
                                .count())
                .isOne();
    }

    @Test
    void quarantinesInvalidPayloadBeforeExecutingAnyJob() {
        var dispatch = fixture.dispatch(true, "all");
        invalid(dispatch, "index", "1", new byte[1025], "payload-size");
        invalid(dispatch, "index", "1", fixture.json.writeValueAsBytes(Map.of("id", 1)), "task-id");
        for (String id : List.of("-1", "0", "01", "999999999999999999999", "x"))
            invalid(
                    dispatch,
                    "index",
                    id,
                    fixture.json.writeValueAsBytes(Map.of("id", id)),
                    "task-id");
        invalid(
                dispatch,
                "import",
                "x",
                fixture.json.writeValueAsBytes(Map.of("id", "x")),
                "task-id");
        invalid(
                dispatch,
                "import",
                fixture.id,
                fixture.json.writeValueAsBytes(Map.of("id", fixture.id)),
                "file-ref");
        invalid(
                dispatch,
                "import",
                fixture.id,
                fixture.json.writeValueAsBytes(
                        Map.of("id", fixture.id, "fileRef", "other/source.upload")),
                "file-ref");
        verifyNoInteractions(fixture.executor, fixture.worker);
    }

    private void invalid(
            KnowledgeTaskDispatch dispatch, String kind, String id, byte[] data, String reason) {
        var msg =
                new RocketTransport.Delivery(
                        "knowledge-" + kind, "delivery", List.of(kind + ":" + id), data);
        assertThat(dispatch.receive(kind, msg)).isTrue();
        verify(fixture.transport).quarantine(msg, reason);
    }

    @Test
    void acceptsValidDeliveriesButDoesNotAcknowledgeAnInterruptedConsumer() throws Exception {
        var dispatch = fixture.dispatch(true, "all");
        var upload = fixture.message("import", fixture.id, fixture.id);
        assertThat(dispatch.receive("import", upload)).isTrue();
        assertThat(dispatch.receive("index", fixture.message("index", "7", "7"))).isTrue();
        verify(fixture.worker).execute(7);
        doAnswer(
                        call -> {
                            Thread.currentThread().interrupt();
                            return null;
                        })
                .when(fixture.executor)
                .execute(fixture.id);
        try {
            assertThat(dispatch.receive("import", upload)).isFalse();
            assertThat(Thread.currentThread().isInterrupted()).isTrue();
        } finally {
            Thread.interrupted();
        }
    }
}
