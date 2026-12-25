package cn.edu.whu.zhizhida.interview.api;

import java.util.List;

/** Authorized analysis for an exact pair of document versions already selected for an interview. */
public interface InterviewMaterialAnalysisAccess {
    List<Finding> find(long owner, List<KnowledgeSnapshot> documents);

    record Finding(String id, String kind, Side left, Side right, String clarification) {}

    record Side(String documentId, int version, String chunkId, String quote, String condition) {}
}
