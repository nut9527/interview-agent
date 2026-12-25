package cn.edu.whu.zhizhida.ai.api;

/** 每次构建返回空的公共向量库，构建失败可整库丢弃。与个人资料的持久索引分离。 */
@FunctionalInterface
public interface PublicVectorFactory {
    KnowledgeVectors create();
}
