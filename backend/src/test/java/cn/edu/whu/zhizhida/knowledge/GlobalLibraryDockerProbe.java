package cn.edu.whu.zhizhida.knowledge;

import cn.edu.whu.zhizhida.ai.KnowledgeVectorConfiguration;
import cn.edu.whu.zhizhida.ai.PgGlobalVectorsProbe;
import java.nio.file.Files;
import java.nio.file.Path;
import org.postgresql.ds.PGSimpleDataSource;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.springframework.transaction.support.TransactionTemplate;

/** 仅在隔离 Docker 网络的临时数据库中运行，无业务账号或宿主机连接参数。 */
public final class GlobalLibraryDockerProbe {
    public static void main(String[] args) throws Exception {
        if (args.length != 1 || !"serve".equals(args[0])) throw new IllegalArgumentException();
        Files.writeString(Path.of("/tmp/global.pid"), Long.toString(ProcessHandle.current().pid()));
        var mysql =
                new DriverManagerDataSource(
                        "jdbc:mysql://mysql:3306/zhizhida_test?useUnicode=true&characterEncoding=utf8&serverTimezone=UTC&useSSL=false&allowPublicKeyRetrieval=true&rewriteBatchedStatements=true",
                        System.getenv("MYSQL_USER"),
                        System.getenv("MYSQL_PASSWORD"));
        var db = new JdbcTemplate(mysql);
        var data = new PGSimpleDataSource();
        data.setServerNames(new String[] {"pgvector"});
        data.setDatabaseName("agent_vectors");
        data.setUser(System.getenv("PGUSER"));
        data.setPassword(System.getenv("PGPASSWORD"));
        data.setConnectTimeout(3);
        data.setSocketTimeout(3);
        if (db.queryForObject(
                        "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='global_knowledge_state'",
                        Integer.class)
                == 0) {
            new ResourceDatabasePopulator(
                            new ClassPathResource("db/migration/V56__global_library.sql"))
                    .execute(mysql);
            PgGlobalVectorsProbe.verify(data);
        }
        var store =
                new GlobalLibraryStore(
                        db, new TransactionTemplate(new DataSourceTransactionManager(mysql)));
        var seeds = new ReferenceLibrary();
        seeds.attachGlobal(store);
        var index =
                KnowledgeAiConfiguration.globalIndex(
                        KnowledgeVectorConfiguration.globalEmbeddings(
                                "http://127.0.0.1:18093/v1",
                                "bge-small-zh-v1.5-q",
                                "probe",
                                512,
                                data,
                                0.55),
                        new KnowledgeRetrievalSettings());
        var library =
                new GlobalLibrary(
                        store,
                        new GlobalLibraryScanner(seeds, new KnowledgeDocumentImporter()),
                        Path.of("/library"),
                        Path.of("/tmp/control"),
                        index);
        library.synchronize(false);
        if (!Boolean.TRUE.equals(library.health().get("complete"))
                || ((Number) library.health().get("parseFailed")).intValue() != 0)
            throw new IllegalStateException("Incomplete source scan " + library.health());
        var server = new PublicRagServer("0.0.0.0", 18094, library);
        Runtime.getRuntime().addShutdownHook(new Thread(server::close));
        server.start();
        int limit = Integer.parseInt(System.getenv("GLOBAL_VERIFY_LIMIT"));
        for (int i = 0; i < 6; i++) {
            library.drain(limit);
            var state = library.health();
            if ((int) state.get("pending") == 0 || limit > 0 && (int) state.get("ready") >= limit)
                return;
            Thread.sleep(31000);
            library.synchronize(false);
        }
        throw new IllegalStateException("Index retry budget exhausted");
    }

    private GlobalLibraryDockerProbe() {}
}
