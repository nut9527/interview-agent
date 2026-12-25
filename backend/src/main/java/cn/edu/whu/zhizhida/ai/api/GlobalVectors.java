package cn.edu.whu.zhizhida.ai.api;

import java.util.List;
import java.util.Set;

/** 全局目录按当前授权版本批量核对已发布代际，供恢复和增量同步复用。 */
public interface GlobalVectors extends KnowledgeVectors {
    Set<String> published(List<Scope> scopes);
}
