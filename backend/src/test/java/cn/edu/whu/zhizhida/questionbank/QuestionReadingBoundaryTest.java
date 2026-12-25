package cn.edu.whu.zhizhida.questionbank;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.ai.api.ReferenceToolClient;
import cn.edu.whu.zhizhida.common.BusinessException;
import cn.edu.whu.zhizhida.common.ErrorCode;
import cn.edu.whu.zhizhida.questionbank.api.Question;
import cn.edu.whu.zhizhida.questionbank.api.Question.ReadingReference;
import java.util.*;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class QuestionReadingBoundaryTest {
    final QuestionService questions = mock(QuestionService.class);
    final ReferenceToolClient client = mock(ReferenceToolClient.class);
    final JsonMapper json = new JsonMapper();
    final QuestionReferences refs = new QuestionReferences(questions, Optional.of(client), json);
    final String url = "https://example.org/guide";

    QuestionReadingBoundaryTest() {
        Question item = mock(Question.class);
        when(questions.find("q")).thenReturn(item);
        when(item.title()).thenReturn("事务");
        when(item.tags()).thenReturn(List.of("锁", "隔离"));
        when(item.question()).thenReturn("重试".repeat(180));
    }

    @Test
    void passesOnlyPublicFieldsAndAcceptsBothLinkKinds() {
        var external = new ReadingReference("锁", "死锁重试", url);
        var local =
                new ReadingReference("事务", "隔离级别", "/knowledge?reference=global-" + "a".repeat(64));
        var result = List.of(external, local);
        String query = ("事务 锁 隔离 " + "重试".repeat(180)).substring(0, 300);
        when(client.search(query, 3)).thenReturn(json.writeValueAsString(result));
        assertThat(refs.find("q")).containsExactlyElementsOf(result);
        verify(client).search(query, 3);
        verifyNoMoreInteractions(client);
    }

    @Test
    void rejectsWholeResponseWhenOneEntryIsUnsafe() {
        var safe = new ReadingReference("标题", "正文", url);
        for (var bad :
                Arrays.asList(
                        null,
                        new ReadingReference(null, "文", url),
                        new ReadingReference(" ", "文", url),
                        new ReadingReference("标题", null, url),
                        new ReadingReference("标题", " ", url),
                        new ReadingReference("标题", "文", null)))
            unavailable(json.writeValueAsString(Arrays.asList(safe, bad)));
        for (String link :
                List.of(
                        "/knowledge?reference=private-1",
                        "http://example.org",
                        "https:/missing-host",
                        "https://user@example.org/",
                        "/knowledge?reference=global-" + "a".repeat(63),
                        "file:///test",
                        "bad link"))
            unavailable(
                    json.writeValueAsString(List.of(safe, new ReadingReference("标题", "摘要", link))));
        unavailable(json.writeValueAsString(Collections.nCopies(4, safe)));
        unavailable("null");
        unavailable("{");
        when(client.search(anyString(), eq(3))).thenReturn("[]");
        assertThat(refs.find("q")).isEmpty();
    }

    void unavailable(String body) {
        when(client.search(anyString(), eq(3))).thenReturn(body);
        assertThatThrownBy(() -> refs.find("q"))
                .isInstanceOfSatisfying(
                        BusinessException.class,
                        e -> assertThat(e.code()).isEqualTo(ErrorCode.SERVICE_UNAVAILABLE));
    }
}
