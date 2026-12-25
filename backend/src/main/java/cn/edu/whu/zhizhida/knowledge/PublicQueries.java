package cn.edu.whu.zhizhida.knowledge;

import java.util.Map;

/** MCP 的只读查询面。管理和目录同步不通过该端口暴露。 */
interface PublicQueries extends AutoCloseable {
    PublicReferenceSearch.Result search(String query, int topK);

    Map<String, Object> health();

    default boolean needsIndex() {
        return false;
    }

    default void buildIndex() {}

    @Override
    void close();
}
