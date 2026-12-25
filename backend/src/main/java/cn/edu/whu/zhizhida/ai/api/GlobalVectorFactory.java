package cn.edu.whu.zhizhida.ai.api;

/** 创建全局目录专用的持久索引客户端，不作为个人知识库的默认向量适配器。 */
@FunctionalInterface
public interface GlobalVectorFactory {
    GlobalVectors create();
}
