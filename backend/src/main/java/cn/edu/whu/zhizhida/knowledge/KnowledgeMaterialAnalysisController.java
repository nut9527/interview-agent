package cn.edu.whu.zhizhida.knowledge;

import cn.edu.whu.zhizhida.auth.api.CurrentUserProvider;
import cn.edu.whu.zhizhida.common.ApiResponse;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeMaterialAnalysisView;
import jakarta.validation.Valid;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/knowledge/material-analyses")
public class KnowledgeMaterialAnalysisController {
    private final CurrentUserProvider users;
    private final KnowledgeMaterialAnalysis analysis;

    public KnowledgeMaterialAnalysisController(
            CurrentUserProvider users, KnowledgeMaterialAnalysis analysis) {
        this.users = users;
        this.analysis = analysis;
    }

    @PostMapping
    public ApiResponse<KnowledgeMaterialAnalysisView> compare(
            @Valid @RequestBody KnowledgeMaterialAnalysisView.Request request) {
        return ApiResponse.ok(analysis.request(users.requireUserId(), request));
    }

    @GetMapping("/{id}")
    public ApiResponse<KnowledgeMaterialAnalysisView> get(@PathVariable String id) {
        return ApiResponse.ok(analysis.result(users.requireUserId(), id));
    }
}
